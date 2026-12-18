import { parseStoredTimestamp } from '../services/followup-consent.js';
import { logSystemError } from '../services/error-logger.js';
import type { CommandContext } from './index.js';

const BATCH = 200;
/** Replies past Meta's 24h window would be rejected; leave those to the operator. */
const REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;

/**
 * Re-runs quarantined webhook items through the normal parser and inbound queue
 * after a fix is deployed. Without `confirm` it only reports what would happen.
 * An item that still cannot be parsed stays quarantined; an item whose message
 * was already processed is marked replayed and deduped away, never answered twice.
 */
export async function replayskippedHandler(ctx: CommandContext): Promise<string> {
  const confirm = ctx.args[0] === 'confirm';
  const pending = ctx.repos.webhookQuarantine.listPending(BATCH);
  if (pending.length === 0) return 'Cuarentena vacia: no hay mensajes descartados pendientes.';

  const cutoff = Date.now() - REPLAY_WINDOW_MS;
  const inWindow = pending.filter(item => new Date(item.created_at).getTime() >= cutoff);
  let stale = pending.length - inWindow.length;

  // Dynamic import: the webhook route imports the Telegram bot, which imports
  // the command registry, so a static import here would be a load-time cycle.
  const { extractWebhookItems, enqueueInboundMessages, payloadFromQuarantine } = await import('../routes/whatsapp-webhook.route.js');

  let recoverable = 0;
  let stillFailing = 0;
  let enqueued = 0;
  for (const item of inWindow) {
    let extraction;
    try {
      extraction = extractWebhookItems(payloadFromQuarantine(item.raw_json));
    } catch (err) {
      logSystemError('webhook_replay', 'warning', err, { quarantineId: item.id });
      stillFailing += 1;
      continue;
    }
    if (extraction.messages.length === 0) {
      stillFailing += 1;
      continue;
    }
    const messages = extraction.messages.map(msg => ({ ...msg, timestamp: msg.timestamp || new Date(parseStoredTimestamp(item.created_at)).toISOString() }))
      .filter(msg => Date.parse(msg.timestamp) >= cutoff);
    if (!messages.length) {
      stale += 1;
      continue;
    }
    recoverable += 1;
    if (!confirm) continue;
    enqueued += enqueueInboundMessages(ctx.repos, messages);
    ctx.repos.webhookQuarantine.markReplayed(item.id);
  }

  const lines = [
    confirm ? '♻️ Reproceso de mensajes descartados' : '🔎 Vista previa (nada enviado)',
    `• Pendientes: ${pending.length}`,
    `• Recuperables ahora: ${recoverable}`,
    `• Siguen fallando: ${stillFailing}`,
    `• Fuera de la ventana de 24h (no se reprocesan): ${stale}`,
  ];
  if (confirm) lines.push(`• Encolados al bot: ${enqueued}`);
  else if (recoverable > 0) lines.push('Para reprocesar: /replayskipped confirm');
  return lines.join('\n');
}
