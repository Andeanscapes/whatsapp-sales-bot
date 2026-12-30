import { createHmac, timingSafeEqual } from 'crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Repositories } from '../db/repositories/index.js';
import type { ProcessMessageOutput } from '../services/types.js';
import { env } from '../config/env.js';
import { getSkills } from '../services/skill-loader.js';
import { buildHandedOffReply, isConsentAskSuperseded, isOptOutMessage, processMessage } from '../services/response-engine.js';
import { classifyConsentReply, classifyPendingConsentReply, consentCycleKey, isFollowupOffer } from '../services/followup-consent.js';
import { sendText, sendImageUrl, downloadMedia, WhatsAppSendError, MAX_IMAGE_CAPTION_CHARS, type TextSendResult } from '../services/whatsapp-client.js';
import { isBusinessScopedUserId } from '../services/business-scoped-user-id.js';
import { sendTelegramDocument } from '../services/telegram-document.js';
import { canSendImage, galleryMediaId, galleryMediaIdFromUrl, markLlmGalleryShown, planCardSentRecently, releaseImageReservation, remainingGalleryImageBudget, reserveImageSend, reserveRequestedGalleryImageSend, selectPlanImage } from '../services/media-service.js';
import { sendAlert } from '../services/alert-service.js';
import { sendTelegramMessage, sendTelegramPhoto, sendTelegramVoice } from '../services/telegram-bot.js';
import { getLineById, hasRoutingConfig, isBridgeTelegramChat, isReferralLine } from '../services/lead-routing.js';
import { findActiveExperience, getOwnerImage, getDynamicPlanImages, resolveExperience } from '../services/product-registry.js';
import { isBridgeActive } from '../services/bridge-service.js';
import { scoreBridgeInbound } from '../services/bridge-lead-scoring.js';
import { bridgeMessages } from '../services/bridge-messages.js';
import { isPlanBrochureRequest, isSoftCloseMessage } from '../services/reply-guard.js';
import { normalizePhone } from '../services/report-exclusions.js';
import { stripInvisibleUnicode } from '../services/invisible-text.js';
import { isCommercialQualifiedLead, reportQualifiedLead } from '../services/meta-conversions.js';
import { logger } from '../config/logger.js';
import { logSystemError } from '../services/error-logger.js';
import { recordAdReferral, type MetaAdReferral } from '../services/ad-referral.js';
import { reportTurnFailure, reportWebhookSkip } from '../services/whatsapp-operational-health.js';
import { REACTION_SKIP_REASON, recordWebhookMessages, recordWebhookPost, recordWebhookSkipped } from '../services/webhook-stats.js';
import { createTurnPacer } from '../services/human-delay.js';
import { recordOutboundMedia } from '../services/conversation-media.js';

const processingPhones = new Map<string, Promise<void>>();
const pendingByPhone = new Map<string, number>();

/**
 * Waits for in-flight webhook turns to finish during shutdown.
 *
 * The route answers 200 and marks the message processed BEFORE handling it, so
 * a turn killed mid-flight is lost for good: Meta will not retry a 200, and a
 * retry would be deduped away anyway. That is what produced the 22 orphan rows
 * in `processed_webhook_messages` (June–August 2026) — messages marked
 * processed that never got a stored row or a reply.
 *
 * Bounded by `timeoutMs`, which must stay below compose's `stop_grace_period`
 * so Docker never SIGKILLs us mid-drain. Returns the number of turns still
 * running when the timeout hit (0 means a clean drain).
 */
export async function drainWebhookQueue(timeoutMs: number): Promise<number> {
  const pending = [...processingPhones.values()];
  if (pending.length === 0) return 0;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const drained = Promise.allSettled(pending).then(() => true);
  const timedOut = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    const ok = await Promise.race([drained, timedOut]);
    return ok ? 0 : processingPhones.size;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type RequestWithRawBody = FastifyRequest & { rawBody?: Buffer };

/**
 * Reply-path sends must never fail on the id read: it only matters for an in-chat
 * consent ask, and a missing id there records no consent state.
 */
function messageIdOf(result: TextSendResult | undefined): string | null {
  return result?.whatsappMessageId ?? null;
}

function systemErrorRetry(repos: Repositories, phone: string): string {
  const lang = repos.conversation.getLanguage(phone) ?? 'es';
  return getSkills().fallbackReplies[lang].systemErrorRetry;
}

function verifySignature(rawBody: Buffer, signatureHeader: string, secret: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}

function safeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Referral strings are TRUNCATED, never rejected. A `.max()` here used to fail
 * the parse, and because the whole payload was parsed as one unit that silently
 * discarded every message in the POST — after the route had already answered
 * 200, so Meta never retried. `ad-referral.ts` slices again at storage.
 */
const REFERRAL_MAX = 500;
const referralText = (max: number) => z.string().transform(value => value.slice(0, max));

/**
 * `from` is omitted for WhatsApp username adopters who have no recent contact
 * with the business (Meta sends `from_user_id`, a BSUID, instead). Either one
 * identifies the sender; a message with neither is skipped as `missing_sender`.
 */
const messageSchema = z.object({
  timestamp: z.unknown().optional(),
  from: z.string().optional(),
  from_user_id: z.string().optional(),
  id: z.string(),
  type: z.string(),
  text: z.object({ body: z.string() }).optional(),
  image: z.object({ id: z.string(), mime_type: z.string().optional(), caption: z.string().optional() }).optional(),
  audio: z.object({ id: z.string(), mime_type: z.string().optional() }).optional(),
  video: z.object({ id: z.string(), mime_type: z.string().optional(), caption: z.string().optional() }).optional(),
  document: z.object({
    id: z.string(),
    mime_type: z.string().optional(),
    caption: z.string().optional(),
    filename: z.string().optional(),
  }).optional(),
  sticker: z.object({ id: z.string(), mime_type: z.string().optional() }).optional(),
  location: z.object({
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    name: z.string().optional(),
    address: z.string().optional(),
  }).optional(),
  contacts: z.array(z.object({
    name: z.object({ formatted_name: z.string().optional() }).passthrough().optional(),
  }).passthrough()).optional(),
  // Template quick-reply tap.
  button: z.object({ text: z.string().optional(), payload: z.string().optional() }).optional(),
  // Interactive reply tap (button or list).
  interactive: z.object({
    type: z.string().optional(),
    button_reply: z.object({ id: z.string().optional(), title: z.string().optional() }).optional(),
    list_reply: z.object({ id: z.string().optional(), title: z.string().optional() }).optional(),
  }).passthrough().optional(),
  referral: z.object({
    ctwa_clid: referralText(REFERRAL_MAX).optional(),
    source_id: referralText(REFERRAL_MAX).optional(),
    source_type: referralText(100).optional(),
    headline: referralText(REFERRAL_MAX).optional(),
  }).strip().optional(),
});

/**
 * Meta batches up to 1000 updates per POST and ships entries that carry no
 * `changes` (account events) or changes with no `value`. Each level is therefore
 * parsed on its own: one malformed or unknown sibling must never discard the
 * real customer messages travelling in the same POST.
 */
const envelopeSchema = z.object({
  object: z.string().optional(),
  entry: z.array(z.unknown()),
}).passthrough();

const entrySchema = z.object({
  // Documented as a string; accepted as a number too so a shape change cannot
  // cost us a message.
  id: z.union([z.string(), z.number()]).optional(),
  changes: z.array(z.unknown()).optional(),
}).passthrough();

const changeSchema = z.object({
  value: z.object({
    messaging_product: z.string().optional(),
    messages: z.array(z.unknown()).optional(),
    contacts: z.array(z.unknown()).optional(),
  }).passthrough().optional(),
  field: z.string().optional(),
}).passthrough();

/** `contacts[]` pairs the sender's BSUID (`user_id`) with the phone (`wa_id`) when Meta can share it. */
const contactSchema = z.object({
  wa_id: z.string().optional(),
  user_id: z.string().optional(),
}).passthrough();

function phonesByUserId(contacts: unknown[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of contacts ?? []) {
    const contact = contactSchema.safeParse(raw);
    if (contact.success && contact.data.user_id && contact.data.wa_id) {
      map.set(contact.data.user_id, contact.data.wa_id);
    }
  }
  return map;
}

export interface ExtractedMedia {
  id: string;
  mimeType: string | null;
}

/**
 * `text` is the only type the bot replies to. Everything else is persisted for
 * the operator transcript and relayed to the assigned agent where it matters.
 * A template quick-reply (`button`) and an interactive reply are normalised to
 * `text`: the customer tapped a word, which is the same as typing it.
 */
export type ExtractedMessageType =
  | 'text'
  | 'image'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contacts'
  | 'unsupported';

export interface ExtractedMessage {
  from: string;
  id: string;
  type: ExtractedMessageType;
  text: string;
  media: ExtractedMedia | null;
  timestamp: string;
  referral?: MetaAdReferral;
  /** Documents only: the customer's original file name, for the operator relay. */
  filename?: string;
  /** Sender's business-scoped user ID when Meta sent one. `from` is the phone when known, else this. */
  bsuid?: string;
}

/** Why one item of a webhook payload produced no `ExtractedMessage`. */
export interface WebhookSkip {
  level: 'envelope' | 'entry' | 'change' | 'message';
  reason: string;
  /** Message type when known. Never carries message bodies or phone numbers. */
  messageType?: string;
  /** Failing zod paths and the item's field names. Never values. */
  fields?: string;
}

/**
 * A skipped message item kept verbatim (with its `contacts[]`) for the
 * quarantine table. Deliberately separate from `WebhookSkip`: skips are logged
 * and paged, this carries PII and only ever goes to `webhook_quarantine`.
 */
export interface QuarantinedItem {
  reason: string;
  fields: string | null;
  sender: string | null;
  rawJson: string;
}

function quarantineOf(reason: string, fields: string | undefined, rawMessage: unknown, contacts: unknown[] | undefined): QuarantinedItem {
  const item = rawMessage !== null && typeof rawMessage === 'object' ? rawMessage as Record<string, unknown> : {};
  const sender = typeof item.from === 'string' ? item.from : typeof item.from_user_id === 'string' ? item.from_user_id : null;
  let rawJson: string;
  try {
    rawJson = JSON.stringify({ message: rawMessage, contacts: contacts ?? [] });
  } catch {
    rawJson = '{}';
  }
  return { reason, fields: fields ?? null, sender, rawJson };
}

/** Rebuilds a one-message webhook payload from a quarantined item, for replay. */
export function payloadFromQuarantine(rawJson: string): unknown {
  const parsed = JSON.parse(rawJson) as { message?: unknown; contacts?: unknown };
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { messages: [parsed.message], contacts: parsed.contacts } }] }],
  };
}

