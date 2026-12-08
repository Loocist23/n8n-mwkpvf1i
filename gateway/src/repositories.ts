import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { bearerToken } from './auth.js';
import { env } from './env.js';
import { fail } from './errors.js';
import { supabase } from './supabase.js';

const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const FULL_NAME_MAX = 140;
const BRANCH_MAX = 200;

// Limites alignées sur src/app/core/data/plans.ts du front.
const PLAN_LIMITS: Record<string, number | null> = { free: 3, pro: 20, team: null };

// Derrière Caddy : l'URL publique vient des en-têtes de proxy.
function publicBaseUrl(request: FastifyRequest): string {
  const rawProto = request.headers['x-forwarded-proto'];
  const rawHost = request.headers['x-forwarded-host'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0].trim() || 'https';
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost) || request.headers.host || 'localhost';
  return `${proto}://${host}`;
}

/**
 * Plan du tenant. Tant que la migration `tenants.plan` n'est pas appliquée, la
 * colonne n'existe pas : on retombe sur TENANT_PLAN au lieu de renvoyer un 500.
 */
async function resolveTenantPlan(tenantId: string, log: FastifyBaseLogger): Promise<string> {
  const { data, error } = await supabase
    .from('tenants')
    .select('plan')
    .eq('id', tenantId)
    .maybeSingle<{ plan: string | null }>();

  if (error) {
    log.debug({ tenantId, err: error.message }, 'plan du tenant illisible, repli sur TENANT_PLAN');
    return env.tenantPlan;
  }
  return (data?.plan ?? env.tenantPlan).toLowerCase();
}

export function registerRepositoryRoutes(app: FastifyInstance): void {
  app.post('/repositories', async (request, reply) => {
    const token = bearerToken(request);
    if (!token) return fail(reply, 401, 'UNAUTHENTICATED');

    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) {
      request.log.warn({ err: authError?.message }, 'JWT refusé');
      return fail(reply, 401, 'UNAUTHENTICATED');
    }
    const userId = authData.user.id;

    const body = (request.body ?? {}) as { fullName?: unknown; defaultBranch?: unknown };
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    if (!fullName || fullName.length > FULL_NAME_MAX || !FULL_NAME_PATTERN.test(fullName)) {
      return fail(reply, 400, 'INVALID_BODY');
    }

    let defaultBranch = 'main';
    if (body.defaultBranch !== undefined && body.defaultBranch !== null) {
      if (typeof body.defaultBranch !== 'string') return fail(reply, 400, 'INVALID_BODY');
      const trimmed = body.defaultBranch.trim();
      if (trimmed.length > 0) {
        if (trimmed.length > BRANCH_MAX || !BRANCH_PATTERN.test(trimmed)) return fail(reply, 400, 'INVALID_BODY');
        defaultBranch = trimmed;
      }
    }

    // Le tenant se déduit du JWT, jamais du corps de la requête.
    const { data: memberships, error: memberError } = await supabase
      .from('tenant_members')
      .select('tenant_id, role')
      .eq('user_id', userId)
      .in('role', ['owner', 'admin'])
      .order('tenant_id', { ascending: true })
      .limit(1);

    if (memberError) {
      request.log.error({ userId, err: memberError.message }, 'lecture des appartenances impossible');
      return fail(reply, 500, 'INTERNAL');
    }
    const membership = memberships?.[0];
    if (!membership) {
      return fail(reply, 403, 'FORBIDDEN', "Vous n'avez pas les droits pour ajouter un dépôt.");
    }

    const plan = await resolveTenantPlan(membership.tenant_id, request.log);
    const limit = plan in PLAN_LIMITS ? PLAN_LIMITS[plan] : PLAN_LIMITS.free;
    if (limit !== null) {
      const { count, error: countError } = await supabase
        .from('repositories')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', membership.tenant_id);

      if (countError) {
        request.log.error({ tenantId: membership.tenant_id, err: countError.message }, 'comptage des dépôts impossible');
        return fail(reply, 500, 'INTERNAL');
      }
      if ((count ?? 0) >= limit) return fail(reply, 403, 'PLAN_LIMIT');
    }

    const { data: created, error: insertError } = await supabase
      .from('repositories')
      .insert({
        tenant_id: membership.tenant_id,
        full_name: fullName,
        default_branch: defaultBranch,
        active: true,
        webhook_status: 'pending',
      })
      .select('id, full_name, default_branch, webhook_status')
      .single<{ id: string; full_name: string; default_branch: string; webhook_status: string }>();

    if (insertError) {
      if (insertError.code === '23505') return fail(reply, 409, 'ALREADY_EXISTS');
      request.log.error({ tenantId: membership.tenant_id, err: insertError.message }, 'insertion du dépôt impossible');
      return fail(reply, 500, 'INTERNAL');
    }

    const secret = randomBytes(32).toString('hex');
    const { error: secretError } = await supabase
      .from('repository_secrets')
      .insert({ repository_id: created.id, webhook_secret: secret });

    if (secretError) {
      // Pas de transaction possible via PostgREST : on compense pour ne pas laisser
      // un dépôt sans secret, donc inutilisable.
      request.log.error({ repositoryId: created.id, err: secretError.message }, 'insertion du secret impossible');
      const { error: rollbackError } = await supabase.from('repositories').delete().eq('id', created.id);
      if (rollbackError) {
        request.log.error({ repositoryId: created.id, err: rollbackError.message }, 'annulation du dépôt impossible');
      }
      return fail(reply, 500, 'INTERNAL');
    }

    request.log.info(
      { repositoryId: created.id, tenantId: membership.tenant_id, fullName },
      'dépôt ajouté',
    );

    return reply.code(201).send({
      repository: {
        id: created.id,
        fullName: created.full_name,
        defaultBranch: created.default_branch,
        webhookStatus: created.webhook_status,
      },
      webhook: {
        url: `${publicBaseUrl(request)}/webhooks/github/${created.id}`,
        secret,
        contentType: 'application/json',
        events: ['push', 'pull_request', 'create'],
      },
    });
  });
}
