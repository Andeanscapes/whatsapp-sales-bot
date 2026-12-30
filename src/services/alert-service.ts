import type { Repositories } from '../db/repositories/index.js';
import { env } from '../config/env.js';
import { getSkills } from './skill-loader.js';
import { logger } from '../config/logger.js';
import { sendTelegramMessage } from './telegram-bot.js';
import { assignLine, isReferralLine } from './lead-routing.js';
import { bridgeMessages } from './bridge-messages.js';
import { RESERVATION_ALERT_COOLDOWN_MS } from './constants.js';
import { formatAdReferral } from './ad-referral.js';
import { formatChildAges } from './qualification-format.js';
import type { AvailabilityRequest } from './types.js';
import type { OwnerAlertOutboxRow } from '../db/repositories/types.js';
import { logSystemError } from './error-logger.js';

const ALERT_FETCH_TIMEOUT_MS = 10_000;
const MAX_ALERT_LENGTH = 4_000;
/** In-turn retry after a transient failure (timeout, network, 429, 5xx). */
export const INLINE_RETRY_DELAY_MS = 3_000;
const MAX_INLINE_RETRY_DELAY_MS = 10_000;
/** A customer is waiting on the team: queued alerts retry every minute... */
export const OUTBOX_RETRY_EVERY_MS = 60_000;
/** ...for 24h, then they are abandoned and reported as critical. */
export const OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A 'sending' row older than this belongs to a dead worker and may be reclaimed. */
const OUTBOX_STALE_SENDING_MS = 2 * 60 * 1000;
const OUTBOX_BATCH = 20;
/** The handoff turn sends its own alert (with an in-turn retry); the safety net waits past it. */
export const HANDOFF_ALERT_GRACE_MS = 2 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

let startupWarned = false;

export interface AlertRequest {
  availabilityRequest?: AvailabilityRequest;
  customerPhone: string;
  score: number;
  intent: string;
  message: string;
  name?: string;
  date?: string;
  people?: string;
  transport?: string;
  /** Optional operator hint appended after the template body. */
  reason?: string;
  /** Dedupe key for `payment_superseded`: one alert per Mercado Pago payment, ever. */
  paymentId?: string;
}

async function sendWhatsAppAlert(body: string): Promise<void> {
  const url = `https://graph.facebook.com/${env.WHATSAPP_GRAPH_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(ALERT_FETCH_TIMEOUT_MS),
    headers: {
      'Authorization': `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: env.OWNER_PERSONAL_WHATSAPP_NUMBER,
      type: 'text',
      text: { body },
    }),
  });
  if (!response.ok) throw new Error(`WhatsApp owner alert failed: ${response.status}`);
}

/**
 * One alert per type per UTC day, counted from the last bridge close when that is later:
 * a lead alerted, bridged and hot again after the bridge pages again. Before this an
 * alert in the morning silenced the same lead for the rest of the day.
 */
function wasOwnerAlertedToday(repos: Repositories, customerPhone: string, alertType: string): boolean {
  const closedAt = repos.conversation.getByPhone(customerPhone)?.last_bridge_closed_at;
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  if (closedAt && closedAt > todayUtc) return repos.ownerAlert.wasAlertedSince(customerPhone, alertType, closedAt);
  return repos.ownerAlert.wasAlertedToday(customerPhone, alertType);
}

function leadTemperatureEmoji(score: number): string {
  if (score >= 60) return '🔥';
  if (score >= 30) return '🌡️';
  return '🧊';
}

function storedLeadContext(repos: Repositories, customerPhone: string): string | null {
  const conversation = repos.conversation.getByPhone(customerPhone);
  if (!conversation) return null;

  const childAges = formatChildAges(conversation.collected_child_ages_json);
  const adReferral = formatAdReferral(conversation.ad_referral_json);
  const lines = [
    conversation.collected_plan ? `Plan: ${conversation.collected_plan}` : null,
    conversation.collected_adults != null ? `Adultos: ${conversation.collected_adults}` : null,
    conversation.collected_children != null ? `Ninos: ${conversation.collected_children}` : null,
    childAges ? `Edades ninos: ${childAges}` : null,
    conversation.collected_travel_origin ? `Origen viaje: ${conversation.collected_travel_origin}` : null,
    conversation.entry_marker
      ? `Entrada: ${conversation.entry_marker} (${conversation.entry_temperature ?? 'unknown'})`
      : null,
    adReferral ? `Anuncio: ${adReferral}` : null,
  ].filter((line): line is string => line !== null);

  return lines.length > 0 ? lines.join('\n') : null;
}

function fitAlert(body: string): string {
  return body.length <= MAX_ALERT_LENGTH ? body : `${body.slice(0, MAX_ALERT_LENGTH - 3)}...`;
}