export interface WebhookExtraction {
  messages: ExtractedMessage[];
  skipped: WebhookSkip[];
  quarantined: QuarantinedItem[];
}

/**
 * Label only. `body` is read by `getRecentMessages`, which builds the LLM
 * history sent to DeepSeek, so raw coordinates would ship a precise home or
 * workplace position to a third-party API for no conversational gain — the
 * model cannot act on a lat/lng. A pin with no label is still visible to the
 * operator as `message_type = 'location'`.
 */
function locationText(location: NonNullable<z.infer<typeof messageSchema>['location']>): string {
  return [location.name, location.address].filter(Boolean).join(' — ');
}

function toExtracted(m: z.infer<typeof messageSchema> & { from: string }): ExtractedMessage | null {
  const referral = m.referral ? { referral: m.referral } : {};
  if (m.type === 'text') {
    return { from: m.from, id: m.id, type: 'text', text: m.text?.body ?? '', media: null, timestamp: '', ...referral };
  }
  // A tapped template button is the customer saying that word. Treating it as
  // text lets the normal sales path — and the consent classifier — read it.
  if (m.type === 'button' && m.button?.text) {
    return { from: m.from, id: m.id, type: 'text', text: m.button.text, media: null, timestamp: '', ...referral };
  }
  if (m.type === 'interactive') {
    const title = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
    // Other interactive subtypes (e.g. Flows `nfm_reply`) carry no plain title
    // and must not be guessed at: they fall through and are reported as skipped.
    if (title) {
      return { from: m.from, id: m.id, type: 'text', text: title, media: null, timestamp: '', ...referral };
    }
  }
  if (m.type === 'image' && m.image) {
    return {
      from: m.from,
      id: m.id,
      type: 'image',
      text: m.image.caption ?? '',
      media: { id: m.image.id, mimeType: m.image.mime_type ?? null },
      timestamp: '',
      ...referral,
    };
  }
  if (m.type === 'audio' && m.audio) {
    return {
      from: m.from,
      id: m.id,
      type: 'audio',
      text: '',
      media: { id: m.audio.id, mimeType: m.audio.mime_type ?? null },
      timestamp: '',
      ...referral,
    };
  }
  if (m.type === 'video' && m.video) {
    return {
      from: m.from,
      id: m.id,
      type: 'video',
      text: m.video.caption ?? '',
      media: { id: m.video.id, mimeType: m.video.mime_type ?? null },
      timestamp: '',
      ...referral,
    };
  }
  if (m.type === 'document' && m.document) {
    return {
      from: m.from,
      id: m.id,
      type: 'document',
      // Caption only, never the filename. `text` is persisted as `body`, which
      // `getRecentMessages` feeds to the LLM history, and a receipt filename
      // routinely carries a reference or phone-shaped digit run
      // ("comprobante-3009900001.pdf"). Echoed back by the model that trips
      // COL_MOBILE in `containsPaymentDetailLeak`, a HARD safety fail that
      // suppresses the reply entirely — the customer would get silence on the
      // turn right after sending their payment proof. The filename still
      // reaches the operator through `filename` below.
      text: m.document.caption ?? '',
      media: { id: m.document.id, mimeType: m.document.mime_type ?? null },
      timestamp: '',
      ...(m.document.filename ? { filename: m.document.filename } : {}),
      ...referral,
    };
  }
  if (m.type === 'sticker' && m.sticker) {
    return {
      from: m.from,
      id: m.id,
      type: 'sticker',
      text: '',
      media: { id: m.sticker.id, mimeType: m.sticker.mime_type ?? null },
      timestamp: '',
      ...referral,
    };
  }
  if (m.type === 'location' && m.location) {
    return { from: m.from, id: m.id, type: 'location', text: locationText(m.location), media: null, timestamp: '', ...referral };
  }
  if (m.type === 'contacts') {
    // Body stays empty on purpose. A contact card carries a THIRD PARTY's name,
    // and `body` is read by getRecentMessages, which builds the LLM history sent
    // to DeepSeek. The operator still sees message_type = 'contacts'; that is
    // enough to know a card was shared, without shipping someone else's PII.
    return { from: m.from, id: m.id, type: 'contacts', text: '', media: null, timestamp: '', ...referral };
  }
  // Meta's own catch-all for a type this API version cannot render. Stored so
  // the operator can see that the customer sent *something*.
  if (m.type === 'unsupported') {
    return { from: m.from, id: m.id, type: 'unsupported', text: '', media: null, timestamp: '', ...referral };
  }
  return null;
}

/**
 * Field names and zod error codes only, never values or phone numbers. Shows
 * which required field (e.g. `from`) a message lacked, so a skip is diagnosable.
 */
function describeMessageFailure(raw: unknown, error: z.ZodError): string {
  const keys = raw !== null && typeof raw === 'object' ? Object.keys(raw).sort().join(',') : 'non-object';
  const issues = error.issues
    .slice(0, 5)
    .map(issue => `${issue.path.join('.') || '(root)'}:${issue.code}`)
    .join(',');
  return `issues=${issues}; keys=${keys}`.slice(0, 300);
}

/**
 * Parses a webhook payload item by item. Anything that cannot be turned into an
 * `ExtractedMessage` is reported in `skipped` rather than dropped in silence —
 * a dropped customer message must always leave a trace.
 */
export function extractWebhookItems(body: unknown): WebhookExtraction {
  const messages: ExtractedMessage[] = [];
  const skipped: WebhookSkip[] = [];
  const quarantined: QuarantinedItem[] = [];

  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) {
    return { messages, skipped: [{ level: 'envelope', reason: 'unparsable_payload' }], quarantined };
  }

  for (const rawEntry of envelope.data.entry) {
    const entry = entrySchema.safeParse(rawEntry);
    if (!entry.success) {
      skipped.push({ level: 'entry', reason: 'unparsable_entry' });
      continue;
    }
    // Account-level events arrive without `changes`; normal traffic, not a skip.
    for (const rawChange of entry.data.changes ?? []) {
      const change = changeSchema.safeParse(rawChange);
      if (!change.success) {
        skipped.push({ level: 'change', reason: 'unparsable_change' });
        continue;
      }
      const contacts = change.data.value?.contacts;
      const contactPhones = phonesByUserId(contacts);
      // Status callbacks (sent/delivered/read) carry no `messages`. Expected.
      for (const rawMessage of change.data.value?.messages ?? []) {
        const parsed = messageSchema.safeParse(rawMessage);
        if (!parsed.success) {
          const type = (rawMessage as { type?: unknown } | null)?.type;
          const fields = describeMessageFailure(rawMessage, parsed.error);
          skipped.push({
            level: 'message',
            reason: 'unparsable_message',
            ...(typeof type === 'string' ? { messageType: type } : {}),
            fields,
          });
          quarantined.push(quarantineOf('unparsable_message', fields, rawMessage, contacts));
          continue;
        }
        // The phone wins when known (in the message or its `contacts[]` entry);
        // the route then maps the pair to one stable conversation key.
        const bsuid = parsed.data.from_user_id;
        const phone = parsed.data.from ?? (bsuid ? contactPhones.get(bsuid) : undefined);
        const sender = phone ?? bsuid;
        if (!sender) {
          skipped.push({ level: 'message', reason: 'missing_sender', messageType: parsed.data.type });
          quarantined.push(quarantineOf('missing_sender', undefined, rawMessage, contacts));
          continue;
        }
        const message = { ...parsed.data, from: sender };
        // A reaction is deliberately NOT stored. An inbound row would make a 👍
        // on a follow-up template the newest message in the thread, which breaks
        // the recurring path's "the last message must be ours" dormancy check
        // and would silently stop follow-ups for that customer.
        if (parsed.data.type === 'reaction') {
          skipped.push({ level: 'message', reason: REACTION_SKIP_REASON, messageType: 'reaction' });
          continue;
        }
        const raw = toExtracted(message);
        // Inbound text reaches storage, the operator relay and the LLM without hidden characters.
        const sent = parsed.data.timestamp;
        const seconds = typeof sent === 'string' || typeof sent === 'number' ? String(sent) : '';
        const timestamp = /^\d{10}$/.test(seconds)
          ? new Date(Math.min(Number(seconds) * 1000, Date.now())).toISOString() : '';
        const extracted = raw ? { ...raw, timestamp, text: stripInvisibleUnicode(raw.text) } : null;
        if (extracted) messages.push(bsuid ? { ...extracted, bsuid } : extracted);
        else {
          skipped.push({ level: 'message', reason: 'unsupported_type', messageType: parsed.data.type });
          quarantined.push(quarantineOf('unsupported_type', undefined, rawMessage, contacts));
        }
      }
    }
  }

  return { messages, skipped, quarantined };
}

export function extractMessages(body: unknown): ExtractedMessage[] | null {
  const { messages } = extractWebhookItems(body);
  return messages.length > 0 ? messages : null;
}

export function isWebhookSenderAllowed(from: string): boolean {
  if (!env.WEBHOOK_OWNER_ONLY_ENABLED) return true;
  // A BSUID is not a phone number, so it can never be the owner's line.
  if (isBusinessScopedUserId(from)) return false;
  return normalizePhone(from) === normalizePhone(env.OWNER_PERSONAL_WHATSAPP_NUMBER);
}

