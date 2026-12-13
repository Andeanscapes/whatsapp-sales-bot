import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import type { MetaConversionEventName, Repositories } from '../db/repositories/types.js';
import { logSystemError } from './error-logger.js';
import { calculatePriceQuote, parseTransportNeed } from './pricing-calculator.js';
import { findActiveExperience, resolveCurrentPlanId } from './product-registry.js';
import { getSkills } from './skill-loader.js';

/**
 * Conversions API for Business Messaging. Tells Meta which ad clicks became a
 * commercially qualified lead or a booking, so campaigns can find more people like
 * them. Not a messaging path: it never writes to a customer, never blocks the alert
 * or the booking that triggers it, and never throws.
 *
 * Only campaign leads are reported: the event carries the stored `ctwa_clid`, and a
 * lead without one is recorded as skipped. No phone, name or hash leaves the server.
 */

const META_CAPI_TIMEOUT_MS = 5_000;

/** Alert types that mean a sales handoff. Ops alerts and unexpected questions are excluded. */
const COMMERCIAL_ALERT_TYPES: ReadonlySet<string> = new Set(['hot_lead', 'reservation_handoff']);

const eventsResponseSchema = z.object({ events_received: z.number().int() });

export function isCommercialQualifiedLead(alertType: string | undefined, score: number): boolean {
  return alertType != null && COMMERCIAL_ALERT_TYPES.has(alertType) && score >= env.BRIDGE_SCORE_THRESHOLD;
}

/** The ad click id stored from the first campaign message, or null for organic leads. */
export function campaignClickId(adReferralJson: string | null | undefined): string | null {
  if (!adReferralJson) return null;
  try {
    const value: unknown = JSON.parse(adReferralJson);
    if (!value || typeof value !== 'object') return null;
    const clickId = (value as Record<string, unknown>).ctwa_clid;
    return typeof clickId === 'string' && clickId.trim() !== '' ? clickId : null;
  } catch {
    return null;
  }
}

export interface MetaConversionEvent {
  eventName: MetaConversionEventName;
  eventId: string;
  eventTime: number;
  clickId: string;
  valueCop: number | null;
}

export function buildMetaConversionPayload(event: MetaConversionEvent): Record<string, unknown> {
  return {
    data: [{
      event_name: event.eventName,
      event_time: event.eventTime,
      event_id: event.eventId,
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: {
        whatsapp_business_account_id: env.WHATSAPP_BUSINESS_ACCOUNT_ID,
        ctwa_clid: event.clickId,
      },
      ...(event.valueCop != null ? { custom_data: { currency: 'COP', value: event.valueCop } } : {}),
    }],
    ...(env.META_CAPI_TEST_EVENT_CODE.trim() !== '' ? { test_event_code: env.META_CAPI_TEST_EVENT_CODE.trim() } : {}),
  };
}

/** Total of the stored plan for the stored group, plus accepted add-ons. Null when it cannot be computed. */
export function bookedPlanValue(repos: Repositories, phone: string): number | null {
  const conversation = repos.conversation.getByPhone(phone);
  if (!conversation || conversation.collected_people == null) return null;
  const experience = findActiveExperience(getSkills(), repos.conversation.getSelectedExperienceId(phone));
  if (!experience) return null;
  const planId = resolveCurrentPlanId(experience, conversation.collected_plan);
  if (!planId) return null;
  const quote = calculatePriceQuote(experience, {
    planId,
    people: conversation.collected_people,
    transportNeed: parseTransportNeed(conversation.collected_transport_need),
    addonIds: repos.conversation.getAcceptedAddonIds(phone),
  });
  return quote?.totalWithAddons ?? quote?.total ?? null;
}

async function reportEvent(repos: Repositories, phone: string, eventName: MetaConversionEventName, valueCop: number | null): Promise<void> {
  const clickId = campaignClickId(repos.conversation.getByPhone(phone)?.ad_referral_json);
  if (!clickId) {
    repos.metaConversionEvents.recordSkipped(phone, eventName, 'no_click_id');
    return;
  }
  const eventId = repos.metaConversionEvents.claim(phone, eventName, valueCop);
  if (!eventId) return;

  const payload = buildMetaConversionPayload({
    eventName, eventId, eventTime: Math.floor(Date.now() / 1000), clickId, valueCop,
  });
  try {
    const response = await fetch(`https://graph.facebook.com/${env.WHATSAPP_GRAPH_API_VERSION}/${env.META_CAPI_DATASET_ID}/events`, {
      method: 'POST',
      signal: AbortSignal.timeout(META_CAPI_TIMEOUT_MS),
      headers: { 'Authorization': `Bearer ${env.META_CAPI_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parsed = eventsResponseSchema.safeParse(await response.json());
    if (!parsed.success || parsed.data.events_received < 1) throw new Error('events_received missing');
    repos.metaConversionEvents.markSent(eventId);
    logger.info({ phone, eventName, valueCop }, '[META_CAPI] event sent');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    repos.metaConversionEvents.markFailed(eventId, reason);
    logSystemError('meta_capi', 'warning', err, { phone, eventName });
  }
}

/** Never throws: a failure is logged and the triggering alert proceeds. */
export async function reportQualifiedLead(repos: Repositories, phone: string): Promise<void> {
  if (!env.META_CAPI_ENABLED) return;
  try {
    await reportEvent(repos, phone, 'QualifiedLead', null);
  } catch (err) {
    logSystemError('meta_capi', 'warning', err, { phone, eventName: 'QualifiedLead' });
  }
}

/** Never throws. A booking whose plan value cannot be computed is recorded as skipped. */
export async function reportPurchase(repos: Repositories, phone: string): Promise<void> {
  if (!env.META_CAPI_ENABLED) return;
  try {
    const valueCop = bookedPlanValue(repos, phone);
    if (valueCop == null) {
      repos.metaConversionEvents.recordSkipped(phone, 'Purchase', 'no_plan_value');
      return;
    }
    await reportEvent(repos, phone, 'Purchase', valueCop);
  } catch (err) {
    logSystemError('meta_capi', 'warning', err, { phone, eventName: 'Purchase' });
  }
}
