import { createHmac, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { env } from './env.js';
import { fail } from './errors.js';
import { registerEventRoutes } from './events.js';
import { triggerN8n } from './n8n.js';
import { normalize, type RepositoryRow } from './normalize.js';
import { registerRepositoryRoutes } from './repositories.js';
import { supabase } from './supabase.js';

const SIGNATURE_FAILURE_THRESHOLD = 3;
const signatureFailures = new Map<string, number>();

const app = Fastify({
  logger: {
    level: 'info',
    redact: ['req.headers.authorization', 'req.headers["x-hub-signature-256"]', 'req.headers["x-shared-secret"]'],
  },
  bodyLimit: 25 * 1024 * 1024,
});

// Le corps brut est indispensable pour vérifier la signature : on ne re-sérialise jamais.
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
  const raw = body as Buffer;
  (request as typeof request & { rawBody: Buffer }).rawBody = raw;
  if (raw.length === 0) {
    done(null, {});
    return;
  }
  try {
    done(null, JSON.parse(raw.toString('utf8')));
  } catch (error) {
    done(error as Error, undefined);
  }
});

await app.register(cors, {
  origin: env.allowedOrigins.length > 0 ? env.allowedOrigins : false,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
});

app.get('/health', async () => ({ status: 'ok', uptime: Math.round(process.uptime()) }));

registerRepositoryRoutes(app);
registerEventRoutes(app);

function verifySignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = header.slice('sha256='.length);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}

async function setWebhookStatus(repositoryId: string, status: 'ok' | 'error' | 'pending'): Promise<void> {
  const { error } = await supabase.from('repositories').update({ webhook_status: status }).eq('id', repositoryId);
  if (error) app.log.warn({ repositoryId, status, err: error.message }, 'maj webhook_status impossible');
}

app.post<{ Params: { repositoryId: string } }>('/webhooks/github/:repositoryId', async (request, reply) => {
  const { repositoryId } = request.params;
  const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);

  const { data: repository, error: repoError } = await supabase
    .from('repositories')
    .select('id, tenant_id, full_name, default_branch, active')
    .eq('id', repositoryId)
    .maybeSingle<RepositoryRow & { active: boolean }>();

  if (repoError) {
    request.log.error({ repositoryId, err: repoError.message }, 'lecture du dépôt impossible');
    return fail(reply, 500, 'INTERNAL');
  }
  if (!repository) {
    return fail(reply, 404, 'NOT_FOUND', 'Dépôt inconnu.');
  }

  const { data: secretRow, error: secretError } = await supabase
    .from('repository_secrets')
    .select('webhook_secret')
    .eq('repository_id', repositoryId)
    .maybeSingle<{ webhook_secret: string }>();

  if (secretError || !secretRow?.webhook_secret) {
    request.log.error({ repositoryId, err: secretError?.message }, 'secret de webhook introuvable');
    return fail(reply, 500, 'INTERNAL');
  }

  if (!verifySignature(rawBody, request.headers['x-hub-signature-256'] as string | undefined, secretRow.webhook_secret)) {
    const failures = (signatureFailures.get(repositoryId) ?? 0) + 1;
    signatureFailures.set(repositoryId, failures);
    request.log.warn({ repositoryId, failures }, 'signature invalide');
    if (failures >= SIGNATURE_FAILURE_THRESHOLD) {
      await setWebhookStatus(repositoryId, 'error');
    }
    return fail(reply, 401, 'INVALID_SIGNATURE');
  }
  signatureFailures.delete(repositoryId);

  const githubEvent = (request.headers['x-github-event'] as string | undefined) ?? '';
  const deliveryId = (request.headers['x-github-delivery'] as string | undefined) ?? '';

  if (githubEvent === 'ping') {
    await setWebhookStatus(repositoryId, 'ok');
    return reply.code(200).send({ ignored: true, reason: 'ping' });
  }

  if (!repository.active) {
    return reply.code(202).send({ ignored: true, reason: 'repository_inactive' });
  }
  if (!deliveryId) {
    return fail(reply, 400, 'INVALID_REQUEST', 'En-tête X-GitHub-Delivery manquant.');
  }

  const event = normalize(githubEvent, request.body, repository, deliveryId);
  if (!event) {
    return reply.code(202).send({ ignored: true, reason: `unsupported_event:${githubEvent}` });
  }

  const { data: inserted, error: insertError } = await supabase
    .from('events')
    .insert(event)
    .select('id')
    .single<{ id: string }>();

  if (insertError) {
    if (insertError.code === '23505') {
      // GitHub rejoue parfois une livraison : idempotence sur delivery_id.
      return reply.code(200).send({ ignored: true, reason: 'duplicate_delivery' });
    }
    request.log.error({ repositoryId, err: insertError.message }, 'insertion de l\'événement impossible');
    return fail(reply, 500, 'INTERNAL');
  }

  await setWebhookStatus(repositoryId, 'ok');
  request.log.info({ eventId: inserted.id, type: event.event_type, repositoryId }, 'événement enregistré');

  // Répondre à GitHub tout de suite : le LLM ne doit pas bloquer la réponse (coupure à ~10 s).
  void triggerN8n(inserted.id, request.log);

  return reply.code(202).send({ event_id: inserted.id, status: 'pending' });
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'arrêt en cours');
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

try {
  await app.listen({ port: env.port, host: env.host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