async function recordBridgeRelayFailure(repos: Repositories, phone: string, agentChatId: string, messageType: string): Promise<void> {
  const body = bridgeMessages.relayFailed(phone, messageType);
  repos.ownerAlert.insert(phone, 'telegram', 0, 'bridge_relay_failed', body);
  if (!env.TELEGRAM_CHAT_ID || env.TELEGRAM_CHAT_ID === agentChatId) return;
  try {
    await sendTelegramMessage(env.TELEGRAM_CHAT_ID, bridgeMessages.fallbackAlert(body));
  } catch {
    logger.warn({ chatId: env.TELEGRAM_CHAT_ID }, '[BRIDGE] fallback owner notification also failed');
  }
}

/**
 * When a human agent is actively bridging this customer (same API line), the
 * bot must stay silent: store the inbound and forward it to the assigned agent.
 * Opted-out customers are ignored. Only a live `bridge_active` session bypasses
 * the bot; `isBridgeActive` reaps stale/abandoned sessions and reverts the mode
 * to `bot`, so the bot resumes and the conversation is never silently dropped.
 * `referred` customers (handed to another line) keep getting bot replies here.
 */
/**
 * Relays a customer document (usually a payment receipt) to an operator chat.
 * Persistence already happened at the call site: a download or Telegram failure
 * must never cost us the transcript row, so it degrades to a text notice.
 */
async function relayCustomerDocument(
  repos: Repositories,
  msg: ExtractedMessage,
  chatId: string,
  caption: string,
  failureNotice: string,
): Promise<void> {
  if (!msg.media) return;
  try {
    const media = await downloadMedia(msg.media.id);
    await sendTelegramDocument(chatId, media.buffer, msg.filename ?? 'documento', media.mimeType, caption);
    return;
  } catch (err) {
    logSystemError('telegram_send', 'warning', err, { phone: msg.from, chatId, flow: 'customer_document' });
  }
  try {
    await sendTelegramMessage(chatId, failureNotice);
  } catch {
    await recordBridgeRelayFailure(repos, msg.from, chatId, msg.type);
  }
}

export async function forwardBridgeMessage(repos: Repositories, msg: ExtractedMessage): Promise<boolean> {
  if (repos.isPaused()) return false;
  if (repos.optOut.isOptedOut(msg.from)) return false;
  if (!isBridgeActive(repos, msg.from)) return false;

  const session = repos.bridgeSession.getByCustomer(msg.from);
  if (!session) return false;
  if (!isBridgeTelegramChat(session.agentChatId)) {
    repos.bridgeSession.close(session.agentChatId);
    repos.conversation.setMode(msg.from, session.returnMode);
    return false;
  }

  repos.message.addMessage({
    whatsapp_message_id: msg.id,
    customer_phone: msg.from,
    direction: 'inbound',
    message_type: msg.type,
    body: msg.text,
    meta_sent_at: msg.timestamp,
    created_at: new Date().toISOString(),
    raw_json: null,
  });
  void scoreBridgeInbound(repos, msg.from, msg.text).catch(err => {
    logger.warn({ err, phone: msg.from }, '[BRIDGE] silent lead scoring failed');
  });

  if (msg.type === 'image' && msg.media) {
    // Image relay failure is transient (download/upload), not an abandoned
    // session. Keep the bridge open and tell the agent; the bot cannot reply to
    // an image, so reverting to the bot would silently drop it. Returns true to
    // short-circuit (message already stored + agent informed).
    try {
      const media = await downloadMedia(msg.media.id);
      await sendTelegramPhoto(session.agentChatId, media.buffer, media.mimeType, bridgeMessages.newCustomerImage(msg.from, msg.text));
    } catch (err) {
      logger.warn({ err, phone: msg.from, chatId: session.agentChatId }, '[BRIDGE] customer image relay failed; notifying agent');
      try {
        await sendTelegramMessage(session.agentChatId, bridgeMessages.customerImageFailed(msg.from));
      } catch {
        await recordBridgeRelayFailure(repos, msg.from, session.agentChatId, msg.type);
      }
    }
    return true;
  }

  if (msg.type === 'audio' && msg.media) {
    try {
      const media = await downloadMedia(msg.media.id);
      await sendTelegramVoice(session.agentChatId, media.buffer, media.mimeType);
      await sendTelegramMessage(session.agentChatId, bridgeMessages.newCustomerAudio(msg.from));
    } catch (err) {
      logger.warn({ err, phone: msg.from, chatId: session.agentChatId }, '[BRIDGE] customer audio relay failed; notifying agent');
      try {
        await sendTelegramMessage(session.agentChatId, bridgeMessages.customerAudioFailed(msg.from));
      } catch {
        await recordBridgeRelayFailure(repos, msg.from, session.agentChatId, msg.type);
      }
    }
    return true;
  }

  if (msg.type === 'video') {
    try {
      await sendTelegramMessage(session.agentChatId, bridgeMessages.newCustomerVideo(msg.from));
    } catch (err) {
      logger.warn({ err, phone: msg.from, chatId: session.agentChatId }, '[BRIDGE] customer video notify failed; keeping bridge active');
      await recordBridgeRelayFailure(repos, msg.from, session.agentChatId, msg.type);
    }
    return true;
  }

  if (msg.type === 'document' && msg.media) {
    await relayCustomerDocument(repos, msg, session.agentChatId, bridgeMessages.newCustomerDocument(msg.from, msg.text), bridgeMessages.customerDocumentFailed(msg.from));
    return true;
  }

  // Sticker, contacts and unsupported carry no caption; the text relay below
  // would reach the agent as an empty bubble. Location keeps its own label.
  if (msg.type !== 'text' && msg.text.trim().length === 0) {
    try {
      await sendTelegramMessage(session.agentChatId, bridgeMessages.newCustomerOtherMedia(msg.from, msg.type));
    } catch (err) {
      logger.warn({ err, phone: msg.from, chatId: session.agentChatId }, '[BRIDGE] customer media notify failed; keeping bridge active');
      await recordBridgeRelayFailure(repos, msg.from, session.agentChatId, msg.type);
    }
    return true;
  }

  try {
    await sendTelegramMessage(session.agentChatId, bridgeMessages.newCustomerMessage(msg.from, msg.text));
    return true;
  } catch (err) {
    logger.warn({ err, phone: msg.from, chatId: session.agentChatId }, '[BRIDGE] failed to notify active agent; resuming bot path');
    await recordBridgeRelayFailure(repos, msg.from, session.agentChatId, msg.type);
    repos.bridgeSession.close(session.agentChatId);
    repos.conversation.setMode(msg.from, session.returnMode);
    return false;
  }
}

export async function forwardPostHandoffMessage(repos: Repositories, msg: ExtractedMessage): Promise<string | null> {
  if (!hasRoutingConfig()) return null;
  if (repos.isPaused()) return null;
  if (repos.optOut.isOptedOut(msg.from)) return null;
  if (!repos.conversation.getHandedOffAt(msg.from)) return null;

  if (isSoftCloseMessage(msg.text)) {
    repos.message.addMessage({
      whatsapp_message_id: msg.id,
      customer_phone: msg.from,
      direction: 'inbound',
      message_type: 'text',
      body: msg.text,
      meta_sent_at: msg.timestamp,
      created_at: new Date().toISOString(),
      raw_json: null,
    });
    repos.conversation.setSoftClosed(msg.from);
    repos.conversation.clearHandoff(msg.from);
    const skills = getSkills();
    const lang = repos.conversation.getLanguage(msg.from) ?? 'es';
    const igUrl = skills.andeanScapes.business.socialLinks?.instagram ?? '';
    return skills.fallbackReplies[lang].softCloseReply.replace('{{instagramUrl}}', igUrl);
  }

  const assignment = repos.conversation.getAssignment(msg.from);
  if (!assignment) return null;

  const line = getLineById(assignment.assignedLineId);
  const isReferral = isReferralLine(line);

  repos.message.addMessage({
    whatsapp_message_id: msg.id,
    customer_phone: msg.from,
    direction: 'inbound',
    message_type: 'text',
    body: msg.text,
    meta_sent_at: msg.timestamp,
    created_at: new Date().toISOString(),
    raw_json: null,
  });

  try {
    await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.postHandoffCustomerMessage({
      phone: msg.from,
      text: msg.text,
      bridge: line?.type === 'bridge',
      displayNumber: isReferral ? line.displayNumber : undefined,
    }));
  } catch (err) {
    logger.warn({ err, phone: msg.from, chatId: assignment.assignedAgentChat }, '[HANDOFF] failed to notify assigned agent');
  }

  return buildHandedOffReply(repos, msg.from, msg.text);
}

const BOT_MEDIA_NOTICE_TYPE = 'customer_media_notice';
const BOT_MEDIA_NOTICE_WINDOW_MS = 60 * 60 * 1000;
/** Stickers are reactions, not something to answer; documents and receipts have their own relay. */
const BOT_MEDIA_NOTICE_TYPES: ReadonlySet<ExtractedMessageType> = new Set(['audio', 'image', 'video', 'location', 'contacts', 'unsupported']);

/**
 * A voice note (or photo, video, location) from a lead the bot is handling gets no bot
 * reply, and the unanswered-inbound watchdog reads text only. Notify the assigned line,
 * else the owner, at most once an hour per customer. Notice only: nothing is written to
 * the customer, and a Telegram failure never costs the stored message.
 */
