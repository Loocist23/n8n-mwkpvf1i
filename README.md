# GitWatch — déploiement VPS

Dépôt de déploiement de GitWatch : n8n + Gateway derrière Caddy, sur un seul VPS
Docker. Supabase reste la source de vérité (schéma `n8n` pour n8n, schéma `public`
pour l'application).

```
GitHub ──webhook──► gitwatch-gateway.<domaine> (Caddy) ──► Gateway (Fastify)
                                                             │
                                                             ▼
Angular ──► Supabase (Auth + Postgres + Realtime) ◄── n8n ◄────┘
                    (gitwatch-n8n.<domaine> via Caddy)
```

## Contenu du dépôt

| Chemin | Rôle |
|---|---|
| `docker-compose.yml` | Les trois services : `caddy`, `n8n`, `gateway` |
| `Caddyfile` | Reverse proxy + HTTPS automatique (Let's Encrypt) |
| `.env.example` | Toutes les variables, à copier en `.env` |
| `gateway/` | Code de la Gateway (TypeScript / Fastify) |
| `n8n/workflows/` | Export des workflows n8n, pour la reproductibilité |
| `.github/workflows/` | CI (build, validation) et déploiement automatique |

## Prérequis

- Un VPS Ubuntu/Debian avec accès SSH et Docker installé
  (`curl -fsSL https://get.docker.com | sh`)
- Deux enregistrements **A** pointant vers l'IP du VPS :
  `gitwatch-n8n.<domaine>` et `gitwatch-gateway.<domaine>`
- Un projet Supabase avec le schéma `n8n` et les rôles `n8n_user` / `n8n_worker`

Caddy a besoin que le DNS pointe **avant** le premier démarrage, sinon il ne peut
pas obtenir les certificats.

## Installation

```bash
sudo git clone https://github.com/Loocist23/n8n-mwkpvf1i.git /opt/gitwatch
cd /opt/gitwatch
cp .env.example .env
chmod 600 .env
nano .env          # renseigner toutes les valeurs
```

Puis, dans l'ordre :

```bash
docker compose up -d caddy      # 1. HTTPS d'abord
docker compose up -d n8n        # 2. n8n se connecte à Supabase
docker compose up -d gateway    # 3. la Gateway
docker compose logs -f n8n
```

Signes de succès :

- n8n : `Editor is now accessible via: https://gitwatch-n8n.<domaine>`
- Gateway : `https://gitwatch-gateway.<domaine>/health` répond `200`

Le premier démarrage de n8n prend une à deux minutes : il applique ses migrations
sur le schéma `n8n` de Supabase.

## n8n : workflows et credentials

Les deux workflows sont versionnés dans `n8n/workflows/`. Pour les (ré)importer :

```bash
docker compose exec -T n8n n8n import:workflow \
  --input=/tmp/workflows.json --userId=<id de l'utilisateur n8n>
```

Les identifiants de credentials contenus dans l'export sont propres à l'instance
qui a produit l'export. Sur une instance neuve, il faut créer les credentials
**avant** d'importer, ou corriger les références depuis l'interface.

Trois credentials sont nécessaires :

| Nom | Type | Contenu |
|---|---|---|
| `GitWatch app - Postgres n8n_worker` | Postgres | pooler Supabase, rôle `n8n_worker.<project-ref>`, SSL `require` |
| `Mistral API` | Header Auth | `Authorization: Bearer <clé Mistral>` |
| — | — | le secret partagé n'est pas un credential : il est lu via `{{ $env.N8N_SHARED_SECRET }}` |

Après import, publier les workflows (`n8n publish:workflow --id=<id>`) puis
redémarrer n8n pour que les webhooks soient enregistrés.

## Notifications e-mail

Après chaque analyse, le workflow interroge `public.claim_event_notification(event_id)`
et envoie un e-mail par destinataire renvoyé.

Prérequis : la migration `20261208200000_email_notifications.sql` doit être appliquée
sur Supabase. Elle crée `analyses.notified_at` et les deux fonctions. Sans elle,
l'étape « Destinataires » échoue.

| Étape | Rôle |
|---|---|
| `Destinataires` | `claim_event_notification` : renvoie les destinataires et marque l'analyse comme notifiée, atomiquement |
| `Preparer email` | objet et corps HTML, toutes les valeurs échappées |
| `Brevo` | envoi, 2 tentatives |
| `Liberer la notification` | branche d'erreur : `release_event_notification`, pour qu'un réessai soit possible |

**0 ligne renvoyée = ne rien envoyer.** C'est le cas normal quand le seuil d'urgence
n'est pas atteint, quand les notifications sont désactivées, ou quand l'analyse a déjà
été notifiée. Ce n'est pas une erreur, et il ne faut pas rappeler la fonction pour
« vérifier » : le premier appel consomme la notification.

Fournisseur : **Brevo** (nœud natif n8n, 300 e-mails/jour en gratuit). Il faut :

- un credential n8n `GitWatch Brevo` de type `brevoApi`, contenant la clé API
- `MAIL_FROM` dans le `.env`, correspondant à un expéditeur vérifié chez Brevo
- `DASHBOARD_URL` dans le `.env`, pour le lien du corps de l'e-mail

Vérifier que le rôle `n8n_worker` peut exécuter les fonctions :

```sql
select has_function_privilege('n8n_worker', 'public.claim_event_notification(uuid)', 'execute');
```

### n8n en mode headless

n8n tourne en **moteur seul** : `N8N_DISABLE_UI=true`. Le `FrontendService` et
les contrôleurs réservés à l'interface ne sont pas chargés, la racine répond
`404`. Il n'y a donc aucun éditeur web, ni sur Internet ni ailleurs.

Côté réseau, Caddy ne laisse de toute façon passer que `/webhook/*` sur
`gitwatch-n8n.<domaine>` ; tout le reste répond `404`. Défense en profondeur :
même si l'UI était réactivée, elle ne serait pas joignable.

Conséquence pratique : les workflows ne se modifient plus dans un navigateur.
Ils se gèrent par CLI, dans le conteneur :

```bash
docker compose exec -T n8n n8n import:workflow --input=/tmp/wf.json --userId=<id>
docker compose exec -T n8n n8n publish:workflow --id=<workflowId>
docker compose exec -T n8n n8n export:workflow --all --output=/tmp/export.json
```

L'API REST reste disponible en interne, accessible par tunnel SSH si besoin :

```bash
ssh -N -L 5678:localhost:5678 vps8gb
```

Les credentials, eux, ont été créés une fois pour toutes et vivent chiffrés dans
le schéma `n8n` de Supabase. Les modifier suppose de repasser par l'API REST ou
d'importer un fichier de credentials.

## Gateway

Voir [`gateway/README.md`](gateway/README.md) pour le détail. En résumé :

| Méthode | Chemin | Rôle |
|---|---|---|
| `GET` | `/health` | Sonde de disponibilité |
| `POST` | `/webhooks/github/:repositoryId` | Réception des webhooks GitHub |
| `POST` | `/repositories` | Ajout d'un dépôt par un utilisateur authentifié |
| `POST` | `/events/:id/retry` | Relance de l'analyse d'un événement en échec |

Toutes les erreurs suivent la forme `{ "code": "...", "message": "..." }`.

## CI / CD

### Intégration continue — `.github/workflows/ci.yml`

Déclenchée sur chaque push et chaque pull request vers `main` :

- installation des dépendances de la Gateway et vérification TypeScript (`tsc --noEmit`)
- build de l'image Docker de la Gateway
- validation du `docker-compose.yml` et du `Caddyfile`
- validation syntaxique des workflows n8n

### Déploiement — `.github/workflows/deploy.yml`

Déclenché quand la CI passe sur `main`, et manuellement depuis l'onglet *Actions*.

Il se connecte en SSH au VPS, aligne `/opt/gitwatch` sur `origin/main`
(`git reset --hard`), puis `docker compose up -d --build`. Le `.env` n'est pas
versionné : il survit au déploiement.

Secrets à créer dans **Settings › Secrets and variables › Actions** :

| Secret | Contenu |
|---|---|
| `VPS_HOST` | IP ou nom d'hôte du VPS |
| `VPS_USER` | utilisateur SSH (ex. `ubuntu`) |
| `VPS_SSH_KEY` | clé privée SSH dédiée au déploiement |

La clé publique correspondante doit figurer dans `~/.ssh/authorized_keys` du VPS.
Utiliser une paire dédiée au déploiement, pas la clé personnelle.

## Exploitation

```bash
cd /opt/gitwatch

docker compose ps                  # état des services
docker compose logs -f gateway     # logs de la Gateway
docker compose logs -f n8n         # logs de n8n
docker compose restart n8n         # redémarrage d'un service
docker compose up -d --build       # reconstruire après un changement de code
```

### Mise à jour de n8n

Changer le tag dans `docker-compose.yml` (jamais `latest`), puis :

```bash
docker compose pull n8n && docker compose up -d n8n
```

### Sauvegarde

Les données applicatives vivent dans Supabase. Seul le volume `n8n_data` contient
des fichiers locaux :

```bash
docker run --rm -v gitwatch_n8n_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/n8n_data.tgz /data
```

## Dépannage

**`Database is not ready!` sur les webhooks n8n** — n8n est encore en train de se
reconnecter à Supabase après un redémarrage. Attendre une à deux minutes.

**Les analyses mettent une quinzaine de secondes** — le VPS est à Singapour et
Supabase à Francfort, soit ~207 ms de RTT. n8n enchaîne une trentaine d'aller-retours
vers la base avant de répondre à un webhook. Le pool de connexions est élargi
(`DB_POSTGRESDB_POOL_SIZE=10`) pour limiter les reconnexions. Le seul vrai correctif
serait de rapprocher le VPS de la base.

**Un événement reste `pending`** — le workflow de rattrapage le reprend toutes les
10 minutes. Au-delà de 3 tentatives il est marqué `failed`, et peut être relancé
depuis le dashboard (`POST /events/:id/retry`).

**`n8n Task Broker's port 5679 is already in use`** — les commandes CLI `n8n execute`
ne fonctionnent pas pendant que l'instance tourne. Utiliser l'interface ou le webhook.
