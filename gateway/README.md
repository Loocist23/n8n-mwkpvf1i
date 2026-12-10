# GitWatch — Gateway

Passerelle HTTP entre GitHub, Supabase et n8n.

```
GitHub ──webhook──► Gateway ──► Supabase (events, status = pending)
                        └─────► n8n (webhook d'analyse, asynchrone)
```

La Gateway vérifie la signature `X-Hub-Signature-256` de chaque livraison GitHub,
normalise l'événement, l'écrit dans `public.events` avec `status = 'pending'`,
répond `202` immédiatement, puis déclenche n8n sans attendre le LLM.

## Endpoints

| Méthode | Chemin | Rôle |
|---|---|---|
| `GET` | `/health` | Sonde de disponibilité |
| `POST` | `/webhooks/github/:repositoryId` | Réception des webhooks GitHub |
| `POST` | `/repositories` | Ajout d'un dépôt par un utilisateur authentifié |
| `POST` | `/events/:id/retry` | Relance de l'analyse d'un événement en échec |

Toutes les erreurs, sur toutes les routes, suivent la forme
`{ "code": "...", "message": "..." }` avec un message en français.

L'URL porte le `repositoryId` pour retrouver le secret du dépôt **avant** de parser
le payload : le corps brut est conservé tel quel, la signature est vérifiée en temps
constant, et une signature invalide répond `401` sans rien écrire.

Événements traités : `push`, `pull_request` (`opened`, `reopened`, `synchronize`,
`ready_for_review`) et `create` de type `branch`. `ping` répond `200` et passe
`repositories.webhook_status` à `ok`. Tout le reste répond `202` sans écriture.
Une livraison rejouée par GitHub est ignorée grâce à l'unicité de `delivery_id`.

## Variables d'environnement

| Variable | Rôle |
|---|---|
| `PORT` | Port d'écoute (défaut `3000`), sur `0.0.0.0` |
| `SUPABASE_URL` | URL du projet Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Clé `service_role` — serveur uniquement, jamais dans le front ni dans n8n |
| `N8N_WEBHOOK_URL` | URL du webhook n8n de production |
| `N8N_SHARED_SECRET` | Secret partagé, envoyé dans l'en-tête `x-shared-secret` vers n8n |
| `ALLOWED_ORIGINS` | Origines autorisées pour le CORS, séparées par des virgules |
| `TENANT_PLAN` | Plan de repli si `tenants.plan` n'existe pas encore (`free`, `pro`, `team`). Défaut `free` |

## Ajout d'un dépôt

`POST /repositories` avec le JWT Supabase de l'utilisateur. Le tenant n'est **pas**
déduit du seul jeton : un utilisateur peut appartenir à plusieurs espaces de travail,
il l'indique alors avec `tenantId`.

```bash
curl -X POST https://gitwatch-gateway.devaz.fr/repositories \
  -H "Authorization: Bearer <access_token Supabase>" \
  -H "Content-Type: application/json" \
  -d '{"fullName":"owner/repo","defaultBranch":"main","tenantId":"<uuid de l’espace>","githubToken":"<jeton GitHub>"}'
```

`tenantId` et `githubToken` sont facultatifs.

### Choix de l'espace de travail

`tenantId` est **facultatif** :

- **fourni** : il est vérifié contre les appartenances de l'utilisateur (`owner` ou
  `admin` de cet espace). Sinon `403 FORBIDDEN` — on ne se rabat jamais sur un autre
  espace. Le plan et la limite appliqués sont ceux de cet espace.
