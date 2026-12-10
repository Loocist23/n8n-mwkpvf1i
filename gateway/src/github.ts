const GITHUB_API = 'https://api.github.com';
const HOOK_TIMEOUT_MS = 10_000;

export interface CreateWebhookInput {
  /** Jeton OAuth de l'utilisateur, droit `write:repo_hook`. Jamais stocké ni journalisé. */
  readonly token: string;
  /** `owner/repo`. */
  readonly fullName: string;
  readonly webhookUrl: string;
  readonly secret: string;
}

export type CreateWebhookResult =
  | { readonly created: true }
  | { readonly created: false; readonly error: string };

/** Corps envoyé à GitHub. Séparé de l'appel réseau pour être vérifiable sans jeton. */
export function buildHookPayload(webhookUrl: string, secret: string) {
  return {
    name: 'web',
    active: true,
    events: ['push', 'pull_request', 'create'],
    config: {
      url: webhookUrl,
      content_type: 'json',
      secret,
    },
  };
}

/** Message en français pour un refus de GitHub. */
export function hookErrorMessage(status: number, rateLimited: boolean): string {
  if (rateLimited) return "Limite d'appels GitHub atteinte, réessayez dans quelques minutes.";
  switch (status) {
    case 401:
      return 'Jeton GitHub invalide ou expiré.';
    case 403:
      return 'Jeton GitHub insuffisant : le droit « write:repo_hook » est requis.';
    case 404:
      return 'Dépôt introuvable pour ce jeton GitHub.';
    case 422:
      return 'GitHub a refusé le webhook (il existe peut-être déjà pour cette URL).';
    default:
      return `GitHub a refusé la création du webhook (HTTP ${status}).`;
  }
}

/**
 * Crée le webhook du dépôt chez GitHub. Un échec n'est pas une erreur de la Gateway :
 * le dépôt existe déjà, l'utilisateur peut configurer le webhook à la main avec l'URL
 * et le secret renvoyés.
 */
export async function createRepositoryWebhook(
  input: CreateWebhookInput,
): Promise<CreateWebhookResult> {
  const [owner, repo] = input.fullName.split('/');
  if (!owner || !repo) return { created: false, error: 'Nom de dépôt invalide.' };

  const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'gitwatch-gateway',
      },
      body: JSON.stringify(buildHookPayload(input.webhookUrl, input.secret)),
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
    });
  } catch {
    return { created: false, error: 'Impossible de joindre GitHub pour créer le webhook.' };
  }

  if (response.ok) return { created: true };

  const rateLimited = response.headers.get('x-ratelimit-remaining') === '0';
  return { created: false, error: hookErrorMessage(response.status, rateLimited) };
}
