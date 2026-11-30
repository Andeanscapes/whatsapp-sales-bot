import type { SystemErrorRow } from '../db/repositories/types.js';
import type { CommandContext } from './index.js';

const DEFAULT_HOURS = 24;
const MAX_HOURS = 24 * 30;
const FETCH_LIMIT = 200;
const DETAIL_LINES = 15;
const MAX_TELEGRAM_TEXT = 3900;

export const errorsUsage = 'Uso: /errors [tipo] [horas] — ej. /errors, /errors 6, /errors webhook_parse 48';

function parseArgs(args: string[]): { hours: number; errorType?: string } | null {
  let hours = DEFAULT_HOURS;
  let errorType: string | undefined;
  for (const arg of args) {
    if (/^\d+$/.test(arg)) hours = Math.min(Number(arg), MAX_HOURS);
    else if (/^[a-z0-9_]+$/i.test(arg)) errorType = arg;
    else return null;
  }
  return hours > 0 ? { hours, errorType } : null;
}

function detailLine(row: SystemErrorRow): string {
  const at = row.created_at.slice(5, 16).replace('T', ' ');
  const context = row.context_json ? ` ${row.context_json.slice(0, 200)}` : '';
  return `• ${at}Z [${row.severity}] ${row.error_type}: ${row.message.slice(0, 120)}${context}`;
}

/**
 * Read-only view of `system_errors` from Telegram, so an operator can see what
 * happened without shell access to the server. Rows were masked when written.
 * Sent as plain text: error messages and JSON context routinely contain `_`,
 * `*` or `[`, which would make Telegram reject a Markdown message outright.
 */
export function formatErrors(rows: SystemErrorRow[], hours: number, errorType?: string): string {
  const scope = errorType ? `${errorType}, ` : '';
  if (rows.length === 0) return `✅ Sin errores registrados (${scope}ultimas ${hours}h).`;

  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.error_type} [${row.severity}]`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `• ${key}: ${n}`);

  const head = [
    `🧾 Errores (${scope}ultimas ${hours}h)${rows.length >= FETCH_LIMIT ? ` — mostrando los ${FETCH_LIMIT} mas recientes` : ''}`,
    ...summary.slice(0, 20),
    '',
    'Mas recientes:',
  ].join('\n');
  // Telegram rejects a message over 4096 chars; stop adding detail lines before that.
  let text = head;
  for (const row of rows.slice(0, DETAIL_LINES)) {
    const line = `\n${detailLine(row)}`;
    if (text.length + line.length > MAX_TELEGRAM_TEXT) break;
    text += line;
  }
  return text;
}

export async function errorsHandler(ctx: CommandContext): Promise<string> {
  const parsed = parseArgs(ctx.args);
  if (!parsed) return errorsUsage;
  const since = new Date(Date.now() - parsed.hours * 60 * 60 * 1000).toISOString();
  const rows = ctx.repos.systemErrors.listSince(since, FETCH_LIMIT, parsed.errorType);
  const text = formatErrors(rows, parsed.hours, parsed.errorType);
  if (!ctx.emit) return text;
  ctx.emit({ kind: 'text', text });
  return '';
}
