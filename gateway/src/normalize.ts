export type EventType = 'push' | 'pull_request' | 'branch_created';

export interface NormalizedEvent {
  tenant_id: string;
  repository_id: string;
  event_type: EventType;
  ref: string;
  author_login: string;
  title: string;
  url: string;
  delivery_id: string;
  commits_count: number | null;
  files_changed: number | null;
  additions: number | null;
  deletions: number | null;
  pr_number: number | null;
  payload: unknown;
  status: 'pending';
}

export interface RepositoryRow {
  id: string;
  tenant_id: string;
  full_name: string;
  default_branch: string | null;
}

const SIGNIFICANT_PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

function stripRefs(ref: unknown): string | null {
  if (typeof ref !== 'string' || ref.length === 0) return null;
  return ref.replace(/^refs\/heads\//, '');
}

function firstLine(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  const line = message.split('\n')[0].trim();
  return line.length > 0 ? line : null;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Transforme un payload GitHub en ligne `events`.
 * Retourne null quand l'événement doit être ignoré (rien n'est écrit).
 *
 * `ref`, `author_login`, `title` et `url` sont NOT NULL en base : on retombe sur
 * une chaîne vide (ou la branche par défaut du dépôt) plutôt que sur null, sinon
 * l'insertion échoue sur un payload GitHub incomplet.
 */
export function normalize(
  githubEvent: string,
  payload: any,
  repository: RepositoryRow,
  deliveryId: string,
): NormalizedEvent | null {
  const base = {
    tenant_id: repository.tenant_id,
    repository_id: repository.id,
    delivery_id: deliveryId,
    payload,
    status: 'pending' as const,
  };

  if (githubEvent === 'push') {
    const commits = Array.isArray(payload.commits) ? payload.commits : [];
    const head = payload.head_commit ?? commits[commits.length - 1] ?? null;
    return {
      ...base,
      event_type: 'push',
      ref: stripRefs(payload.ref) ?? repository.default_branch ?? '',
      author_login: payload.pusher?.name ?? payload.sender?.login ?? '',
      title: firstLine(head?.message) ?? '',
      url: payload.compare ?? head?.url ?? '',
      commits_count: commits.length > 0 ? commits.length : null,
      files_changed: null,
      additions: null,
      deletions: null,
      pr_number: null,
    };
  }

  if (githubEvent === 'pull_request') {
    if (!SIGNIFICANT_PR_ACTIONS.has(payload.action)) return null;
    const pr = payload.pull_request ?? {};
    return {
      ...base,
      event_type: 'pull_request',
      ref: stripRefs(pr.head?.ref) ?? repository.default_branch ?? '',
      author_login: pr.user?.login ?? payload.sender?.login ?? '',
      title: typeof pr.title === 'string' ? pr.title : '',
      url: pr.html_url ?? '',
      commits_count: intOrNull(pr.commits),
      files_changed: intOrNull(pr.changed_files),
      additions: intOrNull(pr.additions),
      deletions: intOrNull(pr.deletions),
      pr_number: intOrNull(pr.number),
    };
  }

  if (githubEvent === 'create') {
    if (payload.ref_type !== 'branch') return null;
    const ref = typeof payload.ref === 'string' ? payload.ref : '';
    const repoUrl = payload.repository?.html_url ?? '';
    return {
      ...base,
      event_type: 'branch_created',
      ref: ref || (repository.default_branch ?? ''),
      author_login: payload.sender?.login ?? '',
      title: ref ? `Branche créée : ${ref}` : '',
      url: repoUrl && ref ? `${repoUrl}/tree/${encodeURIComponent(ref)}` : repoUrl,
      commits_count: null,
      files_changed: null,
      additions: null,
      deletions: null,
      pr_number: null,
    };
  }

  return null;
}