export async function sendAlert(request: AlertRequest, repos: Repositories): Promise<boolean> {
  const alertType = request.intent === 'reservation_handoff' || request.intent === 'reservation_intent' || request.intent === 'payment_received' || request.intent === 'unsafe_reservation_blocked' || request.intent === 'policy_violation_blocked' || request.intent === 'media_marker_unhonoured' || request.intent === 'quote_mismatch_blocked' || request.intent === 'payment_superseded' || request.intent === 'system_error' || request.intent === 'dynamic_pricing_unavailable' || request.intent === 'call_requested' || request.intent === 'human_requested' || request.intent === 'child_under_minimum_age' || request.intent === 'payment_receipt' || request.intent === 'handoff_unalerted'
    ? request.intent
    : request.score >= env.URGENT_LEAD_THRESHOLD ? 'urgent' : 'hot';
  const repeatableReservationAlert = alertType === 'reservation_handoff' || alertType === 'reservation_intent' || alertType === 'payment_received';
  const ledgerType = request.availabilityRequest
    ? `availability_check:${request.availabilityRequest.planId ?? request.availabilityRequest.siteId ?? 'sin_sitio'}:${request.availabilityRequest.date}`
    : alertType === 'payment_superseded' && request.paymentId
      ? `payment_superseded:${request.paymentId}`
      : alertType;
  // A payment on a replaced link is money to reconcile: one alert per payment id, with no
  // time cooldown. Mercado Pago sends several notifications for the same payment.
  if (alertType === 'payment_superseded') {
    if (request.paymentId && repos.ownerAlert.wasAlertedSince(request.customerPhone, ledgerType, new Date(0).toISOString())) {
      logger.info({ alertType }, '[ALERT] superseded payment already alerted');
      return true;
    }
  } else if (repeatableReservationAlert) {
    const sinceIso = new Date(Date.now() - RESERVATION_ALERT_COOLDOWN_MS).toISOString();
    if (repos.ownerAlert.wasAlertedSince(request.customerPhone, ledgerType, sinceIso)) {
      logger.info({ customerPhone: request.customerPhone, alertType }, '[ALERT] skipped reservation alert within cooldown');
      return true;
    }
  } else if (wasOwnerAlertedToday(repos, request.customerPhone, alertType)) {
    logger.info({ customerPhone: request.customerPhone, alertType }, '[ALERT] skipped duplicate owner alert');
    return true;
  }

  const skills = getSkills();
  const template = skills.salesStrategy.ownerAlertTemplate;
  let body = template
    .replace('{{leadEmoji}}', leadTemperatureEmoji(request.score))
    .replace('{{score}}', String(request.score))
    .replaceAll('{{customerPhone}}', request.customerPhone)
    .replace('{{name}}', request.name ?? 'unknown')
    .replace('{{intent}}', request.intent)
    .replace('{{date}}', request.availabilityRequest?.date ?? request.date ?? 'unknown')
    .replace('{{people}}', request.people ?? 'unknown')
    .replace('{{transportNeed}}', request.transport ?? 'unknown')
    .replace('{{lastMessage}}', request.message);
  if (request.reason) body = `${body}\n\n⚠️ ${request.reason}`;
  if (request.availabilityRequest) {
    const { planId, siteId, date, published } = request.availabilityRequest;
    const target = planId ?? siteId ?? 'sitio sin elegir';
    body = published
      ? `${body}\n\nConsulta de cupo (sin reserva): ${target} · ${date}`
      : `${body}\n\n📅 Fecha NO publicada solicitada: ${date} · ${target}. Solo el equipo puede confirmarla.`;
  }
  const storedContext = storedLeadContext(repos, request.customerPhone);
  if (storedContext) body = `${body}\n\n${storedContext}`;

  let outcome = await routeAlert(repos, request.customerPhone, body);
  if (!outcome.delivered && outcome.transient) {
    // A short network blip should not cost the lead a minute: one more try in-turn.
    await sleep(Math.min(outcome.retryAfterMs ?? INLINE_RETRY_DELAY_MS, MAX_INLINE_RETRY_DELAY_MS));
    outcome = await routeAlert(repos, request.customerPhone, body);
  }

  if (outcome.delivered) {
    repos.ownerAlert.insert(request.customerPhone, env.ALERT_CHANNEL, request.score, ledgerType, outcome.sentBody);
    return true;
  }
  queueAlert(repos, request.customerPhone, ledgerType, request.score, body, outcome.error);
  return false;
}

interface RouteOutcome {
  delivered: boolean;
  /** Timeout, network, 429 or 5xx: worth retrying in seconds. */
  transient: boolean;
  retryAfterMs: number | null;
  error: string | null;
  /** The text actually sent (footer added, capped), recorded in the ledger. */
  sentBody: string;
}

