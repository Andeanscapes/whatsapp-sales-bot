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

const ALERT_FETCH_TIMEOUT_MS = 10_000;
const MAX_ALERT_LENGTH = 4_000;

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
  const alertType = request.intent === 'reservation_handoff' || request.intent === 'reservation_intent' || request.intent === 'payment_received' || request.intent === 'unsafe_reservation_blocked' || request.intent === 'policy_violation_blocked' || request.intent === 'media_marker_unhonoured' || request.intent === 'quote_mismatch_blocked' || request.intent === 'payment_superseded' || request.intent === 'system_error' || request.intent === 'dynamic_pricing_unavailable' || request.intent === 'call_requested' || request.intent === 'child_under_minimum_age' || request.intent === 'payment_receipt'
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
  // Sticky, deterministic assignment. Resolving it here locks the owning line as
  // soon as the first alert fires (not only at reservation handoff), so every
  // alert routes to the line that owns the lead. assignLine is idempotent.
  const assignedLine = assignLine(repos, request.customerPhone);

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

  let delivered = false;

  if (assignedLine) {
    body = `${body}\n\n${bridgeMessages.alertFooter({
      label: assignedLine.label,
      agentName: assignedLine.agentName,
      type: assignedLine.type,
      bridge: assignedLine.type === 'bridge',
      displayNumber: isReferralLine(assignedLine) ? assignedLine.displayNumber : undefined,
    })}`;
    body = fitAlert(body);
    try {
      await sendTelegramMessage(assignedLine.telegramChatId, body);
      delivered = true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ chatId: assignedLine.telegramChatId, reason }, '[ALERT] agent Telegram delivery failed — chat may not have /started the bot');
      // Fallback to the owner chat so a hot lead is never silently lost. A
      // successful fallback still counts as delivered (alert gets recorded).
      if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_CHAT_ID !== assignedLine.telegramChatId) {
        try {
          await sendTelegramMessage(env.TELEGRAM_CHAT_ID, bridgeMessages.fallbackAlert(body));
          delivered = true;
        } catch {
          logger.warn({ chatId: env.TELEGRAM_CHAT_ID }, '[ALERT] fallback owner notification also failed');
        }
      }
    }
  } else if (env.ALERT_CHANNEL === 'telegram') {
    body = fitAlert(body);
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      if (!startupWarned) {
        logger.warn('[ALERT] ALERT_CHANNEL=telegram but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is empty — alerts will be logged, not sent to Telegram');
        startupWarned = true;
      }
      logger.info({ body }, '[ALERT] log channel (telegram misconfigured)');
      delivered = true;
    } else {
      try {
        await sendTelegramMessage(env.TELEGRAM_CHAT_ID, body);
        delivered = true;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn({ chatId: env.TELEGRAM_CHAT_ID, reason }, '[ALERT] owner Telegram delivery failed');
      }
    }
  } else if (env.ALERT_CHANNEL === 'whatsapp') {
    body = fitAlert(body);
    try {
      await sendWhatsAppAlert(body);
      delivered = true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ reason }, '[ALERT] owner WhatsApp delivery failed');
    }
  } else {
    body = fitAlert(body);
    logger.info({ body }, '[ALERT] log channel');
    delivered = true;
  }

  if (delivered) {
    repos.ownerAlert.insert(request.customerPhone, env.ALERT_CHANNEL, request.score, ledgerType, body);
  }
  return delivered;
}
