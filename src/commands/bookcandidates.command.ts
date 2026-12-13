import type { BookingCandidateRow } from '../db/repositories/types.js';
import type { CommandContext } from './index.js';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 180;
const FETCH_LIMIT = 60;
const MAX_TELEGRAM_TEXT = 3900;
const DAY_MS = 24 * 60 * 60 * 1000;

export const bookcandidatesUsage = 'Uso: /bookcandidates [dias] — ej. /bookcandidates, /bookcandidates 60';

function signals(row: BookingCandidateRow): string {
  return [
    row.inbound_media > 0 ? `📎${row.inbound_media}` : null,
    row.payment_words > 0 ? '💸pago' : null,
    row.operator_messages > 0 ? `👤${row.operator_messages}` : null,
    row.alerts > 0 ? `🔔${row.alerts}` : null,
  ].filter((part): part is string => part !== null).join(' ');
}

function candidateBlock(row: BookingCandidateRow): string {
  const facts = [
    row.collected_name ?? 'sin nombre',
    `score ${row.lead_score ?? 0}`,
    row.collected_people != null ? `${row.collected_people} pers` : null,
    row.collected_plan,
    row.collected_date,
    `ult. ${row.last_seen_at.slice(0, 10)}`,
  ].filter((part): part is string => !!part).join(' · ');
  const last = row.last_inbound ? `\n  "${row.last_inbound.replace(/\s+/g, ' ').slice(0, 80)}"` : '';
  return `• ${facts} ${signals(row)}${last}\n  /booking ${row.customer_phone} AAAA-MM-DD`;
}

/**
 * Read-only list of unbooked leads that may have paid: an inbound photo or document,
 * payment words, operator messages, an owner alert or a high score. It never books:
 * deposits often arrive through the operator's own channels, so only the owner knows
 * who paid. Plain text: names and messages contain Markdown characters.
 */
export async function bookcandidatesHandler(ctx: CommandContext): Promise<string> {
  const arg = ctx.args[0];
  if (arg !== undefined && !/^\d+$/.test(arg)) return bookcandidatesUsage;
  const days = Math.min(Math.max(Number(arg ?? DEFAULT_DAYS), 1), MAX_DAYS);
  const rows = ctx.repos.conversation.listBookingCandidates(new Date(Date.now() - days * DAY_MS).toISOString(), FETCH_LIMIT);
  if (rows.length === 0) return `✅ Sin candidatos a reserva en los ultimos ${days} dias.`;

  let text = `🧾 Posibles reservas sin registrar (${days} dias): ${rows.length}\n📎 foto/doc · 💸 palabras de pago · 👤 msgs operador · 🔔 alertas\nCopia el /booking de quien SI pago y pon la fecha del pago.`;
  let shown = 0;
  for (const row of rows) {
    const block = `\n\n${candidateBlock(row)}`;
    if (text.length + block.length > MAX_TELEGRAM_TEXT) break;
    text += block;
    shown += 1;
  }
  if (shown < rows.length) text += `\n\n… ${rows.length - shown} mas. Reduce los dias para verlos.`;
  return text;
}