export async function notifyBotModeMedia(repos: Repositories, msg: ExtractedMessage): Promise<boolean> {
  if (!BOT_MEDIA_NOTICE_TYPES.has(msg.type)) return false;
  if (repos.isPaused() || repos.optOut.isOptedOut(msg.from)) return false;
  const chatId = repos.conversation.getAssignment(msg.from)?.assignedAgentChat ?? env.TELEGRAM_CHAT_ID;
  if (!chatId || !env.TELEGRAM_BOT_TOKEN) return false;
  const since = new Date(Date.now() - BOT_MEDIA_NOTICE_WINDOW_MS).toISOString();
  if (repos.ownerAlert.wasAlertedSince(msg.from, BOT_MEDIA_NOTICE_TYPE, since)) return false;
  const notice = msg.type === 'audio'
    ? bridgeMessages.dormantBridgeAudioNotice(msg.from)
    : msg.type === 'image'
      ? bridgeMessages.dormantBridgeImageNotice(msg.from)
      : msg.type === 'video'
        ? bridgeMessages.dormantBridgeVideoNotice(msg.from)
        : bridgeMessages.dormantBridgeOtherMediaNotice(msg.from, msg.type);
  try {
    if ((msg.type === 'audio' || msg.type === 'image') && msg.media) {
      try {
        const media = await downloadMedia(msg.media.id);
        if (msg.type === 'audio') await sendTelegramVoice(chatId, media.buffer, media.mimeType);
        else await sendTelegramPhoto(chatId, media.buffer, media.mimeType, msg.text || undefined);
      } catch (err) {
        logger.warn({ err, phone: msg.from, type: msg.type }, '[WEBHOOK] bot-mode media download/relay failed; sending text notice');
      }
    }
    await sendTelegramMessage(chatId, notice);
    repos.ownerAlert.insert(msg.from, 'telegram', repos.conversation.getLeadScore(msg.from), BOT_MEDIA_NOTICE_TYPE, notice);
    return true;
  } catch (err) {
    logger.warn({ err, phone: msg.from, type: msg.type }, '[WEBHOOK] bot-mode media notice failed');
    return false;
  }
}

export async function forwardPostHandoffMedia(repos: Repositories, msg: ExtractedMessage): Promise<boolean> {
  if (msg.type === 'text') return false;
  if (!hasRoutingConfig()) return false;
  if (repos.isPaused()) return false;
  if (repos.optOut.isOptedOut(msg.from)) return false;
  if (!repos.conversation.getHandedOffAt(msg.from)) return false;

  const assignment = repos.conversation.getAssignment(msg.from);
  if (!assignment) return false;

  repos.message.addMessage({
    whatsapp_message_id: msg.id,
    customer_phone: msg.from,
    direction: 'inbound',
    message_type: msg.type,
    body: msg.text || '',
    meta_sent_at: msg.timestamp,
    created_at: new Date().toISOString(),
    raw_json: null,
  });

  try {
    if (msg.type === 'image' && msg.media) {
      try {
        const media = await downloadMedia(msg.media.id);
        await sendTelegramPhoto(assignment.assignedAgentChat, media.buffer, media.mimeType, bridgeMessages.dormantBridgeImageNotice(msg.from));
      } catch (err) {
        logger.warn({ err, phone: msg.from, chatId: assignment.assignedAgentChat }, '[HANDOFF] image download failed; sending text notice');
        await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.dormantBridgeImageNotice(msg.from));
      }
    } else if (msg.type === 'audio' && msg.media) {
      try {
        const media = await downloadMedia(msg.media.id);
        await sendTelegramVoice(assignment.assignedAgentChat, media.buffer, media.mimeType);
        await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.dormantBridgeAudioNotice(msg.from));
      } catch (err) {
        logger.warn({ err, phone: msg.from, chatId: assignment.assignedAgentChat }, '[HANDOFF] audio download failed; sending text notice');
        await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.dormantBridgeAudioNotice(msg.from));
      }
    } else if (msg.type === 'video') {
      await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.dormantBridgeVideoNotice(msg.from));
    } else if (msg.type === 'document' && msg.media) {
      await relayCustomerDocument(
        repos,
        msg,
        assignment.assignedAgentChat,
        bridgeMessages.newCustomerDocument(msg.from, msg.text),
        bridgeMessages.dormantBridgeDocumentNotice(msg.from),
      );
    } else {
      // Sticker, location, contacts, unsupported: the row is already stored
      // above, so returning false here would leave the agent uninformed about a
      // message the customer did send.
      await sendTelegramMessage(assignment.assignedAgentChat, bridgeMessages.dormantBridgeOtherMediaNotice(msg.from, msg.type));
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Notify the assigned bridge agent without silencing the bot.
 * Runs for:
 * - mode `bot` with a sticky bridge assignment (dormant assignment)
 * - mode `human_pending` (close escalated; bot still replies until /chat)
 * Does not run for live `bridge_active` (handled by forwardBridgeMessage).
 */
const RECEIPT_CAPTION = /\b(?:comprobante|soporte|pago|pagu|transfer|consign|abono|anticipo|receipt|payment|paid)/i;
// Payment-method details only: "anticipo" appears in almost every close, so any photo after it
// (an ID, a pet) would page the team.
const PAYMENT_DATA_SENT = /\b(?:nequi|llave|bancolombia|daviplata|bre-?b|mercado ?pago|link de pago|payment link)\b/i;

/**
 * A photo after we sent payment data, or captioned as a payment, is probably a receipt.
 * In bot mode it reached nobody: live 2026-12-11 a receipt for 9 de enero was only seen
 * because an operator happened to be in the bridge.
 */
export function looksLikePaymentReceipt(repos: Repositories, msg: ExtractedMessage): boolean {
  if (RECEIPT_CAPTION.test(msg.text ?? '')) return true;
  return repos.message.getRecentMessages(msg.from, 12)
    .some(entry => entry.role === 'assistant' && PAYMENT_DATA_SENT.test(entry.content));
}

async function alertPaymentReceipt(repos: Repositories, msg: ExtractedMessage): Promise<void> {
  const conversation = repos.conversation.getByPhone(msg.from);
  try {
    await sendAlert({
      customerPhone: msg.from,
      score: repos.conversation.getLeadScore(msg.from),
      intent: 'payment_receipt',
      message: msg.text || '(imagen)',
      name: String(conversation?.collected_name ?? 'unknown'),
      date: String(conversation?.collected_date ?? 'unknown'),
      people: String(conversation?.collected_people ?? 'unknown'),
      transport: String(conversation?.collected_transport_need ?? 'unknown'),
      reason: `Posible comprobante de pago. Revisa la imagen con /chat ${msg.from} y, si pagó, confirma con /booking ${msg.from} AAAA-MM-DD.`,
    }, repos);
  } catch (err) {
    logSystemError('alert_send', 'error', err, { phone: msg.from, alertType: 'payment_receipt' });
  }
}

/**
 * Chat that should hear about this lead while the bot (or nobody) answers it: the
 * assigned bridge line, else the chat that bridged it within `BRIDGE_NOTICE_WINDOW_HOURS`
 * of closing. Before this, an owner who closed `/chat` never heard from the lead again.
 */
function leadNoticeChat(repos: Repositories, phone: string): string | null {
  // The teammate who was mid-conversation hears it first, whatever line owns the lead.
  if (repos.conversation.isOperatorHeld(phone)) {
    const heldBy = repos.conversation.getByPhone(phone)?.last_bridge_chat;
    if (heldBy && isBridgeTelegramChat(heldBy)) return heldBy;
  }
  const assignment = repos.conversation.getAssignment(phone);
  if (assignment && getLineById(assignment.assignedLineId)?.type === 'bridge') return assignment.assignedAgentChat;
  const conversation = repos.conversation.getByPhone(phone);
  const lastChat = conversation?.last_bridge_chat;
  const closedAt = conversation?.last_bridge_closed_at ? Date.parse(conversation.last_bridge_closed_at) : Number.NaN;
  if (!lastChat || Number.isNaN(closedAt) || env.BRIDGE_NOTICE_WINDOW_HOURS <= 0) return null;
  if (Date.now() - closedAt >= env.BRIDGE_NOTICE_WINDOW_HOURS * 3_600_000) return null;
  return isBridgeTelegramChat(lastChat) ? lastChat : null;
}

export async function notifyAssignedLineIfDormant(repos: Repositories, msg: ExtractedMessage): Promise<boolean> {
  if (repos.isPaused()) return false;
  if (repos.optOut.isOptedOut(msg.from)) return false;
  const mode = repos.conversation.getMode(msg.from);
  if (mode !== 'bot' && mode !== 'human_pending' && mode !== 'human_only') return false;
  if (repos.conversation.getHandedOffAt(msg.from)) return false;

  // A silenced (human_only) lead has no bot reply at all: someone must always hear it.
  const chatId = leadNoticeChat(repos, msg.from)
    ?? (mode === 'human_only' && env.TELEGRAM_CHAT_ID ? env.TELEGRAM_CHAT_ID : null);
  if (!chatId) return false;

  // Text continues into processMessage, which owns inbound persistence.
  // Non-text never reaches the bot path, so store here once.
  if (msg.type !== 'text') {
    repos.message.addMessage({
      whatsapp_message_id: msg.id,
      customer_phone: msg.from,
      direction: 'inbound',
      message_type: msg.type,
      body: msg.text || '',
      meta_sent_at: msg.timestamp,
      created_at: new Date().toISOString(),
      raw_json: null,
    });
  }

  try {
    if (msg.type === 'image' && msg.media) {
      try {
        const media = await downloadMedia(msg.media.id);
        await sendTelegramPhoto(chatId, media.buffer, media.mimeType, bridgeMessages.dormantBridgeImageNotice(msg.from));
      } catch (err) {
        logger.warn({ err, phone: msg.from, chatId: chatId }, '[BRIDGE] dormant image download failed; sending text notice');
        await sendTelegramMessage(chatId, bridgeMessages.dormantBridgeImageNotice(msg.from));
      }
    } else if (msg.type === 'audio' && msg.media) {
      try {
        const media = await downloadMedia(msg.media.id);
        await sendTelegramVoice(chatId, media.buffer, media.mimeType);
        await sendTelegramMessage(chatId, bridgeMessages.dormantBridgeAudioNotice(msg.from));
      } catch (err) {
        logger.warn({ err, phone: msg.from, chatId: chatId }, '[BRIDGE] dormant audio download failed; sending text notice');
        await sendTelegramMessage(chatId, bridgeMessages.dormantBridgeAudioNotice(msg.from));
      }
    } else if (msg.type === 'video') {
      await sendTelegramMessage(chatId, bridgeMessages.dormantBridgeVideoNotice(msg.from));
    } else if (msg.type === 'document' && msg.media) {
      await relayCustomerDocument(
        repos,
        msg,
        chatId,
        bridgeMessages.newCustomerDocument(msg.from, msg.text),
        bridgeMessages.dormantBridgeDocumentNotice(msg.from),
      );
    } else if (msg.type !== 'text' && msg.text.trim().length === 0) {
      await sendTelegramMessage(chatId, bridgeMessages.dormantBridgeOtherMediaNotice(msg.from, msg.type));
    } else {
      const notice = mode === 'bot' && repos.conversation.isOperatorHeld(msg.from)
        ? bridgeMessages.operatorHoldNotice
        : bridgeMessages.dormantBridgeNotice;
      await sendTelegramMessage(chatId, notice(msg.from, msg.text));
    }
  } catch {
    // best-effort; never short-circuit the bot
  }
  return false;
}

interface ReplyCarryingImage {
  url: string;
  mediaId: string;
  flow: 'price_image' | 'contextual_image' | 'owner_image';
  /** Feed caption, used only when the reply is too long to be the caption. */
  fallbackCaption: string;
  /**
   * Comparison turn only: the other quoted plans' cards, sent before this one with
   * their feed caption, so the reply still arrives last under its own card.
   */
  leadingCards?: { url: string; mediaId: string; caption: string }[];
}

async function sendClaimedCaption(
  repos: Repositories,
  msg: ExtractedMessage,
  image: { url: string; mediaId: string; flow: string },
  reservationId: number,
  caption: string,
  sequence = 0,
): Promise<{ messageId: string | null } | null> {
  if (caption.length > MAX_IMAGE_CAPTION_CHARS || isBridgeActive(repos, msg.from)) {
    releaseImageReservation(repos, reservationId);
    return null;
  }
  let messageId: string | null = null;
  try {
    messageId = messageIdOf(await sendImageUrl(msg.from, image.url, caption));
  } catch (err) {
    logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: image.flow });
    // Meta may already hold the caption. Keep its claim and never repeat it as text.
    if (!(err instanceof WhatsAppSendError && err.deliveryUncertain)) {
      releaseImageReservation(repos, reservationId);
      return null;
    }
  }
  recordOutboundMedia(repos, {
    phone: msg.from, url: image.url, mediaId: image.mediaId, caption, sequence,
    carriedReply: true, flow: image.flow, turnInboundMessageId: msg.id,
  });
  return { messageId };
}

