import type { FastifyInstance } from 'fastify';
import { bearerToken } from './auth.js';
import { fail } from './errors.js';
import { triggerN8n } from './n8n.js';
import { supabase } from './supabase.js';
import { isUuid } from './uuid.js';

// Tentatives cumulées par événement. L'incrément se fait au moment de l'analyse,
// pas ici : relancer ne remet pas le compteur à zéro.
export const MAX_ANALYSIS_ATTEMPTS = 5;

interface EventRow {
  id: string;
  tenant_id: string;
  status: string;
  analysis_attempts: number | null;
}

export function registerEventRoutes(app: FastifyInstance): void {
  app.post<{ Params: { id: string } }>('/events/:id/retry', async (request, reply) => {
    const token = bearerToken(request);
    if (!token) return fail(reply, 401, 'UNAUTHENTICATED');

    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) {
      request.log.warn({ err: authError?.message }, 'JWT refusé');
      return fail(reply, 401, 'UNAUTHENTICATED');
    }
    const userId = authData.user.id;
    const eventId = request.params.id;

    // Un identifiant mal formé est traité comme un événement inconnu.
    if (!isUuid(eventId)) return fail(reply, 404, 'NOT_FOUND');

    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('id, tenant_id, status, analysis_attempts')
      .eq('id', eventId)
      .maybeSingle<EventRow>();

    if (eventError) {
      request.log.error({ eventId, err: eventError.message }, 'lecture de l\'événement impossible');
      return fail(reply, 500, 'INTERNAL');
    }
    if (!event) return fail(reply, 404, 'NOT_FOUND');

    // Un événement d'un autre tenant répond 404, comme s'il n'existait pas.
    const { data: membership, error: memberError } = await supabase
      .from('tenant_members')
      .select('role')
      .eq('user_id', userId)
      .eq('tenant_id', event.tenant_id)
      .maybeSingle<{ role: string }>();

    if (memberError) {
      request.log.error({ userId, err: memberError.message }, 'lecture des appartenances impossible');
      return fail(reply, 500, 'INTERNAL');
    }
    if (!membership) return fail(reply, 404, 'NOT_FOUND');

    // Un `member` est en lecture seule : le front masque le bouton, la Gateway le refuse.
    if (membership.role !== 'owner' && membership.role !== 'admin') {
      return fail(
        reply,
        403,
        'FORBIDDEN',
        'Seuls le propriétaire et les administrateurs peuvent relancer une analyse.',
      );
    }

    if (event.status !== 'failed') return fail(reply, 409, 'NOT_RETRYABLE');
    if ((event.analysis_attempts ?? 0) >= MAX_ANALYSIS_ATTEMPTS) return fail(reply, 429, 'RETRY_LIMIT');

    const { error: updateError } = await supabase
      .from('events')
      .update({ status: 'pending', analysis_error: null })
      .eq('id', event.id);

    if (updateError) {
      request.log.error({ eventId: event.id, err: updateError.message }, 'relance impossible');
      return fail(reply, 500, 'INTERNAL');
    }

    request.log.info({ eventId: event.id, tenantId: event.tenant_id }, 'analyse relancée');

    void triggerN8n(event.id, request.log);

    return reply.code(202).send({ eventId: event.id, status: 'pending' });
  });
}
