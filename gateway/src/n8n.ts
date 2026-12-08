import type { FastifyBaseLogger } from 'fastify';
import { env } from './env.js';

/**
 * Déclenche le workflow d'analyse n8n sans bloquer la réponse.
 *
 * n8n enchaîne une trentaine d'aller-retours vers le pooler Supabase avant de
 * répondre à un webhook : le VPS est à Singapour et la base à Francfort, soit
 * ~207 ms de RTT. D'où un délai large — l'appel étant détaché, il ne retarde
 * jamais la réponse à GitHub. En cas d'échec l'événement reste `pending` et le
 * workflow de rattrapage le reprend.
 */
export async function triggerN8n(eventId: string, log: FastifyBaseLogger): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(env.n8nWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shared-secret': env.n8nSharedSecret },
      body: JSON.stringify({ event_id: eventId }),
      signal: controller.signal,
    });
    if (!response.ok) {
      log.warn({ eventId, status: response.status }, 'n8n a refusé le déclenchement');
    }
  } catch (error) {
    log.warn({ eventId, err: (error as Error).message }, 'appel n8n échoué, événement laissé pending');
  } finally {
    clearTimeout(timeout);
  }
}