function failureKind(err: unknown): { transient: boolean; retryAfterMs: number | null; error: string } {
  const error = err instanceof Error ? err.message : String(err);
  // Matched by name, not instanceof: tests mock telegram-bot without the error class.
  if (err instanceof Error && err.name === 'TelegramRateLimitError' && 'retryAfterMs' in err && typeof err.retryAfterMs === 'number') {
    return { transient: true, retryAfterMs: err.retryAfterMs, error };
  }
  // undici reports connection-level failures as TypeError('fetch failed'); any other
  // TypeError is a bug, not a network blip, and must not be retried in-turn.
  const transient = err instanceof Error
    && (err.name === 'TimeoutError' || err.name === 'AbortError'
      || (err instanceof TypeError && /fetch failed/i.test(err.message))
      || /failed: 5\d\d\b/.test(err.message));
  return { transient, retryAfterMs: null, error };
}

/** Sends one alert body through the lead's line, the owner fallback or ALERT_CHANNEL. Never throws. */
async function routeAlert(repos: Repositories, customerPhone: string, baseBody: string): Promise<RouteOutcome> {
  const delivered = (sentBody: string): RouteOutcome => ({ delivered: true, transient: false, retryAfterMs: null, error: null, sentBody });
  const failed = (sentBody: string, err: unknown): RouteOutcome => ({ delivered: false, ...failureKind(err), sentBody });
  // Sticky, deterministic assignment. Resolving it here locks the owning line as
  // soon as the first alert fires (not only at reservation handoff), so every
  // alert routes to the line that owns the lead. assignLine is idempotent.
  const assignedLine = assignLine(repos, customerPhone);

  if (assignedLine) {
    const body = fitAlert(`${baseBody}\n\n${bridgeMessages.alertFooter({
      label: assignedLine.label,
      agentName: assignedLine.agentName,
      type: assignedLine.type,
      bridge: assignedLine.type === 'bridge',
      displayNumber: isReferralLine(assignedLine) ? assignedLine.displayNumber : undefined,
    })}`);
    try {
      await sendTelegramMessage(assignedLine.telegramChatId, body);
      return delivered(body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ chatId: assignedLine.telegramChatId, reason }, '[ALERT] agent Telegram delivery failed — chat may not have /started the bot');
      // Fallback to the owner chat so a hot lead is never silently lost. A
      // successful fallback still counts as delivered (alert gets recorded).
      if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_CHAT_ID !== assignedLine.telegramChatId) {
        try {
          await sendTelegramMessage(env.TELEGRAM_CHAT_ID, bridgeMessages.fallbackAlert(body));
          return delivered(body);
        } catch (fallbackErr) {
          logger.warn({ chatId: env.TELEGRAM_CHAT_ID }, '[ALERT] fallback owner notification also failed');
          return failed(body, fallbackErr);
        }
      }
      return failed(body, err);
    }
  }

  const body = fitAlert(baseBody);
  if (env.ALERT_CHANNEL === 'telegram') {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      if (!startupWarned) {
        logger.warn('[ALERT] ALERT_CHANNEL=telegram but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is empty — alerts will be logged, not sent to Telegram');
        startupWarned = true;
      }
      logger.info({ body }, '[ALERT] log channel (telegram misconfigured)');
      return delivered(body);
    }
    try {
      await sendTelegramMessage(env.TELEGRAM_CHAT_ID, body);
      return delivered(body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ chatId: env.TELEGRAM_CHAT_ID, reason }, '[ALERT] owner Telegram delivery failed');
      return failed(body, err);
    }
  }
  if (env.ALERT_CHANNEL === 'whatsapp') {
    try {
      await sendWhatsAppAlert(body);
      return delivered(body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ reason }, '[ALERT] owner WhatsApp delivery failed');
      return failed(body, err);
    }
  }
  logger.info({ body }, '[ALERT] log channel');
  return delivered(body);
}

function queueAlert(repos: Repositories, phone: string, alertType: string, score: number, body: string, error: string | null): void {
  try {
    const nextAttemptAt = new Date(Date.now() + OUTBOX_RETRY_EVERY_MS).toISOString();
    const id = repos.ownerAlertOutbox.enqueue({ phone, alertType, score, body, error, nextAttemptAt });
    logger.warn({ outboxId: id, alertType }, '[ALERT_OUTBOX] undelivered alert queued for retry');
  } catch (err) {
    logger.error({ err, alertType }, '[ALERT_OUTBOX] could not queue undelivered alert');
  }
}

function bogotaClock(iso: string): string {
  return new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
}

