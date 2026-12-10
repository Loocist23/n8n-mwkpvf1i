import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { bearerToken } from './auth.js';
import { env } from './env.js';
import { fail } from './errors.js';
import { createRepositoryWebhook } from './github.js';
import { supabase } from './supabase.js';
import { isUuid } from './uuid.js';

const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const FULL_NAME_MAX = 140;
const BRANCH_MAX = 200;
// Un jeton GitHub fait quelques dizaines de caractères : au-delà, c'est une erreur de saisie.
const GITHUB_TOKEN_MAX = 512;

// Limites alignées sur src/app/core/data/plans.ts du front.
const PLAN_LIMITS: Record<string, number | null> = { free: 3, pro: 20, team: null };

interface Membership {
  tenant_id: string;
  role: string;
}

type TenantResolution =
  | { readonly ok: true; readonly tenantId: string }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly code: 'INVALID_BODY' | 'FORBIDDEN';
      readonly message?: string;
    };

/**
 * Espace de travail visé par l'ajout d'un dépôt.
 *
 * Un utilisateur peut appartenir à plusieurs espaces : `tenantId` (facultatif) doit
 * alors être fourni. Il est **vérifié** contre ses appartenances, jamais fait
 * confiance. Sans `tenantId`, on prend l'espace dont il est propriétaire, sinon
 * celui dont il est administrateur ; plusieurs candidats = ambigu, on refuse plutôt
 * que d'en choisir un au hasard.
 */
export function resolveTargetTenant(
  memberships: readonly Membership[],
  requestedTenantId: unknown,
): TenantResolution {
  if (requestedTenantId !== undefined && requestedTenantId !== null) {
    if (!isUuid(requestedTenantId)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_BODY',
        message: "Identifiant d'espace de travail invalide (tenantId).",
      };
    }
    if (!memberships.some((membership) => membership.tenant_id === requestedTenantId)) {
      return { ok: false, status: 403, code: 'FORBIDDEN' };
    }
    return { ok: true, tenantId: requestedTenantId };
  }

  const owners = memberships.filter((membership) => membership.role === 'owner');
  const candidates = owners.length > 0 ? owners : memberships;

  if (candidates.length === 0) return { ok: false, status: 403, code: 'FORBIDDEN' };
  if (candidates.length > 1) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BODY',
      message: "Précisez l'espace de travail (tenantId).",
    };
  }
  return { ok: true, tenantId: candidates[0].tenant_id };
}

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

    const body = (request.body ?? {}) as {
      fullName?: unknown;
      defaultBranch?: unknown;
      tenantId?: unknown;
      githubToken?: unknown;
    };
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

    // Jeton GitHub facultatif : s'il est fourni, le webhook est créé chez GitHub.
    // Il ne sert qu'à cet appel : ni stocké en base, ni journalisé.
    let githubToken: string | null = null;
    if (body.githubToken !== undefined && body.githubToken !== null) {
      if (typeof body.githubToken !== 'string') {
        return fail(reply, 400, 'INVALID_BODY', 'Jeton GitHub invalide.');
      }
      const trimmedToken = body.githubToken.trim();
      if (trimmedToken.length > 0) {
        if (trimmedToken.length > GITHUB_TOKEN_MAX) {
          return fail(reply, 400, 'INVALID_BODY', 'Jeton GitHub invalide.');
        }
        githubToken = trimmedToken;
      }
    }

    // Le tenant ne se déduit plus du seul JWT : un utilisateur peut appartenir à
    // plusieurs espaces. On lit ses appartenances, puis on vérifie `tenantId` s'il
    // est fourni (voir resolveTargetTenant).
    const { data: memberships, error: memberError } = await supabase
      .from('tenant_members')
      .select('tenant_id, role')
      .eq('user_id', userId)
      .in('role', ['owner', 'admin'])
      .order('tenant_id', { ascending: true });

    if (memberError) {
      request.log.error({ userId, err: memberError.message }, 'lecture des appartenances impossible');
      return fail(reply, 500, 'INTERNAL');
    }

    const target = resolveTargetTenant((memberships ?? []) as Membership[], body.tenantId);
    if (!target.ok) {
      if (target.code === 'FORBIDDEN') {
        return fail(reply, 403, 'FORBIDDEN', "Vous n'avez pas les droits pour ajouter un dépôt dans cet espace.");
      }
      return fail(reply, 400, 'INVALID_BODY', target.message);
    }
    const tenantId = target.tenantId;

    const plan = await resolveTenantPlan(tenantId, request.log);
    const limit = plan in PLAN_LIMITS ? PLAN_LIMITS[plan] : PLAN_LIMITS.free;
    if (limit !== null) {
      const { count, error: countError } = await supabase
        .from('repositories')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenantId);

      if (countError) {
        request.log.error({ tenantId, err: countError.message }, 'comptage des dépôts impossible');
        return fail(reply, 500, 'INTERNAL');
      }
      if ((count ?? 0) >= limit) return fail(reply, 403, 'PLAN_LIMIT');
    }

    const { data: created, error: insertError } = await supabase
      .from('repositories')
      .insert({
        tenant_id: tenantId,
        full_name: fullName,
        default_branch: defaultBranch,
        active: true,
        webhook_status: 'pending',
      })
      .select('id, full_name, default_branch, webhook_status')
      .single<{ id: string; full_name: string; default_branch: string; webhook_status: string }>();

    if (insertError) {
      if (insertError.code === '23505') return fail(reply, 409, 'ALREADY_EXISTS');
      request.log.error({ tenantId, err: insertError.message }, 'insertion du dépôt impossible');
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
      { repositoryId: created.id, tenantId, fullName },
      'dépôt ajouté',
    );

    const webhookUrl = `${publicBaseUrl(request)}/webhooks/github/${created.id}`;
    const webhook: {
      url: string;
      secret: string;
      contentType: string;
      events: string[];
      created?: boolean;
      error?: string;
    } = {
      url: webhookUrl,
      secret,
      contentType: 'application/json',
      events: ['push', 'pull_request', 'create'],
    };

    // Création du webhook chez GitHub, uniquement si l'utilisateur a fourni un jeton.
    // Un refus de GitHub ne remet pas en cause le dépôt : l'URL et le secret restent
    // renvoyés pour une configuration manuelle.
    if (githubToken) {
      const result = await createRepositoryWebhook({
        token: githubToken,
        fullName,
        webhookUrl,
        secret,
      });
      webhook.created = result.created;
      if (!result.created) webhook.error = result.error;
      request.log.info(
        { repositoryId: created.id, webhookCreated: result.created },
        result.created ? 'webhook GitHub créé' : 'webhook GitHub non créé',
      );
    }

    return reply.code(201).send({
      repository: {
        id: created.id,
        fullName: created.full_name,
        defaultBranch: created.default_branch,
        webhookStatus: created.webhook_status,
      },
      webhook,
    });
  });
}
