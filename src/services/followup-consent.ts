/**
 * Consent classification and scheduling maths for the recurring follow-up flow.
 *
 * Deliberately free of I/O so the rules are unit-testable: the scheduler and the
 * webhook both call into here, and neither may re-implement the semantics.
 */

/** Marker the model appends to a consent ask; validated and stripped before send. */
export const CONSENT_ASK_MARKER = '[[FOLLOWUP_CONSENT]]';

/**
 * Internal signal placed in the customer-message slot of a proactive consent turn.
 *
 * Deliberately NOT `[[…]]`-shaped. It used to be `[[PROACTIVE_FOLLOWUP_CONSENT_TURN]]`,
 * which put two identically-shaped bracket tokens in the same turn carrying opposite
 * instructions — "never repeat this one" for the input and "always emit this one" for
 * the output. A model that generalises "internal `[[…]]` tokens must not be written"
 * drops both, which is exactly the `draft_marker_missing` exhaustion observed in
 * production. Distinct shapes make the two directions unambiguous.
 */
export const CONSENT_ASK_TURN_EVENT = 'SYSTEM_EVENT: PROACTIVE_FOLLOWUP_CONSENT_TURN';

/** Fragments of the internal turn signal that must never reach a customer. */
const INTERNAL_ECHO_PATTERN = /SYSTEM_EVENT|PROACTIVE_FOLLOWUP_CONSENT_TURN/i;

/**
 * Parses both JS ISO timestamps and SQLite UTC (`YYYY-MM-DD HH:mm:ss`) values.
 *
 * Lives here rather than in the scheduler because the webhook path needs it too,
 * and `followup-service.ts` already imports this module — the reverse would be a
 * cycle. Re-exported from the scheduler for existing callers.
 */
