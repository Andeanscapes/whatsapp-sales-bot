import { containsFalseReservationClaim, containsPaymentDetailLeak, containsPromptLeakOrPolicyViolation, replyMentionsPrice } from './reply-guard.js';

/**
 * Internal signal placed in the customer-message slot of the post-quote persuasion
 * turn. Not `[[…]]`-shaped, same reason as `CONSENT_ASK_TURN_EVENT`.
 */
export const PERSUASION_TURN_EVENT = 'SYSTEM_EVENT: PROACTIVE_POST_QUOTE_PERSUASION_TURN';

/** Per-caption ceiling. Guidance in the prompt is shorter; this only rejects runaways. */
export const PERSUASION_CAPTION_MAX_CHARS = 420;
const PERSUASION_CAPTION_MIN_CHARS = 20;

export interface PersuasionValidation {
  ok: boolean;
  captions?: string[];
  reason?: string;
}

/**
 * Splits an LLM draft into one caption per photo. Accept-or-reject only: the engine
 * never repairs, trims or substitutes copy (AGENTS.md invariants 8 and 9).
 *
 * Shape: exactly `count` paragraphs separated by a blank line, a single question and
 * it closes the last paragraph. No COP figure: every figure must come from the
 * calculator (invariant 18), and this turn has no QUOTE LOCK.
 */
export function validatePersuasionCaptions(reply: string, count: number): PersuasionValidation {
  const text = reply.trim();
  if (count < 1) return { ok: false, reason: 'no_photos' };
  if (text.includes('[[')) return { ok: false, reason: 'residual_marker' };
  if (/SYSTEM_EVENT|PROACTIVE_POST_QUOTE_PERSUASION_TURN/i.test(text)) return { ok: false, reason: 'internal_echo' };
  if (/\bhttps?:\/\//i.test(text)) return { ok: false, reason: 'contains_link' };
  if (replyMentionsPrice(text) || /\$\s?\d/.test(text)) return { ok: false, reason: 'contains_amount' };
  if (containsPaymentDetailLeak(text)) return { ok: false, reason: 'payment_detail_leak' };
  if (containsPromptLeakOrPolicyViolation(text)) return { ok: false, reason: 'prompt_leak' };
  if (containsFalseReservationClaim(text)) return { ok: false, reason: 'false_reservation_claim' };

  const captions = text.split(/\n\s*\n/).map(part => part.trim()).filter(part => part.length > 0);
  if (captions.length !== count) return { ok: false, reason: 'caption_count' };
  if (captions.some(caption => caption.length < PERSUASION_CAPTION_MIN_CHARS)) return { ok: false, reason: 'caption_too_short' };
  if (captions.some(caption => caption.length > PERSUASION_CAPTION_MAX_CHARS)) return { ok: false, reason: 'caption_too_long' };

  const questions = (text.match(/\?/g) ?? []).length;
  const last = captions[captions.length - 1];
  if (questions !== 1 || !last.endsWith('?')) return { ok: false, reason: 'question_shape' };

  return { ok: true, captions };
}

/** Matches the exhaustion filter in listPersuasionCandidates. */
export function persuasionCycleKey(quoteId: number): string {
  return `q:${quoteId}`;
}