/** A price turn, or a switch to another plan after a quote, shows the plan card. */
function showsPlanCard(result: ProcessMessageOutput): boolean {
  return Boolean(result.cardPlanIds?.length);
}

/**
 * The single image that carries the reply as its caption, or null for a plain
 * text reply. A price turn shows the plan card; any other turn may show a themed
 * contextual photo, else the greeting photo on a new conversation's first reply.
 * The engine never sets card and contextual together (contextual selection is
 * skipped on price and first turns), so this is a priority list, not a merge.
 *
 * Resolved once per turn: the price fallback path below reuses this result rather
 * than re-deriving the plan image, so the two paths cannot select different cards.
 */
function resolveReplyCarryingImage(
  repos: Repositories,
  phone: string,
  result: ProcessMessageOutput,
): ReplyCarryingImage | null {
  if (result.cardPlanIds?.length) {
    const skills = getSkills();
    // findActiveExperience (not resolveExperience) so an empty catalog degrades to a
    // plain text reply instead of throwing inside the delivery path.
    const experience = findActiveExperience(skills, repos.conversation.getSelectedExperienceId(phone));
    if (!experience) return null;
    // The engine's card decision (`selectCardPlans`) is the only source: the stored plan is
    // never a fallback, because its card under another plan's price is a wrong quote.
    const images = getDynamicPlanImages(skills);
    const cards = result.cardPlanIds
      .map(planId => selectPlanImage(images, planId, experience.id))
      .filter((card): card is NonNullable<typeof card> => card != null && !planCardSentRecently(repos, phone, card));
    const carrier = cards.at(-1);
    if (!carrier) return null;
    return {
      url: carrier.url,
      mediaId: carrier.id,
      flow: 'price_image',
      fallbackCaption: carrier.caption,
      leadingCards: cards.slice(0, -1).map(card => ({ url: card.url, mediaId: card.id, caption: card.caption })),
    };
  }
  if (result.contextualImage) {
    return {
      url: result.contextualImage.url,
      mediaId: galleryMediaId(result.contextualImage),
      flow: 'contextual_image',
      fallbackCaption: '',
    };
  }
  const ownerImage = result.shouldSendOwnerImage ? getOwnerImage(getSkills()) : null;
  return ownerImage
    ? { url: ownerImage.url, mediaId: 'owner_intro', flow: 'owner_image', fallbackCaption: '' }
    : null;
}

/**
 * One stable conversation key per person across identifier changes.
 *
 * A WhatsApp username adopter first arrives with only a BSUID; Meta may later
 * send the phone too (contact book, 30-day window). Without this, the second
 * message would open a fresh conversation keyed by the phone and lose context.
 * Rules: a thread that already exists under the BSUID keeps that key; otherwise
 * the phone (from this message or a recorded alias) wins; otherwise the BSUID.
 * A failure here must never cost the message, so it falls back to `from`.
 */
export function resolveCustomerKey(repos: Repositories, msg: ExtractedMessage): string {
  if (!msg.bsuid) return msg.from;
  try {
    const bsuidThread = repos.conversation.getByPhone(msg.bsuid) !== undefined;
    const phone = msg.from !== msg.bsuid ? msg.from : null;
    if (phone) {
      repos.identityAlias.record(msg.bsuid, phone);
      return bsuidThread ? msg.bsuid : phone;
    }
    if (bsuidThread) return msg.bsuid;
    return repos.identityAlias.getPhone(msg.bsuid) ?? msg.bsuid;
  } catch (err) {
    logSystemError('identity_resolve', 'warning', err, { phone: msg.from });
    return msg.from;
  }
}

/**
 * A yes to the bot's own offer to write later, when no ask is tracked. Only a clear yes to
 * the newest message counts; a refused, revoked or opted-out customer never gets here.
 */
function acceptsUntrackedFollowupOffer(
  repos: Repositories,
  phone: string,
  text: string,
  subscription: { status: string } | null | undefined,
): boolean {
  if (!env.FOLLOWUP_CONSENT_ASK_ENABLED || (subscription && subscription.status !== 'unasked')) return false;
  if (repos.optOut.isOptedOut(phone) || repos.followupConsentGrant.latestCustomerDecision(phone)?.decision === 'decline') return false;
  if (repos.message.getLastMessageDirection(phone) !== 'outbound' || repos.message.isLastOutboundByOperator(phone)) return false;
  const lastOutbound = repos.message.getLastOutboundTextBody(phone);
  return lastOutbound !== null && lastOutbound === repos.message.getLastOutboundBody(phone)
    && isFollowupOffer(lastOutbound) && classifyConsentReply(text) === 'affirm';
}

/** Generous: a turn waits on the LLM, media and pacing delays, all individually time-boxed. */
export const TURN_DEADLINE_MS = 180_000;

/**
 * Bounds how long one turn may hold its customer's queue. The turn keeps running
 * if it overruns (it cannot be cancelled safely mid-send), but the chain moves on
 * and the overrun is recorded and paged instead of silently stalling every later
 * message from that customer.
 */