export function parseStoredTimestamp(value: string): number {
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[¿?¡!.,;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize affirmative variants. Catches:
 *   sii, siii, siiii → si
 *   yea, yeaa, yeah → yes
 */
function normalizeAffirmatives(norm: string): string {
  return norm
    .replace(/\bs(i+)\b/g, 'si')        // sii, siii, etc. → si
    .replace(/\by(e+)(a+|h)\b/g, 'yes'); // yea, yeaa, yeah → yes
}

/** Single-token trailing courtesy. `por favor` is handled as a pair below. */
const TRAILING_COURTESY = new Set(['gracias', 'thanks', 'please', 'porfa', 'porfavor', 'porfis']);

/** A courtesy that is the whole reply to "¿te puedo escribir?" is a yes (live 2026-12 "Porfavor"). */
const BARE_COURTESY_YES = new Set(['por favor', 'porfavor', 'porfa', 'porfis', 'x favor', 'por fa', 'please']);

/**
 * Strips a leading greeting and any trailing courtesy so the ≤6-word test measures
 * the ANSWER, not the politeness around it. Recovers the real production reply
 * "Buenos días, si señor por favor y gracias" → "si senor".
 *
 * Iterative because a real reply stacks them ("… por favor y gracias"), and a single
 * pass leaves a dangling conjunction that then fails exact matching. Leading greetings
 * are also applied iteratively ("Hola buenos días si..." → "si...").
 *
 * A trailing courtesy is NEVER stripped when it follows a bare negation: "no gracias"
 * and "no thanks" ARE the refusal, and splitting them turned a decline into a bare
 * "no", which this module deliberately reads as a sales answer rather than a refusal.
 */
function stripCourtesyFrame(norm: string): string {
  // Strip leading greetings iteratively because a single pass leaves dangling tokens.
  // "que tal si me escriben…" proposes something ("how about…"), so "que tal" is a
  // greeting there only when the "si" is followed by a courtesy or nothing else.
  let text = norm;
  const GREETING_PATTERN = /^(?:muy\s+)?(buenos dias|buen dia|buenas tardes|buenas noches|buenos|buenas|hola|que tal(?! si (?!por\b|porfa\b|x\b|claro\b|gracias\b))|good morning|good afternoon|good evening|hi|hello|hey)(?:\s+|$)/;
  for (;;) {
    const newText = text.replace(GREETING_PATTERN, '');
    if (newText === text) break;
    text = newText;
  }

  let words = text
    .split(' ')
    .filter(word => word.length > 0);

  for (;;) {
    const count = words.length;
    if (count < 2) break;
    const last = words[count - 1];
    const previous = words[count - 2];

    // "no gracias" / "no thanks" — the courtesy carries the refusal.
    if (BARE_NEGATIONS.has(previous)) break;

    // "x favor" is the WhatsApp shorthand of "por favor" (live 2026-11: "Si x favor").
    if ((last === 'favor' || last === 'fa') && (previous === 'por' || previous === 'x')) {
      // "no por favor" is equally a refusal; keep it intact.
      if (count >= 3 && BARE_NEGATIONS.has(words[count - 3])) break;
      words = words.slice(0, count - 2);
      continue;
    }
    if (TRAILING_COURTESY.has(last)) {
      words = words.slice(0, count - 1);
      continue;
    }
    // Conjunction left dangling by a strip above ("… por favor y gracias").
    if (last === 'y') {
      words = words.slice(0, count - 1);
      continue;
    }
    break;
  }

  return words.join(' ');
}

/**
 * Emoji that stand alone as a permission answer.
 *
 * Deliberately NOT a character class: a class of astral-plane codepoints without the
 * `u` flag is a class of surrogate HALVES, so `^[👍]$` never matches the two-code-unit
 * emoji it appears to describe — it silently classified every 👍 as ambiguous, and
 * `no-misleading-character-class` fails lint on it.
 *
 * Kept to unambiguous assent. A generic reaction (💪, 👏, ❤️) is not permission to
 * send marketing, and treating it as one records a grant the customer never gave.
 * 🙏 is excluded for the same reason: in WhatsApp it reads as thanks or a plea far
 * more often than as "yes, write to me".
 */
const AFFIRM_EMOJI = new Set(['👍', '👌', '✅']);

/**
 * Variation selectors and skin-tone modifiers, so "👍🏽" is the same answer as "👍".
 *
 * Written as an alternation rather than a character class: a class mixing a variation
 * selector with emoji fails `no-misleading-character-class`, because a class element
 * can silently combine with its neighbour.
 */
const EMOJI_MODIFIERS =
  /\u{FE0E}|\u{FE0F}|\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF}/gu;

function isBareEmojiAffirmation(text: string): boolean {
  const bare = text.trim().replace(EMOJI_MODIFIERS, '');
  return AFFIRM_EMOJI.has(bare);
}

// Affirmatives are matched only while a consent ask is pending, so short tokens are
// safe here. They would be far too greedy in the general sales path.
const AFFIRM = [
  'si', 'si claro', 'claro', 'claro que si', 'dale', 'listo', 'bueno', 'dale pues',
  'si porfa', 'si por favor', 'si por fa', 'dale gracias', 'dale listo', 'dale si', 'dale ok',
  'dale va', 'dale de una', 'de una', 'dale hazlo', 'esta bien', 'dale tranquilo',
  'ok', 'okey', 'oki', 'vale', 'va', 'perfecto', 'de acuerdo', 'me parece',
  'si me interesa', 'si quiero', 'acepto', 'autorizo', 'permiso concedido',
  // Explicit grant phrases
  'si senor', 'si sr', 'escribeme', 'escribame', 'puedes escribirme',
  'me avisas', 'si mas adelante', 'mas adelante si',
  'yes', 'yes please', 'yeah', 'yep', 'yup', 'sure', 'sure thing', 'of course',
  'okay', 'alright', 'fine', 'go ahead', 'sounds good', 'please do', 'i accept',
  'that works', 'no problem', 'no hay problema',
];

const DECLINE = [
  'no', 'no gracias', 'no por favor', 'nope', 'negativo', 'mejor no', 'no por ahora',
  'no me interesa', 'no quiero', 'preferiria no', 'prefiero no', 'no hace falta',
  'no necesito', 'ahora no', 'por ahora no', 'no thanks', 'no thank you',
  'nah', 'not now', 'not interested', 'rather not', 'no need', 'dont',
];

/**
 * Bare negation tokens. On their own they are far more often the verb negation of
 * a sales answer ("no tengo fecha") than a refusal of the permission question, so
 * they only count as a decline when the whole reply IS one of them.
 */
const BARE_NEGATIONS = new Set(['no', 'not', 'dont', 'nope', 'nah']);

/**
 * Refusals unmistakable enough to match ANYWHERE in a short reply.
 *
 * This is what keeps "si, pero no quiero mensajes" a decline without treating
 * every stray "no" as one.
 *
 * DERIVED from `DECLINE` rather than retyped: the two lists overlapped by 19
 * entries when written by hand, so adding a refusal to one and forgetting the
 * other silently changed classification. Only the bare tokens are filtered out,
 * plus the explicit extras below that have no single-phrase form in `DECLINE`.
 */
const DECLINE_ANYWHERE = [
  ...DECLINE.filter(phrase => !BARE_NEGATIONS.has(phrase)),
  // Spanish: refusing further contact.
  'no me escribas', 'no me escriban', 'no me avises', 'no me avisen',
  'no me contactes', 'no me contacten', 'no me mandes', 'no me manden',
  'no me envies', 'no me envien', 'no me interesa nada',
  'dejalo asi', 'dejelo asi', 'dejalo ahi',
  // English: `dont`/`not` are bare tokens, so every negated-contact form needs an
  // explicit entry. Omitting these classified "i dont want more messages" as
  // ambiguous, which then let the deferral re-ask someone who had just refused.
  'dont want', 'do not want', 'dont send', 'do not send',
  'dont contact', 'do not contact', 'dont message', 'do not message',
  'dont bother', 'do not bother', 'dont write', 'do not write',
  'not really', 'leave it', 'im good', 'i am good',
];

function containsPhrase(normalized: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(normalized);
}

/**
 * What keeps a LEADING affirmative token a real yes rather than the first word of a
 * sales answer.
 *
 * Two shapes only:
 * - an interrogative asking what is coming ("si cuales?", "si que promociones tienen");
 * - the contact being authorised ("si escribeme cuando quieras", "claro mandame las promos").
 *
 * Everything else — "si un ritmo tranquilo", "si 4 personas", "si para diciembre" —
 * answers the SALES question and must leave consent untouched.
 */
// `perm` was unanchored, so it also matched the SALES verb permitir: "si permiten
// mascotas" (a policy question) recorded durable marketing consent. The permission
// sense always carries the noun or a first-person object ("me permites"), and the
// forms that matter most already match on `escrib`, so the narrow shapes are enough.
const CONSENT_CONTACT_CONTINUATION = /escrib|avis|mensaje|contact|mand|envi|permiso|me permit/;
const CONSENT_QUESTION_CONTINUATION =
  /\b(cual|cuales|que|cuando|como|donde|cuanto|cuantos|what|which|when)\b/;

/**
 * Vetoes the contact continuation when the thing being sent is COMMERCIAL.
 *
 * `mand` and `envi` are unanchored, so they match the sales senses of mandar/enviar
 * just as well as the contact sense. Live-verified before this veto existed:
 * "si quiero enviar el anticipo", "dale mandame la cuenta para pagar" and
 * "si me mandas la cotizacion" all classified as `affirm` — recording durable
 * marketing consent from a payment message, and (because a consent-answer turn
 * freezes `lead_score` and clears `isHot`) suppressing the owner alert on the
 * highest-intent turn in the funnel.
 *
 * The split is clean: a real permission continuation names the CHANNEL
 * ("escribeme", "mandame mensajes", "avisame", "mandame las promos"), never money
 * or a quote. So veto on the commercial object rather than narrowing the verbs,
 * which would also drop the legitimate "mandame"/"enviame" forms.
 */
const COMMERCIAL_OBJECT_VETO =
  /pago|pagar|pagos|pague|anticip|deposit|transferenc|consign|cotizac|factur|precio|abono|saldo|comprobante|reserv|\bcuenta\b|\bplata\b|dinero/;

/**
 * The customer says THEY will make the next contact ("claro yo te escribo", "te aviso",
 * "I'll text you"). That is not permission for us to write later, so it is never a
 * yes. Live 2026-11-09 "Claro yo te escribo" read as consent through `escrib`.
 */
const CUSTOMER_WILL_CONTACT =
  /\b(?:yo\s+)?(?:te|le|les)\s+(?:escribo|aviso|confirmo|contacto|marco)\b|\bi(?:'ll|ll| will)\s+(?:text|write|message|contact|let you know)\b/;

/**
 * A message that is only a greeting ("Buenas tardes", "Muy buenos días", "hola qué tal").
 * It opens the customer's turn; the answer usually follows seconds later, so it must
 * neither defer a pending consent ask nor count as the customer moving on from it.
 */
export function isGreetingOnly(text: string): boolean {
  const norm = normalizeAffirmatives(normalize(text));
  return norm.length > 0 && !BARE_COURTESY_YES.has(norm) && stripCourtesyFrame(norm).length === 0;
}

/**
 * Whether the rows stored after a consent ask (oldest first) moved the conversation
 * past it, so a bare yes/no no longer answers it. Any outbound does, except our reply
 * to a greeting-only turn ("Buenas tardes") that asks no new question or repeats the
 * permission question. A reply asking anything else ("¿Les cuento el PRIME?") owns
 * the next "si": counting it as marketing consent is the 2026-10-14 bug.
 * Shared by the webhook (`isConsentAskSuperseded`) and the consent backfill.
 */
export function isAskSupersededBy(later: readonly { direction: 'inbound' | 'outbound'; body: string | null }[]): boolean {
  let inboundRun: (string | null)[] = [];
  // Consecutive outbound rows (photo + text) belong to the same reply turn.
  let greetingTurn = false;
  for (const row of later) {
    if (row.direction === 'inbound') {
      inboundRun.push(row.body);
      continue;
    }
    if (inboundRun.length > 0) {
      greetingTurn = inboundRun.every(body => body !== null && isGreetingOnly(body));
      inboundRun = [];
    }
    const asksSomethingNew = row.body !== null
      && row.body.includes('?')
      && !isFollowupPermissionQuestion(row.body);
    if (!greetingTurn || asksSomethingNew) return true;
  }
  return false;
}

// "escríbanos por aquí", "me avisas", "write me": the customer asks US to write.
const INVITES_CONTACT = /\b(?:escrib(?:e|a|an|eme|ame|anme|enos|anos|annos)|avis(?:e|a|en|ame|eme|enme|anos|enos)|me (?:escribes?|escriben|escriba|avisas?|avisan)|nos (?:escribes?|escriben|avisas?|avisan)|(?:write|text|message) (?:me|us)|let (?:me|us) know)\b/;

const NEWS_OR_CHANNEL = /\b(?:novedades|noticias|fotos?|promo\w*|mensajes?|por (?:aqui|aca|este|whatsapp|wasap)|al whatsapp|news|updates?|photos?|messages?|here|on whatsapp)\b/;
const SALES_QUESTION = /\b(?:cuanto|cuantos|cuanta|cuantas|cual|cuales|donde|como|que (?:hora|dia|fecha|incluye|plan)|how|what|which|where)\b/;
const SALES_DETAIL = /\b(?:fechas?|personas?|cupos?|disponib\w*|horarios?|itinerario|total|valor|vale|tarifas?|si (?:puedo|podemos|se puede|hay|tienen?)|if (?:i|we|there)|dates?|people|availab\w*|schedule|itinerary)\b/;


/**
 * A long reply that opens with a clear yes and then asks us to write: "¡Claro que sí! Con
 * gusto, escríbanos por aquí con novedades y fotos…" (live 2026-12-28 was read as
 * ambiguous, so the customer was asked again). The request must name news, photos or this
 * channel. Any question, sales detail, refusal, promise to write first or commercial object
 * keeps it ambiguous: "sí claro, me avisas cuánto queda para cuatro" is a buying message.
 */
function isLongContactGrant(text: string): boolean {
  const clauses = text.split(/[.!?¡¿,;\n]+/).map(clause => normalizeAffirmatives(normalize(clause))).filter(Boolean);
  const whole = clauses.join(' ');
  if (/[?¿]/.test(text) || SALES_QUESTION.test(whole)) return false;
  if (DECLINE_ANYWHERE.some(phrase => containsPhrase(whole, phrase))) return false;
  if (CUSTOMER_WILL_CONTACT.test(whole) || COMMERCIAL_OBJECT_VETO.test(whole)) return false;
  // Greeting and our name may come first, never a sentence of content.
  const opening = clauses.slice(0, 3).findIndex(clause => AFFIRM.includes(clause));
  if (opening < 0 || clauses.slice(0, opening).some(clause => clause.split(' ').length > 3)) return false;
  return clauses.slice(opening + 1).some(clause => INVITES_CONTACT.test(clause)
    && NEWS_OR_CHANNEL.test(clause) && !SALES_DETAIL.test(clause));
}

export type ConsentDecision = 'affirm' | 'decline' | 'ambiguous';

/**
 * Classifies a reply to a pending consent ask.
 *
 * Only ever called while `followup_subscriptions.status = 'pending'`. Anything that
 * is not an unmistakable yes/no is `ambiguous`, which leaves consent untouched and
 * lets the message flow through the normal sales path.
 *
 * Decline wins ties: "no, gracias" contains an affirm-ish token in some phrasings,
 * and the safe failure mode is to not collect consent.
 */
export function classifyConsentReply(text: string): ConsentDecision {
  // Bare emoji affirmation (thumbs up, check, etc.)
  if (isBareEmojiAffirmation(text)) return 'affirm';

  const norm = normalize(text);
  if (!norm) return 'ambiguous';

  // "sii"/"siii"/"yeaa" are the same answer as "si"/"yes". Normalised before the
  // length test so the elongation cannot push a one-word reply out of the window.
  const normalized = normalizeAffirmatives(norm);

  if (BARE_COURTESY_YES.has(normalized)) return 'affirm';

  // Politeness is not part of the answer, so it is stripped before the ≤6-word test.
  const stripped = stripCourtesyFrame(normalized);

  const words = stripped.split(' ').filter(word => word.length > 0);
  // Long messages are a real conversation turn, not a yes/no answer.
  if (words.length > 6) return isLongContactGrant(text) ? 'affirm' : 'ambiguous';
  if (words.length === 0) return 'ambiguous';

  if (DECLINE.includes(stripped)) return 'decline';
  if (AFFIRM.includes(stripped)) return 'affirm';

  // An unmistakable refusal wins wherever it sits, so "si, pero no quiero
  // mensajes" can never activate marketing consent.
  if (DECLINE_ANYWHERE.some(phrase => containsPhrase(stripped, phrase))) return 'decline';

  // Narrow leading-token fallback for "si, escribeme" / "no gracias igual".
  //
  // A BARE leading negation is deliberately NOT a decline: "no" is usually the
  // verb negation of a sales answer, not a refusal of the permission question.
  // Treating it as one recorded "no tengo fecha", "no todavia", "no se aun" and
  // "no entendi tu pregunta" as refusals — and `declined` never auto-reopens, so
  // those leads could never be asked again. Two-token declines ("no gracias …")
  // still match, and anything genuinely refusing contact is caught above.
  const first = words[0];
  const firstTwo = words.slice(0, 2).join(' ');

  if (DECLINE.includes(firstTwo)) return 'decline';

  if (CUSTOMER_WILL_CONTACT.test(stripped)) return 'ambiguous';

  // How many leading words form a known affirmative: "de acuerdo" (2), "si" (1), or
  // none. The longer prefix wins so the remainder under test is the smallest.
  //
  // BOTH lengths must validate the remainder. A two-word prefix used to short-circuit
  // straight to `affirm`, which routed around the check below entirely: "si claro un
  // ritmo tranquilo" and "de acuerdo para diciembre" recorded marketing consent from a
  // plain sales answer — the exact bug the one-word branch was added to stop.
  const affirmPrefix = words.length >= 2 && AFFIRM.includes(firstTwo)
    ? 2
    : AFFIRM.includes(first) ? 1 : 0;

  if (affirmPrefix > 0) {
    if (words.length === affirmPrefix) return 'affirm';

    // A LEADING affirmative token is not by itself a yes: it is also the first word
    // of a sales answer. Live 2026-09-02 the reply "Si un ritmo tranquilo" — an
    // answer about trip pace — was recorded as marketing consent the customer never
    // gave, because the leading token alone decided it.
    //
    // The continuation is what disambiguates: a real yes either asks WHAT is coming
    // ("si cuales?", "si que promociones tienen") or names the contact being
    // authorised ("si escribeme cuando quieras"). Anything else answers a sales
    // question and must stay ambiguous, leaving consent untouched — including
    // booking intent ("si quiero reservar para el 14"), which is a sales answer and
    // not permission to market (AGENTS.md: a permission answer is not buying
    // behaviour).
    const remainder = words.slice(affirmPrefix).join(' ');
    if (remainder === 'cuando gustes' || remainder === 'cuando quieras') return 'affirm';
    if (AFFIRM.includes(remainder)) return 'affirm';
    if (CONSENT_CONTACT_CONTINUATION.test(remainder) && !COMMERCIAL_OBJECT_VETO.test(remainder)) {
      return 'affirm';
    }
    // The commercial veto applies here too. Without it "si, ¿como pago?" and
    // "si claro, cuanto es el anticipo?" were affirmations: an interrogative about
    // MONEY is the highest-intent sales turn in the funnel, and classifying it as a
    // permission answer both fabricated consent and (because a consent-answer turn
    // freezes `lead_score` and clears `isHot`) suppressed the owner alert.
    if (/[?¿]/.test(text)
      && CONSENT_QUESTION_CONTINUATION.test(remainder)
      && !COMMERCIAL_OBJECT_VETO.test(remainder)) {
      return 'affirm';
    }
    return 'ambiguous';
  }

  return 'ambiguous';
}

/** Names the contact being allowed or refused, never a commercial object. */
const EXPLICIT_CONTACT = /escrib|avis|mensaje|contact|mand|envi|permiso|me permit|\b(?:send|message|messages|write|text me)\b/;

/**
 * Classifies a reply while a consent ask is `pending`.
 *
 * When the ask is still the bot's latest outbound, this is `classifyConsentReply`.
 * Once the bot has sent anything after it (`askSuperseded`), a bare "si"/"ok"/"no"
 * answers THAT newer question — live, a "si" to "¿Quieren que iniciemos la reserva?"
 * was recorded as marketing consent, which froze the score and suppressed the owner
 * handoff on the highest-intent turn. Only a reply that names the contact being
 * allowed or refused ("si, escribeme", "no me escribas") still counts.
 */
export function classifyPendingConsentReply(text: string, askSuperseded: boolean): ConsentDecision {
  const decision = classifyConsentReply(text);
  if (!askSuperseded || decision === 'ambiguous') return decision;
  const norm = normalizeAffirmatives(normalize(text));
  return EXPLICIT_CONTACT.test(norm) && !COMMERCIAL_OBJECT_VETO.test(norm) ? decision : 'ambiguous';
}

/**
 * Exact-match affirmation only — no leading-token fallback.
 *
 * Narrower than `classifyConsentReply` on purpose. That function accepts a leading
 * affirmative plus a permission-shaped continuation ("si escribeme"), which is right
 * when deciding a pending ask but wrong for the duplicate-echo window: the echo
 * window exists only to absorb a double-tapped bare "sí", so anything carrying extra
 * content must fall through as an ordinary turn.
 *
 * Uses the same affirmative normalization as the classifier so "Sii" and "Si" are
 * recognized as the same affirmation.
 */
function isBareAffirmation(text: string): boolean {
  if (isBareEmojiAffirmation(text)) return true;
  const norm = normalize(text);
  if (norm === '') return false;
  const normalized = normalizeAffirmatives(norm);
  return AFFIRM.includes(normalized);
}

/**
 * True when this inbound is the customer repeating the "sí" they just gave, inside
 * `graceSeconds` of consent activating.
 *
 * WhatsApp users double-tap send. Without this, the second identical "Si" is read
 * as a fresh customer-initiated turn and closes the cycle that the first one just
 * opened — leaving the bot promising a follow-up it is no longer authorised to
 * send. Deliberately narrow:
 * - only while the subscription is `active` and only from its `activated_at`;
 * - only for an EXACT bare affirmation: "si quiero reservar el 14" carries intent
 *   and must still close the cycle, even though the consent classifier would read
 *   it as an affirmation;
 * - `graceSeconds <= 0` disables it entirely.
 *
 * It does not weaken the dormancy floor: a recurring template still requires the
 * thread to go silent for `FOLLOWUP_RECURRING_MIN_SILENCE_HOURS`, so a customer who
 * genuinely keeps talking cannot receive one regardless of this window.
 */
export function isDuplicateConsentEcho(
  subscription: { status: string; activated_at: string | null } | null,
  message: string,
  graceSeconds: number,
  now: number = Date.now(),
): boolean {
  if (graceSeconds <= 0) return false;
  if (!subscription || subscription.status !== 'active' || !subscription.activated_at) return false;
  if (!isBareAffirmation(message)) return false;

  const activatedAtMs = parseStoredTimestamp(subscription.activated_at);
  if (Number.isNaN(activatedAtMs)) return false;
  const elapsed = now - activatedAtMs;
  return elapsed >= 0 && elapsed <= graceSeconds * 1_000;
}

const CONTACT_EXIT = String.raw`(?:mas\s+mensajes|recibir(?:\s+mas)?\s+(?:mensajes|avisos|novedades)|que\s+(?:te|les)\s+(?:escriba|escribamos|sigamos\s+escribiendo))`;
/**
 * Phrases that offer the customer a way out of future contact. Rejected, never
 * repaired: the engine must not write copy, so a draft that offers an exit is discarded.
 * Matched against `optOutText()`. Every branch names the exit itself, so ordinary copy
 * ("respondes cuando puedas, no hay afan", "si no quieres perderte la temporada",
 * "responde no mas cuando puedas", "a quick stop") still passes: a false rejection
 * burns one of the three attempts.
 */
const OPT_OUT_OFFER_PATTERN = new RegExp([
  String.raw`\bdejar\s+de\s+recibir\b`,
  String.raw`\bdar(?:te|se|les)?\s+de\s+baja\b`,
  String.raw`\bsi\s+(?:ya\s+)?no\s+(?:quieres|queres|deseas|quieren|prefieres|preferis)\s+${CONTACT_EXIT}`,
  String.raw`\bsi\s+(?:prefieres|preferis|prefieren)\s+no\s+(?:seguir|recibir|que)\b`,
  String.raw`\bsi\s+ya\s+no\s+(?:te|les)\s+interesa\b`,
  String.raw`\bno\s+mas\s+mensajes\b(?!\s+(?:que|de)\b)`,
  String.raw`\b(?:responde|respondes|responda|respondenos|escribe|escribes|escribenos|envia)\s+(?:con\s+)?["']?(?:no(?!\s+(?:mas|te|se|hay|pasa)\b)|baja|stop|salir)["']?(?:\s|$)`,
  String.raw`\bno\s+(?:te|les)\s+(?:escribo|escribimos|volvemos\s+a\s+escribir)\s+mas\b`,
  String.raw`\bdime\s+si\s+(?:paro|prefieres\s+no|dejo\s+de)\b`,
  String.raw`\b(?:unsubscribe|opt\s+out|opt-out)\b`,
  String.raw`\b(?:reply|text|send)\s+["']?stop\b`,
  String.raw`\bif\s+you(?:'d|\s+would)?\s+(?:rather\s+not|prefer\s+not\s+to|don'?t\s+want\s+to)\s+(?:hear|receive|get)\b`,
].join('|'));

/**
 * A team action claimed as already running ("el 9 de enero quedó en validación con el
 * equipo") when nothing is. The consent ask never runs in POST-CTA, so the claim is
 * always invented there. Narrow on purpose: a future-tense fact ("el equipo confirma el
 * cupo cuando elijas fecha") passes, and a false rejection burns a bounded attempt.
 */
const IN_PROGRESS_CLAIM = new RegExp([
  String.raw`\b(?:quedo|queda|esta|estan|sigue|siguen)\s+en\s+(?:validacion|revision|confirmacion)\b`,
  String.raw`\b(?:estamos|esta|estan|seguimos|sigue)\s+(?:validando|revisando|confirmando|apartando|reservando)\b`,
  String.raw`\bya\s+(?:esta|estan|quedo|quedaron|te\s+lo\s+tengo|lo\s+tengo)\s+(?:apartad[oa]s?|reservad[oa]s?|separad[oa]s?|bloquead[oa]s?)\b`,
  String.raw`\b(?:is|are)\s+(?:being\s+)?(?:validated|confirmed|reserved|held)\s+(?:by|with)\s+the\s+team\b`,
  String.raw`\b(?:we\s+are|we'?re)\s+(?:validating|confirming|holding|reserving)\b`,
  String.raw`\b(?:is|are)\s+already\s+(?:on\s+hold|reserved|held|booked)\b`,
].join('|'));

/**
 * `normalize()` folds only ASCII punctuation, and drafts often carry curly quotes
 * ("If you’d rather not", "Reply “STOP”"). Folded here only: the shared `normalize()`
 * also feeds the yes/no classifier, which must not change.
 */
function optOutText(text: string): string {
  return normalize(text.replace(/[’‘]/g, "'").replace(/[“”«»]/g, '"'));
}

export interface ConsentAskValidation {
  ok: boolean;
  /** Marker-stripped text, present only when `ok` is true. */
  text?: string;
  reason?: string;
  /** True if marker was omitted but draft was accepted as explicit permission question. */
  markerlessAccepted?: boolean;
}

/**
 * Second-person object pronouns, singular AND plural/formal.
 *
 * The plural forms are load-bearing, not decoration: for a group the model correctly
 * writes "¿les sirve que les escriba…?" / "¿les puedo escribir…?", and a singular-only
 * pattern set rejected every one of those. Measured with
 * `npm run measure:consent`: the qualified-group context was the worst performer
 * precisely because of this gap.
 */
const YOU = '(?:te|le|les|os)';

/**
 * Asking-for-permission frames. Deliberately excludes offer frames ("would you
 * like…", "te interesa…"): those introduce a product, not a request to write later.
 */
const PERMISSION_FRAME = [
  // Spanish
  new RegExp(`\\b${YOU}\\s+puedo\\b`), /\bpuedo\b/, /\bpodria\b/,
  new RegExp(`\\b${YOU}\\s+(?:parece|sirve|molesta)\\b`),
  /\bme\s+permit(?:es|en)\b/, /\bautoriza(?:s|n)?\b/, /\besta\s+bien\s+si\b/,
  /\bme\s+deja(?:s|n)\b/,
  // English
  /\bcan\s+i\b/, /\bmay\s+i\b/, /\bis\s+it\s+ok(?:ay)?\s+(?:if|to)\b/,
  /\b(?:would|do)\s+you\s+mind\b/, /\bare\s+you\s+ok(?:ay)?\s+with\b/,
];

/**
 * The thing being permitted must be FUTURE CONTACT, not a sales artefact.
 *
 * Spanish entries are stems so they cover the conjugations the model actually uses
 * ("escriba", "escribirles", "avisarles"). `send you` rather than a bare `send` is
 * what separates "can i send you updates" (a permission ask) from "can i send the
 * itinerary" (a sales turn).
 */
const CONTACT_OBJECT = [
  // Spanish
  /\bescrib/, /\bavis/, /contact/, /\bmensaje/, /\bcomunic/,
  new RegExp(`\\bmandar${YOU}\\b`), new RegExp(`\\b${YOU}\\s+mando\\b`),
  // English
  /\bmessag/, /\bwrit/, /\breach\s+out\b/, /\bsend\s+you\b/, /\btext\s+you\b/, /\bemail/,
];

/**
 * Sales artefacts. Their presence means "escribir" is delivering a sales document,
 * not asking to make contact later, so a tag question must not rescue them.
 */
const SALES_DELIVERABLE = /\b(?:total|precio|valor|cotizaci|itinerario|factura|comprobante|anticipo|link|cupo|disponibilidad|reserva|pago|deposito)/;

/**
 * Splits the draft into the sentence carrying the question and everything before it.
 *
 * Scoping to the question — rather than testing the whole draft — is the safety
 * property. "Te escribo el itinerario mañana, ¿cuántos van a viajar?" contains
 * permission-shaped words but its QUESTION is a sales question; a whole-draft match
 * accepted it, burned the single free-form message the 24h window allows, and let a
 * bare "sí" to that sales question activate marketing consent.
 *
 * Callers guarantee exactly one `?`.
 */
function splitAtQuestion(text: string): { setup: string; question: string } {
  const end = text.indexOf('?');
  if (end < 0) return { setup: '', question: '' };
  const head = text.slice(0, end);
  const start = Math.max(
    head.lastIndexOf('.'),
    head.lastIndexOf('!'),
    head.lastIndexOf('\n'),
    head.lastIndexOf('¿'),
  );
  return { setup: head.slice(0, start + 1), question: head.slice(start + 1) };
}

/**
 * True when the draft is an explicit request for permission to make future contact.
 *
 * The question sentence must ALWAYS carry a permission frame — that is what keeps a
 * sales question ("¿cuántos van a viajar?") from ever qualifying, no matter what the
 * rest of the draft says. What the contact object is allowed to do is move:
 *
 * - (A) self-contained: "¿Te puedo escribir más adelante?" — both signals in the question.
 * - (B) tag question: "…quería saber si te puedo escribir más adelante por aquí. ¿Te parece?"
 *   The question is a permission tag and the contact object sits in the setup.
 *
 * (B) exists because it is the phrasing §PERMISO-SEGUIMIENTO actively asks for (a
 * close answerable with a bare "sí"), and requiring both signals in the question
 * rejected it — measured at 33% deliverable on the real production context with
 * `npm run measure:consent`. It is bounded by the frame requirement above plus the
 * sales-deliverable exclusion, so "Te puedo escribir el total mañana. ¿Te parece?"
 * stays rejected.
 *
 * Unanchored on purpose: WhatsApp drafts routinely omit the opening `¿`.
 */
function isExplicitPermissionQuestion(text: string): boolean {
  const { setup, question } = splitAtQuestion(text);
  const q = normalize(question);
  if (!q) return false;
  // Non-negotiable: the thing being asked must be permission, never trip details.
  if (!PERMISSION_FRAME.some(p => p.test(q))) return false;

  // The sales-deliverable exclusion applies to whichever segment carries the contact
  // object — that segment IS the permission subject. Guarding only the tag-question
  // branch made the same sentence pass or fail depending on punctuation:
  // "¿Te puedo escribir el total mañana?" was accepted while
  // "Te puedo escribir el total mañana. ¿Te parece?" was rejected.
  if (CONTACT_OBJECT.some(p => p.test(q))) return !SALES_DELIVERABLE.test(q);

  const s = normalize(setup);
  if (!s || SALES_DELIVERABLE.test(s)) return false;
  return PERMISSION_FRAME.some(p => p.test(s)) && CONTACT_OBJECT.some(p => p.test(s));
}

/**
 * True when one of our earlier messages was a request to write later (a consent ask),
 * not a sales question. Same matcher as the ask validator, applied to the first `?`.
 */
export function isFollowupPermissionQuestion(text: string): boolean {
  if (!text.includes('?')) return false;
  // Older asks ("¿Te gustaría que te avise cuando haya novedades?") predate the current
  // permission frames; matched here only, inside the question sentence, never widened
  // in the ask validator. No "cuente": "¿te gustaría que te cuente el PRIME?" is sales.
  return isExplicitPermissionQuestion(text)
    || LEGACY_FOLLOWUP_ASK.test(normalize(splitAtQuestion(text).question));
}

/**
 * The bot offered on its own to write later ("¿Quieres que te avise por acá cuando salgan
 * las de junio?"), outside a tracked ask. Live 2026-12-25 the customer said "Si por favor",
 * nothing was recorded, and the next day the bot asked for the same permission again. The
 * team's answer about a date or a spot is not marketing, and an A/B question has no plain yes.
 */
export function isFollowupOffer(text: string): boolean {
  const end = text.lastIndexOf('?');
  if (end < 0) return false;
  const head = text.slice(0, end);
  const question = normalize(head.slice(Math.max(...['.', '!', '\n', '¿'].map(mark => head.lastIndexOf(mark))) + 1));
  if (SALES_DELIVERABLE.test(question) || /\b(?:equipo|confirm\w*|respuesta|valid\w*|team|spot|o|or)\b/.test(question)) return false;
  return /\b(?:te|le|les) (?:puedo )?(?:escrib\w+|avis\w+|contact\w+)\b.*\b(?:mas adelante|novedades|cuando (?:salg|sal|hay|abr|publi|se publi)\w*)/.test(question)
    || /\b(?:i|we) (?:can )?(?:write|text|message|let) you\b.*\b(?:later|news|updates|when (?:the )?\w+ (?:dates|trips)|come out|published)\b/.test(question);
}

/**
 * A generic permission to send news does not cover promotional plan photos. Callers
 * pass a draft `validateConsentAsk` already accepted as a permission ask, so this only
 * checks that its closing sentence (the one holding the `?`) offers the brand's plan
 * photos: "Si te sirve, ¿te escribo con novedades y fotos de los planes de <marca>?".
 */
export function offersPlanPhotos(text: string, brand: string): boolean {
  const end = text.indexOf('?');
  if (end < 0 || !brand) return false;
  const head = text.slice(0, end);
  const sentence = normalize(head.slice(Math.max(head.lastIndexOf('.'), head.lastIndexOf('!'), head.lastIndexOf('\n')) + 1));
  return normalize(text).includes(normalize(brand))
    && /\b(?:fotos?|imagenes|photos?|pictures?|images?)\b/.test(sentence)
    && /\b(?:planes?|plan|plans|tours?|experiencias?|experiences?|salidas?|trips?)\b/.test(sentence)
    && /\b(?:escrib|avis|envi|mand|compart|send|share|messag|writ|text)/.test(sentence)
    && !/\b(?:no|not|never|stop|dejar|sin|without)\b/.test(sentence);
}

const LEGACY_FOLLOWUP_ASK = /\b(?:te gustaria|quieres) que te (?:avise|escriba|contacte)\b/;

/**
 * Validates an LLM-authored consent ask. The engine may only accept-and-strip or
 * reject: rewriting or appending copy would violate the "LLM owns reply text"
 * invariant, so a malformed draft is discarded rather than repaired.
 *
 * Fallback: if the marker is missing but the text is an explicit permission question
 * with valid structure, it is accepted without the marker. This prevents leads from
 * becoming permanently blocked when the LLM omits the internal marker due to prompt
 * variance, while preserving safety (no sales copy, exactly one question, no amounts).
 */
export function validateConsentAsk(reply: string): ConsentAskValidation {
  const raw = reply.trim();
  const hasMarker = raw.includes(CONSENT_ASK_MARKER);

  const text = hasMarker
    ? raw.split(CONSENT_ASK_MARKER).join('').trim()
    : raw;

  if (text.length < 20) return { ok: false, reason: 'too_short' };
  if (text.length > 900) return { ok: false, reason: 'too_long' };

  const questionCount = (text.match(/\?/g) ?? []).length;
  if (questionCount === 0) return { ok: false, reason: 'no_question' };
  if (questionCount > 1) return { ok: false, reason: 'multiple_questions' };

  // The ask must not smuggle the sales pitch back in.
  if (/\$\s?\d|\b\d{1,3}[.,]\d{3}\b/.test(text)) return { ok: false, reason: 'contains_amount' };
  if (/\bhttps?:\/\//i.test(text)) return { ok: false, reason: 'contains_link' };
  // Only the consent marker is stripped, so any OTHER internal marker left in the
  // draft would be delivered verbatim to the customer.
  if (text.includes('[[')) return { ok: false, reason: 'residual_marker' };
  // The turn signal is no longer bracketed, so the check above cannot catch it.
  if (INTERNAL_ECHO_PATTERN.test(text)) return { ok: false, reason: 'internal_echo' };
  // Sales policy: the ask never offers an exit from future contact. A refusal is
  // only honoured when the customer writes it unprompted (opt-out path).
  if (OPT_OUT_OFFER_PATTERN.test(optOutText(text))) return { ok: false, reason: 'opt_out_offer' };
  if (IN_PROGRESS_CLAIM.test(optOutText(text))) return { ok: false, reason: 'in_progress_claim' };

  // The marker stays the contract. Accepting a markerless draft is a bounded
  // fallback for prompt variance, and only when the draft's own question is an
  // unmistakable request for permission to write later.
  if (!hasMarker && !isExplicitPermissionQuestion(text)) {
    return { ok: false, reason: 'marker_missing' };
  }

  return { ok: true, text, markerlessAccepted: !hasMarker };
}

/**
 * `c1`, `c2`, … — one key per consent-ask SESSION, so a customer who opted out and
 * later returned can be asked again without colliding with the first ask.
 *
 * Takes the session number directly (`followup_subscriptions.consent_session`,
 * which starts at 1). It deliberately does NOT add one: deriving the key from a
 * COUNT of previous asks made a cycle that burned its bounded attempts keep the
 * same key forever, so the customer could never be asked again.
 */
export function consentCycleKey(consentSession: number): string {
  return `c${Math.max(1, Math.floor(consentSession))}`;
}

/** `c1-r1`, `c2-r1`, … — scoped by consent session, never a calendar key. */
export function recurringCycleKey(sendsSoFar: number, consentCycle: number = 1): string {
  return `c${Math.max(1, consentCycle)}-r${sendsSoFar + 1}`;
}

/**
 * Adds whole months, clamping to the last valid day so Jan 31 + 1 month lands on
 * Feb 28/29 instead of rolling into March.
 */
export function addMonthsClamped(from: Date, months: number): Date {
  const targetMonth = from.getUTCMonth() + months;
  const candidate = new Date(Date.UTC(
    from.getUTCFullYear(), targetMonth, 1,
    from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds(),
  ));
  const daysInTargetMonth = new Date(Date.UTC(
    candidate.getUTCFullYear(), candidate.getUTCMonth() + 1, 0,
  )).getUTCDate();
  candidate.setUTCDate(Math.min(from.getUTCDate(), daysInTargetMonth));
  return candidate;
}