/** Why a queued alert no longer needs sending, or null when it still does. */
function supersededReason(repos: Repositories, row: OwnerAlertOutboxRow): string | null {
  const conversation = repos.conversation.getByPhone(row.customerPhone);
  if (!conversation) return 'customer_deleted';
  if (conversation.opt_out_at) return 'opted_out';
  if (repos.bridgeSession.getByCustomer(row.customerPhone)) return 'bridge_active';
  if (repos.ownerAlert.wasAlertedSince(row.customerPhone, row.alertType, row.createdAt)) return 'alerted_since';
  return null;
}

/**
 * Retries queued alerts every minute for 24h. Telegram only: it never writes to a
 * customer, so it adds no outbound path (invariant 10). Never throws.
 */
export async function retryQueuedAlerts(repos: Repositories, now: Date = new Date()): Promise<number> {
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - OUTBOX_STALE_SENDING_MS).toISOString();
  let delivered = 0;
  for (const row of repos.ownerAlertOutbox.listDue(nowIso, staleBefore, OUTBOX_BATCH)) {
    if (!repos.ownerAlertOutbox.claim(row.id, nowIso, staleBefore)) continue;
    try {
      const reason = supersededReason(repos, row);
      if (reason) {
        repos.ownerAlertOutbox.markSuperseded(row.id, reason);
        logger.info({ outboxId: row.id, reason }, '[ALERT_OUTBOX] queued alert no longer needed');
        continue;
      }
      const outcome = await routeAlert(repos, row.customerPhone, `${bridgeMessages.lateAlertPrefix(bogotaClock(row.createdAt))}\n\n${row.body}`);
      if (outcome.delivered) {
        repos.ownerAlert.insert(row.customerPhone, env.ALERT_CHANNEL, row.score, row.alertType, outcome.sentBody);
        repos.ownerAlertOutbox.markDelivered(row.id);
        delivered += 1;
        logger.warn({ outboxId: row.id, attempts: row.attempts + 1, delayMinutes: Math.round((now.getTime() - Date.parse(row.createdAt)) / 60_000) },
          '[ALERT_OUTBOX] queued alert delivered late');
        continue;
      }
      const error = outcome.error ?? 'undelivered';
      if (now.getTime() - Date.parse(row.createdAt) >= OUTBOX_MAX_AGE_MS) {
        repos.ownerAlertOutbox.markAbandoned(row.id, error);
        logSystemError('alert_send', 'critical', new Error('Queued owner alert abandoned after 24h'), { phone: row.customerPhone, alertType: row.alertType, attempts: row.attempts + 1 });
      } else {
        repos.ownerAlertOutbox.reschedule(row.id, new Date(now.getTime() + OUTBOX_RETRY_EVERY_MS).toISOString(), error);
      }
    } catch (err) {
      repos.ownerAlertOutbox.reschedule(row.id, new Date(now.getTime() + OUTBOX_RETRY_EVERY_MS).toISOString(), err instanceof Error ? err.message : String(err));
      logger.error({ err, outboxId: row.id }, '[ALERT_OUTBOX] retry failed unexpectedly');
    }
  }
  return delivered;
}

/**
 * Safety net: a lead waiting for the team (human_pending) whose alert was never sent
 * nor queued, e.g. the process died between the handoff and the send. Pages through
 * sendAlert, so dedupe, routing, in-turn retry and the queue all apply.
 */
export async function recoverUnalertedHandoffs(repos: Repositories, now: Date = new Date()): Promise<string[]> {
  if (repos.isPaused()) return [];
  const since = new Date(now.getTime() - OUTBOX_MAX_AGE_MS).toISOString();
  const enteredBefore = new Date(now.getTime() - HANDOFF_ALERT_GRACE_MS).toISOString();
  const recovered: string[] = [];
  for (const lead of repos.ownerAlertOutbox.listUnalertedHandoffs(since, enteredBefore, RESERVATION_ALERT_COOLDOWN_MS, OUTBOX_BATCH)) {
    const conversation = repos.conversation.getByPhone(lead.customerPhone);
    const lastInbound = repos.message.getRecentMessages(lead.customerPhone, 10).filter(entry => entry.role === 'user').at(-1)?.content ?? '';
    logger.warn({ waitingSince: lead.humanPendingAt }, '[ALERT_OUTBOX] lead waiting for the team without an alert');
    await sendAlert({
      customerPhone: lead.customerPhone,
      score: lead.score,
      intent: 'handoff_unalerted',
      message: lastInbound,
      name: String(conversation?.collected_name ?? 'unknown'),
      date: String(conversation?.collected_date ?? 'unknown'),
      people: String(conversation?.collected_people ?? 'unknown'),
      transport: String(conversation?.collected_transport_need ?? 'unknown'),
      reason: bridgeMessages.unalertedHandoffReason(bogotaClock(lead.humanPendingAt), lead.customerPhone),
    }, repos);
    recovered.push(lead.customerPhone);
  }
  return recovered;
}