function withTurnDeadline(task: Promise<void>, msg: ExtractedMessage): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      logSystemError('webhook_turn_timeout', 'error', new Error(`turn exceeded ${TURN_DEADLINE_MS}ms`), { phone: msg.from, itemType: msg.type });
      void reportTurnFailure(msg.from, 'timeout').catch(() => {});
      resolve();
    }, TURN_DEADLINE_MS);
    timer.unref?.();
  });
  return Promise.race([task, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Dedupes, then queues each message on its customer's serial chain. Exported so
 * `/replayskipped` can push recovered items through exactly the same path.
 * Returns how many messages were enqueued (not deduped or filtered out).
 */
export function enqueueInboundMessages(repos: Repositories, incoming: ExtractedMessage[]): number {
  let enqueued = 0;
  const messages = incoming.map(msg => ({
    ...msg, from: resolveCustomerKey(repos, msg),
    timestamp: msg.timestamp || new Date().toISOString(),
  }));
  for (const msg of messages) {
    logger.info({ from: msg.from, type: msg.type, msgId: msg.id, textLen: msg.type === 'text' ? msg.text.length : undefined }, '[WEBHOOK] incoming WhatsApp message');
    if (!isWebhookSenderAllowed(msg.from)) {
      logger.info({ from: msg.from }, '[WEBHOOK] ignored non-owner sender (WEBHOOK_OWNER_ONLY_ENABLED)');
      continue;
    }
    if (repos.dedupe.isProcessed(msg.id)) continue;

    repos.dedupe.markProcessed(msg.id);
    enqueued += 1;
    if (msg.referral) recordAdReferral(repos, msg.from, msg.referral);
    const prev = processingPhones.get(msg.from) ?? Promise.resolve();
    // Queue position is claimed synchronously at enqueue time so a task can tell
    // whether newer inbound from the same phone is already waiting behind it.
    const queuePosition = (pendingByPhone.get(msg.from) ?? 0) + 1;
    pendingByPhone.set(msg.from, queuePosition);
    const task = prev.then(async () => {
      // Newer inbound queued → this turn is superseded and stops sending (burst merge).
      const shouldSkip = () => (pendingByPhone.get(msg.from) ?? 0) > queuePosition;
      const pacer = createTurnPacer(shouldSkip);

      try {
        const optOutRequest = msg.type === 'text' && isOptOutMessage(msg.text);

        // Inbound routing precedence: live bridge session > post-handoff notify > bot.
        // Opt-out requests always use the bot path so compliance state is set.
        if (!optOutRequest && await forwardBridgeMessage(repos, msg)) return;
        if (!optOutRequest && await notifyAssignedLineIfDormant(repos, msg)) return;
        if (!optOutRequest && await forwardPostHandoffMedia(repos, msg)) return;
        // Bot is silenced for this customer (/stopbot), or a teammate is mid-conversation
        // and just moved to another chat (operator hold). Persist the inbound so it stays
        // visible in lead history, but never generate a bot reply. An unanswered held
        // message is still paged by the unanswered-inbound watchdog.
        const silencedMode = repos.conversation.getMode(msg.from);
        if (!optOutRequest && (silencedMode === 'human_only'
          || (silencedMode === 'bot' && msg.type === 'text' && repos.conversation.isOperatorHeld(msg.from)))) {
          repos.message.addMessage({
            whatsapp_message_id: msg.id,
            customer_phone: msg.from,
            direction: 'inbound',
            message_type: msg.type,
            body: msg.text || '',
            meta_sent_at: msg.timestamp,
            created_at: new Date().toISOString(),
            raw_json: null,
          });
          return;
        }
        // Non-text inbound never reaches the bot path, so persist it here for the
        // operator transcript. Shape matches the bridge/handoff/human_only sites
        // above (`body` is the WhatsApp caption); `media_id` is what lets a replay
        // re-download the photo.
        //
        // Note: this advances `getLastInboundAt`, which is intentional — Meta
        // measures the 24h service window from ANY customer message, so ignoring
        // photos under-counted it. Follow-up schedules therefore shift later,
        // never earlier.
        if (msg.type !== 'text') {
          repos.message.addMessage({
            whatsapp_message_id: msg.id,
            customer_phone: msg.from,
            direction: 'inbound',
            message_type: msg.type,
            body: msg.text || '',
            meta_sent_at: msg.timestamp,
            created_at: new Date().toISOString(),
            raw_json: null,
            media_id: msg.media?.id,
          });
          // A document reaching here has no assigned agent, so the forwarders
          // above declined it. It is usually a payment receipt: tell the owner
          // rather than leaving it to be found in the transcript.
          if (msg.type === 'document' && msg.media && env.TELEGRAM_CHAT_ID) {
            await relayCustomerDocument(
              repos,
              msg,
              env.TELEGRAM_CHAT_ID,
              bridgeMessages.newCustomerDocument(msg.from, msg.text),
              bridgeMessages.customerDocumentFailed(msg.from),
            );
          }
          if (msg.type === 'image' && looksLikePaymentReceipt(repos, msg)) {
            await alertPaymentReceipt(repos, msg);
          } else {
            await notifyBotModeMedia(repos, msg);
          }
          return;
        }

        const handoffReply = await forwardPostHandoffMessage(repos, msg);
        if (handoffReply !== null) {
          let sent = false;
          try {
             if (!await pacer.pace()) return;
            await sendText(msg.from, handoffReply);
            sent = true;
          } catch (err) {
            logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'handoff_reply' });
          }
          if (sent) {
            repos.message.addMessage({
              customer_phone: msg.from,
              direction: 'outbound',
              message_type: 'text',
              body: handoffReply,
              created_at: new Date().toISOString(),
            });
          }
          return;
        }

        // Classify consent only after every human/bridge/handoff route declined
        // the message. A bare "si" sent to a human agent must never activate
        // recurring marketing. The message still flows through the bot so the
        // LLM owns the acknowledgment text (AGENTS.md invariant 8).
        let consentAcceptedThisTurn = false;
        let consentDeclinedThisTurn = false;
        let consentDecisionStored = false;
        if (!optOutRequest) {
          const subscription = repos.followupSubscription.getByPhone(msg.from);
          const decision = subscription?.status === 'pending'
            ? classifyPendingConsentReply(msg.text, isConsentAskSuperseded(repos, msg.from, subscription))
            : acceptsUntrackedFollowupOffer(repos, msg.from, msg.text, subscription) ? 'affirm' : 'ambiguous';
          if (decision !== 'ambiguous') {
            // The inbound is stored inside the same transaction as the decision so
            // the audit trail can never show a consent change without its message.
            repos.runInTransaction(() => {
              repos.message.addMessage({
                whatsapp_message_id: msg.id,
                customer_phone: msg.from,
                direction: 'inbound',
                message_type: 'text',
                body: msg.text,
                meta_sent_at: msg.timestamp,
                created_at: new Date().toISOString(),
                raw_json: null,
              });
              if (subscription?.status !== 'pending') {
                repos.followupSubscription.ensureExists(msg.from);
                repos.followupSubscription.markAsked(msg.from, null);
              }
              if (decision === 'affirm') {
                repos.followupSubscription.affirm(msg.from, msg.id, 'customer_reply');
              } else {
                repos.followupSubscription.decline(msg.from, msg.id);
              }
              // Every permission change appends one row: the live subscription is
              // mutable, so only this ledger can answer "when, and from which ask?".
              repos.followupConsentGrant.record({
                customer_phone: msg.from,
                decision,
                decided_at: new Date().toISOString(),
                inbound_message_id: msg.id,
                source: 'customer_reply',
                ask_cycle_key: consentCycleKey(subscription?.consent_session ?? 1),
                app_version: env.APP_VERSION,
              });
            });
            consentAcceptedThisTurn = decision === 'affirm';
            consentDeclinedThisTurn = decision === 'decline';
            consentDecisionStored = true;
            logger.info({ phone: msg.from, decision }, '[FOLLOWUP] consent decision recorded');
          }
        }

        let result;
        try {
          result = await processMessage({
            repos,
            customerPhone: msg.from,
            message: msg.text,
            messageId: msg.id,
            consentAcceptedThisTurn,
            consentDeclinedThisTurn,
            storeInbound: !consentDecisionStored,
            metaSentAt: msg.timestamp,
          });
        } catch (err) {
          logSystemError('webhook_process', 'error', err, { phone: msg.from });
          const humanFallback = systemErrorRetry(repos, msg.from);
          let sent = false;
          try {
            if (shouldSkip()) return;
            await sendText(msg.from, humanFallback);
            sent = true;
          } catch (sendErr) {
            logSystemError('whatsapp_send', 'error', sendErr, { phone: msg.from, flow: 'crash_fallback' });
          }
          if (sent) {
            repos.message.addMessage({
              customer_phone: msg.from,
              direction: 'outbound',
              message_type: 'text',
              body: humanFallback,
              created_at: new Date().toISOString(),
            });
            const conv = repos.conversation.getByPhone(msg.from);
            try {
              await sendAlert({
                customerPhone: msg.from,
                score: repos.conversation.getLeadScore(msg.from),
                intent: 'system_error',
                message: msg.text,
                name: String(conv?.collected_name ?? 'unknown'),
                date: String(conv?.collected_date ?? 'unknown'),
                people: String(conv?.collected_people ?? 'unknown'),
                transport: String(conv?.collected_transport_need ?? 'unknown'),
              }, repos);
            } catch (alertErr) {
              logSystemError('alert_send', 'error', alertErr, { phone: msg.from, alertType: 'system_error' });
            }
          }
          return;
        }

        if (result.shouldSendReply) {
          let sent = false;
          // Meta id of the message that carried the reply; only an in-chat consent ask needs it.
          let replyMessageId: string | null = null;
          let quoteCardAccepted = true;

          logger.info({ phone: msg.from, replyLen: result.reply.length, usedAi: result.usedAi, score: result.leadScore, alert: result.shouldAlertOwner, image: result.shouldSendImage, requestedPhotos: result.requestedGalleryImages?.length ?? 0 }, '[WEBHOOK] bot reply triggered');

          // Explicitly requested gallery photos. Ordering matters: the reply's
          // single continuation question must render UNDER the photos. A text
          // message sent after the images cannot guarantee that — WhatsApp
          // downloads every `image.link` before delivering, so the text
          // overtakes them (same reason the contextual path below captions its
          // photo). The last photo therefore carries the reply as its caption;
          // the rest go captionless. If the reply is too long to caption or that
          // last send fails, the text fallback below still delivers it.
          //
          // Claims are taken up front so the caption can land on the LAST
          // SUCCESSFULLY CLAIMED photo. Picking it by array index instead would
          // lose the caption whenever that one photo's claim is refused, and the
          // reply would fall back to a trailing text — the exact ordering the
          // caption exists to prevent.
          const bridgeActiveAtDelivery = isBridgeActive(repos, msg.from);
          // A price/switch turn owns its plan card; a proactive first-selection
          // gallery must not displace it. Only an explicit customer photo/brochure
          // request keeps gallery priority. The card is resolved here and reused
          // below, so both delivery paths can never select different media.
          const cardTurn = showsPlanCard(result);
          const resolvedReplyImage = bridgeActiveAtDelivery
            ? null
            : resolveReplyCarryingImage(repos, msg.from, result);
          const proactiveGallerySuppressed = cardTurn
            && resolvedReplyImage != null
            && result.galleryRequestedByCustomer !== true;
          const requestedGallery = bridgeActiveAtDelivery || proactiveGallerySuppressed
            ? []
            : (result.requestedGalleryImages ?? []);
          if (bridgeActiveAtDelivery && (result.requestedGalleryImages?.length ?? 0) > 0) {
            logger.info({ phone: msg.from }, '[WEBHOOK] requested photos cancelled — bridge activated during reply generation');
          }
          const claimedGallery: { url: string; reservationId: number }[] = [];
          for (const imageUrl of requestedGallery) {
            if (isBridgeActive(repos, msg.from)) break;
            if (!canSendImage(repos, msg.from)) break;
            if (remainingGalleryImageBudget(repos, msg.from) <= claimedGallery.length) break;
            const mediaId = galleryMediaIdFromUrl(imageUrl);
            if (mediaId == null) continue;
            const reservationId = reserveRequestedGalleryImageSend(repos, msg.from, mediaId, msg.id);
            if (reservationId == null) continue;
            claimedGallery.push({ url: imageUrl, reservationId });
          }
          if (requestedGallery.length > 0 && claimedGallery.length === 0) {
            // The reply was written on the promise of photos; every claim was
            // refused, so it ships alone. Visible instead of silent.
            logger.warn({ phone: msg.from, requested: requestedGallery.length }, '[WEBHOOK] every requested photo was refused by media claims — reply ships without them');
          }

          // `claimedGallery.length` first so a reply with no photos never touches
          // MAX_IMAGE_CAPTION_CHARS — this is the common path.
          const captionIndex = claimedGallery.length > 0 && result.reply.length <= MAX_IMAGE_CAPTION_CHARS
            ? claimedGallery.length - 1
            : -1;
          let galleryDeliveryStarted = false;
          let finishGalleryWithoutPacing = false;
          for (const [index, claim] of claimedGallery.entries()) {
            const caption = index === captionIndex ? result.reply : '';
            try {
              if (isBridgeActive(repos, msg.from)) {
                for (const pending of claimedGallery.slice(index)) releaseImageReservation(repos, pending.reservationId);
                break;
              }
              if (!finishGalleryWithoutPacing && !await pacer.pace()) {
                if (!galleryDeliveryStarted) {
                  for (const pending of claimedGallery.slice(index)) releaseImageReservation(repos, pending.reservationId);
                  break;
                }
                // Once one photo may have reached the customer, finish the burst
                // atomically so the captioned reply is never stranded.
                finishGalleryWithoutPacing = true;
              }
              if (isBridgeActive(repos, msg.from)) {
                for (const pending of claimedGallery.slice(index)) releaseImageReservation(repos, pending.reservationId);
                break;
              }
              const galleryResult = await sendImageUrl(msg.from, claim.url, caption);
              galleryDeliveryStarted = true;
              if (caption) {
                sent = true;
                replyMessageId = messageIdOf(galleryResult);
              }
              repos.message.addMessage({
                customer_phone: msg.from,
                direction: 'outbound',
                message_type: 'image',
                body: '',
                created_at: new Date().toISOString(),
              });
              recordOutboundMedia(repos, {
                phone: msg.from,
                url: claim.url,
                mediaId: galleryMediaIdFromUrl(claim.url) ?? claim.url,
                caption,
                carriedReply: index === captionIndex,
                flow: 'requested_gallery',
                turnInboundMessageId: msg.id,
                sequence: index,
              });
            } catch (err) {
              // An uncertain delivery is terminal: Meta may still deliver the
              // captioned photo, so re-sending the reply as text would show it
              // twice. Keep the claim and treat the reply as sent.
              const uncertain = err instanceof WhatsAppSendError && err.deliveryUncertain;
              if (!uncertain) releaseImageReservation(repos, claim.reservationId);
              if (uncertain) galleryDeliveryStarted = true;
              if (caption && uncertain) sent = true;
              logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'requested_gallery_image' });
            }
          }
          if (galleryDeliveryStarted) markLlmGalleryShown(repos, msg.from);

          // Deliver the reply as the caption of one photo, so the closing question
          // always renders under the image. Two separate messages cannot guarantee
          // that order: WhatsApp downloads `image.link` before delivering, so a text
          // sent afterwards arrives first. On a price turn the plan card carries the
          // reply; otherwise the themed contextual photo does (the engine never
          // produces both). The reply is still recorded as an outbound text below,
          // keeping LLM history identical however it was delivered.
          //
          // Suppressed on a requested-gallery turn: the last requested photo
          // already carries the reply, and adding the plan card on top would be a
          // media flood. Logged because a price turn silently loses its card.
          const replyImage = bridgeActiveAtDelivery || requestedGallery.length > 0
            ? null
            : resolvedReplyImage;
          if (requestedGallery.length > 0 && showsPlanCard(result)) {
            logger.info({ phone: msg.from }, '[WEBHOOK] plan card suppressed — requested gallery carries this reply');
          }
          if (proactiveGallerySuppressed && !result.quotePhotos && (result.requestedGalleryImages?.length ?? 0) > 0) {
            logger.info({ phone: msg.from }, '[WEBHOOK] proactive gallery suppressed — plan card carries this reply');
          }
          let replyImageAttempted = false;
          let replyBody = result.reply;
          // Comparison turn: the other plans' cards go first, so the reply still lands
          // last under its own card. Each card keeps its own 72h claim.
          for (const card of replyImage?.leadingCards ?? []) {
            if (isBridgeActive(repos, msg.from) || !canSendImage(repos, msg.from)) break;
            const reservationId = reserveImageSend(repos, msg.from, card.mediaId);
            if (reservationId == null) continue;
            try {
              if (!galleryDeliveryStarted && !await pacer.pace()) {
                releaseImageReservation(repos, reservationId);
                break;
              }
              await sendImageUrl(msg.from, card.url, card.caption);
              galleryDeliveryStarted = true;
              repos.message.addMessage({
                customer_phone: msg.from,
                direction: 'outbound',
                message_type: 'image',
                body: card.caption,
                created_at: new Date().toISOString(),
              });
              recordOutboundMedia(repos, {
                phone: msg.from,
                url: card.url,
                mediaId: card.mediaId,
                caption: card.caption,
                carriedReply: false,
                flow: 'price_image',
                turnInboundMessageId: msg.id,
              });
            } catch (err) {
              const uncertain = err instanceof WhatsAppSendError && err.deliveryUncertain;
              if (!uncertain) releaseImageReservation(repos, reservationId);
              if (uncertain) galleryDeliveryStarted = true;
              logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'price_image_compare' });
            }
          }
          // `.length` counts UTF-16 units while Meta counts characters, so surrogate
          // pairs (emoji) make this guard conservative — never permissive.
          const pair = proactiveGallerySuppressed && result.quotePhotos
            && result.quotePhotos.first.length <= MAX_IMAGE_CAPTION_CHARS
            && result.quotePhotos.second.length <= MAX_IMAGE_CAPTION_CHARS
            ? result.quotePhotos : undefined;
          if (replyImage
            && (pair || result.reply.length <= MAX_IMAGE_CAPTION_CHARS)
            && !isBridgeActive(repos, msg.from)
            && canSendImage(repos, msg.from)) {
            const reservationId = reserveImageSend(repos, msg.from, replyImage.mediaId);
            if (reservationId != null) {
              replyImageAttempted = true;
              const photoId = pair && galleryMediaIdFromUrl(pair.url);
              if (!await pacer.pace()) {
                releaseImageReservation(repos, reservationId);
              } else {
                const photoClaim = photoId && remainingGalleryImageBudget(repos, msg.from) > 0
                  ? reserveImageSend(repos, msg.from, photoId) : null;
                const caption = pair && photoClaim != null ? pair.first : result.reply;
                const delivery = await sendClaimedCaption(repos, msg, replyImage, reservationId, caption);
                sent = delivery != null;
                replyMessageId = delivery?.messageId ?? null;
                if (!sent && photoClaim != null) releaseImageReservation(repos, photoClaim);
                if (sent && pair && photoId && photoClaim != null) {
                  quoteCardAccepted = !!replyMessageId;
                  // The card may already be visible. Only the remaining paragraph can fall back to text.
                  galleryDeliveryStarted = true;
                  repos.message.addMessage({
                    customer_phone: msg.from, direction: 'outbound', message_type: 'text',
                    body: pair.first, created_at: new Date().toISOString(),
                    llm_usage_id: result.llmGeneration?.usageId ?? null,
                    reply_source: result.llmGeneration ? 'llm' : 'fixed',
                  });
                  replyBody = pair.second;
                  const second = await sendClaimedCaption(repos, msg, {
                    url: pair.url, mediaId: photoId, flow: 'requested_gallery',
                  }, photoClaim, replyBody, 1);
                  sent = second != null;
                  replyMessageId = second?.messageId ?? null;
                  if (sent) markLlmGalleryShown(repos, msg.from);
                }
              }
            }
          }

          // Plain text when there is no image, the reply is too long to caption,
          // or the image send failed — the reply must never be lost.
          if (!sent) {
            try {
              // Once a gallery photo may have shipped, the reply is part of that
              // atomic burst and cannot be cancelled by a newer inbound.
              if (galleryDeliveryStarted || await pacer.pace()) {
                replyMessageId = messageIdOf(await sendText(msg.from, replyBody));
                sent = true;
              }
            } catch (err) {
              logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'bot_reply' });
            }
          }

          if (sent) {
            // An in-chat consent ask needs the sent id so the next inbound is classified
            // against it; an unknown id (uncertain send) records no consent state.
            const consentAskId = result.consentAskInChat && replyMessageId && !bridgeActiveAtDelivery ? replyMessageId : null;
            repos.runInTransaction(() => {
              repos.message.addMessage({
                customer_phone: msg.from,
                direction: 'outbound',
                message_type: 'text',
                body: replyBody,
                created_at: new Date().toISOString(),
                ...(consentAskId ? { whatsapp_message_id: consentAskId } : {}),
                ...(replyMessageId && quoteCardAccepted && !bridgeActiveAtDelivery && !result.consentAskInChat
                  && result.quotedPlanIdForFollowup ? { quoted_plan_id: result.quotedPlanIdForFollowup } : {}),
                llm_usage_id: result.llmGeneration?.usageId ?? null,
                reply_source: result.llmGeneration ? 'llm' : 'fixed',
              });
              if (consentAskId) {
                repos.followupSubscription.ensureExists(msg.from);
                repos.followupSubscription.markAsked(msg.from, consentAskId);
              }
              if (result.outboundDateAction === 'asked') repos.conversation.setDateAsked(msg.from);
              if (result.outboundDateAction === 'options_offered') repos.conversation.setDateOptionsOffered(msg.from);
            });
            logger.info({
              turnId: msg.id,
              replySource: result.llmGeneration ? 'llm' : 'fixed',
              provider: result.llmGeneration?.provider ?? null,
              model: result.llmGeneration?.alias ?? null,
              assignedModel: result.llmGeneration?.assignedModel ?? null,
              experimentId: result.llmGeneration?.experimentId ?? null,
              usageId: result.llmGeneration?.usageId ?? null,
            }, '[LLM_DELIVERY] reply stored');

            // Only when the plan card did NOT already carry the reply as its caption
            // (reply too long to caption, or no claim available). Otherwise this
            // would send the same card twice. Reuses the image resolved above so
            // both paths can never disagree on which card to show.
            if (showsPlanCard(result) && !replyImageAttempted && !isBridgeActive(repos, msg.from)) {
              const image = replyImage;
              const reservationId = image && canSendImage(repos, msg.from)
                ? reserveImageSend(repos, msg.from, image.mediaId)
                : null;
              if (image && reservationId != null) {
                const caption = image.fallbackCaption;
                  let priceSent = false;
                  try {
                    if (!await pacer.pace()) {
                      releaseImageReservation(repos, reservationId);
                    } else if (isBridgeActive(repos, msg.from)) {
                      releaseImageReservation(repos, reservationId);
                    } else {
                      await sendImageUrl(msg.from, image.url, caption);
                      priceSent = true;
                    }
                  } catch (err) {
                  if (!(err instanceof WhatsAppSendError) || !err.deliveryUncertain) releaseImageReservation(repos, reservationId);
                  logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'price_image' });
                }
                if (priceSent) {
                  repos.message.addMessage({
                    customer_phone: msg.from,
                    direction: 'outbound',
                    message_type: 'image',
                    body: caption,
                    created_at: new Date().toISOString(),
                  });
                  recordOutboundMedia(repos, {
                    phone: msg.from,
                    url: image.url,
                    mediaId: image.mediaId,
                    caption,
                    carriedReply: false,
                    flow: 'price_image_fallback',
                    turnInboundMessageId: msg.id,
                  });
                }
              }
            }

            if (result.shouldSendImage && !showsPlanCard(result) && !isBridgeActive(repos, msg.from)) {
              const skills = getSkills();
              const collectedPlan = repos.conversation.getCollectedPlan(msg.from);
              const experienceId = resolveExperience(skills, repos.conversation.getSelectedExperienceId(msg.from)).id;
              const image = selectPlanImage(getDynamicPlanImages(skills), collectedPlan, experienceId);
              const reservationId = image && canSendImage(repos, msg.from)
                ? reserveImageSend(repos, msg.from, image.id)
                : null;
              if (image && reservationId != null) {
                try {
                  if (!await pacer.pace()) {
                    releaseImageReservation(repos, reservationId);
                  } else if (isBridgeActive(repos, msg.from)) {
                    releaseImageReservation(repos, reservationId);
                  } else {
                    await sendImageUrl(msg.from, image.url, image.caption);
                    recordOutboundMedia(repos, {
                      phone: msg.from,
                      url: image.url,
                      mediaId: image.id,
                      caption: image.caption,
                      carriedReply: false,
                      flow: 'ai_image',
                      turnInboundMessageId: msg.id,
                    });
                  }
                } catch (err) {
                  if (!(err instanceof WhatsAppSendError) || !err.deliveryUncertain) releaseImageReservation(repos, reservationId);
                  logSystemError('whatsapp_send', 'error', err, { phone: msg.from, flow: 'ai_image' });
                }
              }
            }

          }
        }

        // Outside the reply branch on purpose: an alert must fire even when the
        // engine produces no reply (limit_loop, silent handoffs) or the send failed.
        if (result.shouldAlertOwner) {
          const conversation = repos.conversation.getByPhone(msg.from);
          try {
            const alertReason = result.ownerAlertType === 'media_marker_unhonoured'
              ? `Pidió ${isPlanBrochureRequest(msg.text) ? 'brochure' : 'fotos'} — no se pudo enviar`
              : result.ownerAlertType === 'quote_mismatch_blocked'
                ? 'Cotización bloqueada: la cifra del bot no coincide con el calculador. Revisa y cotiza a mano.'
                : result.ownerAlertType === 'call_requested'
                  ? 'Pidió que lo llamen. Ya tenemos su número.'
                  : result.ownerAlertType === 'human_requested'
                  ? 'Pidió hablar con una persona. Toma el chat con /chat.'
                  : result.ownerAlertType === 'child_under_minimum_age'
                    ? 'Viaja un menor de la edad recomendada: el equipo evalúa el caso. Paga cupo completo.'
                    : result.teamValidationPromised
                      ? 'El bot le dijo al cliente que el equipo valida su fecha. Confirma el cupo con /chat.'
                      : undefined;
            const delivered = await sendAlert({
              customerPhone: msg.from,
              score: result.leadScore,
              intent: result.ownerAlertType ?? 'lead',
              availabilityRequest: result.availabilityRequest,
              message: msg.text,
              name: String(conversation?.collected_name ?? 'unknown'),
              date: String(conversation?.collected_date ?? 'unknown'),
              people: String(conversation?.collected_people ?? 'unknown'),
              transport: String(conversation?.collected_transport_need ?? 'unknown'),
              reason: alertReason,
            }, repos);
            // sendAlert() returning false means every configured channel (assigned
            // line, fallback owner chat, or ALERT_CHANNEL) failed, including its
            // in-turn retry. The alert is queued and retried every minute
            // (owner_alert_outbox); the failure is still logged as critical.
            if (!delivered) {
              logSystemError(
                'alert_send',
                'critical',
                new Error('Owner alert not delivered; queued for retry every minute'),
                { phone: msg.from, alertType: result.ownerAlertType, alertChannel: env.ALERT_CHANNEL },
              );
            }
          } catch (err) {
            logSystemError('alert_send', 'error', err, { phone: msg.from, alertType: result.ownerAlertType });
          }
          // Commercial handoffs only: tells Meta this ad click became a qualified lead.
          if (isCommercialQualifiedLead(result.ownerAlertType, result.leadScore)) {
            void reportQualifiedLead(repos, msg.from);
          }
        }
      } catch (err) {
        // Anything that escapes the turn (routing, send, persistence) used to be a
        // log line only: no system_errors row, no owner page, and the message was
        // already marked processed, so it was never retried. Make it recoverable.
        logSystemError('webhook_turn', 'error', err, { phone: msg.from, itemType: msg.type });
        void reportTurnFailure(msg.from, 'error').catch(() => {});
      }
    });
    const queuedTask = withTurnDeadline(task, msg).catch(() => {});
    processingPhones.set(msg.from, queuedTask);
    void queuedTask.finally(() => {
      if (processingPhones.get(msg.from) === queuedTask) processingPhones.delete(msg.from);
      if (pendingByPhone.get(msg.from) === queuePosition) pendingByPhone.delete(msg.from);
    });
  }
  return enqueued;
}