- **absent** : on prend l'espace dont l'utilisateur est **propriétaire**, à défaut
  celui dont il est **administrateur**. S'il y en a plusieurs, la requête est refusée
  en `400 INVALID_BODY` (« Précisez l'espace de travail (tenantId). ») plutôt que d'en
  choisir un au hasard.

Un utilisateur à un seul espace n'a donc rien à changer.

### Création automatique du webhook GitHub

`githubToken` (facultatif) est un jeton OAuth GitHub portant le droit **`write:repo_hook`**.
Quand il est fourni, la Gateway crée le webhook après l'enregistrement du dépôt :

```http
POST https://api.github.com/repos/{owner}/{repo}/hooks
```

avec l'URL `/webhooks/github/<repositoryId>`, le secret généré, `content_type: json` et les
événements `push`, `pull_request`, `create`. GitHub envoie ensuite un `ping` : c'est lui qui passe
`repositories.webhook_status` à `ok`, la Gateway n'a rien à faire.

Un refus de GitHub **ne fait pas échouer l'ajout du dépôt** : la réponse reste `201`, avec
`webhook.created: false` et `webhook.error` en français (jeton invalide, droit manquant, dépôt
inaccessible, webhook déjà présent, limite d'appels atteinte). L'URL et le secret restent renvoyés
pour une configuration manuelle.

Le jeton ne sert qu'à cet appel : il n'est **ni stocké en base, ni journalisé**, et il n'apparaît
dans aucune réponse.

Réponse `201` : le dépôt créé, l'URL du webhook GitHub et son secret. Le secret
n'est renvoyé qu'ici, il n'est jamais relisible ni journalisé.

```json
{
  "repository": {
    "id": "uuid",
    "fullName": "owner/repo",
    "defaultBranch": "main",
    "webhookStatus": "pending"
  },
  "webhook": {
    "url": "https://gitwatch-gateway.devaz.fr/webhooks/github/<id>",
    "secret": "…",
    "contentType": "application/json",
    "events": ["push", "pull_request", "create"],
    "created": true
  }
}
```

Si GitHub refuse la création, `created` vaut `false` et `error` porte le motif :

```json
{
  "webhook": {
    "url": "https://gitwatch-gateway.devaz.fr/webhooks/github/<id>",
    "secret": "…",
    "contentType": "application/json",
    "events": ["push", "pull_request", "create"],
    "created": false,
    "error": "Jeton GitHub insuffisant : le droit « write:repo_hook » est requis."
  }
}
```

`created` est absent quand aucun `githubToken` n'est fourni : rien n'a été tenté.

| Statut | Code | Cas |
|---|---|---|
| 400 | `INVALID_BODY` | `fullName` absent ou mal formé, `tenantId` mal formé, espace ambigu ou `githubToken` mal formé |
| 401 | `UNAUTHENTICATED` | JWT absent, invalide ou expiré |
| 403 | `FORBIDDEN` | l'utilisateur n'est ni owner ni admin de l'espace visé |
| 403 | `PLAN_LIMIT` | limite de dépôts du plan de cet espace atteinte |
| 409 | `ALREADY_EXISTS` | dépôt déjà surveillé pour ce tenant |
| 500 | `INTERNAL` | autre erreur, sans détail technique |

La limite de dépôts vient de `tenants.plan` (migration
`20261208120000_tenants_plan.sql`). Tant que cette migration n'est pas appliquée,
la colonne n'existe pas : la Gateway retombe sur `TENANT_PLAN` au lieu d'échouer.

## Relance d'une analyse

`POST /events/:id/retry` avec le JWT Supabase de l'utilisateur. Aucun corps.

```bash
curl -X POST https://gitwatch-gateway.devaz.fr/events/<eventId>/retry \
  -H "Authorization: Bearer <access_token Supabase>"
```

Conditions : l'utilisateur doit être **propriétaire ou administrateur** du tenant de
l'événement (un `member` est en lecture seule), et l'événement doit être `failed`. La
relance remet `status = 'pending'` et vide `analysis_error`, sans remettre
`analysis_attempts` à zéro : le compteur est cumulatif, incrémenté au moment de
l'analyse.

Réponse `202` : `{ "eventId": "uuid", "status": "pending" }`. Le front suit
ensuite les changements d'état par Realtime.

| Statut | Code | Cas |
|---|---|---|
| 401 | `UNAUTHENTICATED` | JWT absent, invalide ou expiré |
| 403 | `FORBIDDEN` | l'utilisateur est `member` du tenant de l'événement |
| 404 | `NOT_FOUND` | événement inconnu, mal formé, ou d'un autre tenant |
| 409 | `NOT_RETRYABLE` | l'événement n'est pas en `failed` |
| 429 | `RETRY_LIMIT` | `analysis_attempts` a atteint 5 |
| 500 | `INTERNAL` | autre erreur, sans détail technique |

Un événement d'un autre tenant répond `404` et non `403`, pour ne pas révéler son
existence. Un membre du tenant, lui, reçoit bien `403`.

## Développement

```bash
npm install
npm run build
npm start
```

## Image Docker

```bash
docker build -t gitwatch-gateway .
docker run --rm -p 3000:3000 --env-file .env gitwatch-gateway
```

## Déploiement

Sur le VPS, la Gateway est un service du `docker-compose.yml` de `/opt/gitwatch`,
derrière Caddy (HTTPS automatique) : `docker compose up -d --build gateway`.