export async function whatsappWebhookRoutes(app: FastifyInstance, opts: { repos: Repositories }): Promise<void> {
  const repos = opts.repos;

  app.addContentTypeParser<Buffer>('application/json', { parseAs: 'buffer' }, function (_req, body, done) {
    (_req as RequestWithRawBody).rawBody = body;
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get('/webhooks/whatsapp', async (req, reply) => {
    const query = req.query as Record<string, string>;
    const mode = query['hub.mode'];
    const token = query['hub.verify_token'];
    const challenge = query['hub.challenge'];

    if (mode === 'subscribe' && safeStringEqual(token ?? '', env.WHATSAPP_VERIFY_TOKEN)) {
      return reply.type('text/plain').send(challenge);
    }
    return reply.code(403).send('Forbidden');
  });

  app.post('/webhooks/whatsapp', async (req, reply) => {
    const signature = req.headers['x-hub-signature-256'];
    const rawBody = (req as RequestWithRawBody).rawBody;
    if (!rawBody || typeof signature !== 'string' || !verifySignature(rawBody, signature, env.WHATSAPP_APP_SECRET)) {
      logger.warn({ hasBody: !!rawBody, hasSig: typeof signature === 'string' }, '[WEBHOOK] POST signature verification failed');
      return reply.code(403).send({ error: 'Invalid signature' });
    }

    reply.code(200).send({ ok: true });

    recordWebhookPost();
    const { messages, skipped, quarantined } = extractWebhookItems(req.body);
    for (const item of quarantined) {
      // Keep the raw item so a fix can replay this customer (/replayskipped).
      // A quarantine write failure must never break the rest of the POST.
      try {
        repos.webhookQuarantine.insert({ sender: item.sender, reason: item.reason, fields: item.fields, rawJson: item.rawJson });
      } catch (err) {
        logSystemError('webhook_quarantine', 'warning', err, { flow: 'insert', reason: item.reason });
      }
    }
    recordWebhookMessages(messages.length);
    // Skips used to be invisible: the payload was discarded with no log, no row
    // and no dedupe entry, so a lost customer could only ever be found by them
    // complaining.
    //
    // A reaction is expected traffic, not a failure. It is counted and logged at
    // info level only: writing it to `system_errors` would bury the real parse
    // failures operators read that table for, and a popular template can draw
    // many reactions in one batch.
    //
    // Skips are aggregated per reason+type before being written. Meta batches up
    // to 1000 updates per POST, so a shape change that breaks messageSchema
    // would otherwise write 1000 rows per POST, repeatedly, on the inbound path
    // — flooding the table operators read to find lost messages. One row with a
    // count carries the same diagnostic value.
    const skipCounts = new Map<string, { skip: WebhookSkip; count: number }>();
    // Counted directly, not derived by subtracting the reported skips: a second
    // future "expected" reason would otherwise silently corrupt this number.
    let reactionCount = 0;
    for (const skip of skipped) {
      recordWebhookSkipped(skip.reason);
      if (skip.reason === REACTION_SKIP_REASON) {
        reactionCount += 1;
        continue;
      }
      const key = `${skip.level}:${skip.reason}:${skip.messageType ?? ''}:${skip.fields ?? ''}`;
      const existing = skipCounts.get(key);
      if (existing) existing.count += 1;
      else skipCounts.set(key, { skip, count: 1 });
    }
    if (reactionCount > 0) {
      logger.info({ count: reactionCount }, '[WEBHOOK] reactions ignored (never stored)');
    }
    for (const { skip, count } of skipCounts.values()) {
      // `itemType`, not `messageType`: maskSensitiveContext redacts any key
      // containing "message", which would blank out the one field that makes a
      // skip diagnosable.
      logSystemError('webhook_parse', 'warning', new Error(skip.reason), {
        level: skip.level,
        itemType: skip.messageType,
        fields: skip.fields,
        count,
      });
      void reportWebhookSkip(skip.reason, skip.messageType, skip.fields);
    }
    if (messages.length === 0) return;

    enqueueInboundMessages(repos, messages);
  });
}
