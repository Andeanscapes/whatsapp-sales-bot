import type { Repositories } from '../db/repositories/index.js';
import { logger } from '../config/logger.js';
import { normalizeText } from './language-service.js';
import { consultsOwnPerson, isPersonRequest, offersPerson } from './person-request.js';
import type { FallbackReplies, Skills } from './skill-loader.js';
import type { LeadPain } from '../db/repositories/types.js';
import type { MergedQualification } from './types.js';
import {
  isCorrectionMessage,
  declinesDate,
  isQualificationComplete,
  nextQualificationQuestion,
  getLastAssistantQuestion,
  isPlanBrochureRequest,
  detectSite,
} from './qualification-engine.js';
import { getActiveExperience, getCommonQuestions, type ActiveExperience } from './product-registry.js';

export { isCorrectionMessage, getLastAssistantQuestion };

function colombiaHour(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bogota',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hourPart = parts.find(p => p.type === 'hour');
  return hourPart ? parseInt(hourPart.value, 10) : 0;
}

type ColombiaBusinessHoursPeriod = 'business' | 'night' | 'morning';

function colombiaBusinessHoursPeriod(now: Date = new Date()): ColombiaBusinessHoursPeriod {
  const hour = colombiaHour(now);
  if (hour >= 20) return 'night';
  if (hour < 9) return 'morning';
  return 'business';
}

function isAfterColombiaBusinessHours(now: Date = new Date()): boolean {
  return colombiaBusinessHoursPeriod(now) !== 'business';
}

export function afterHoursReply(normal: string, afterHours: string, now: Date = new Date()): string {
  return isAfterColombiaBusinessHours(now) && afterHours ? afterHours : normal;
}

export function colombiaTimeAwareReply(normal: string, night: string, morning: string, now: Date = new Date()): string {
  const period = colombiaBusinessHoursPeriod(now);
  if (period === 'night' && night) return night;
  if (period === 'morning' && morning) return morning;
  return normal;
}

const HANDOFF_PHRASE_REGEX = /(dame unos minuticos[^.]*equipo de reservas[^.]*\.?)|(give me a few minutes[^.]*reservations team[^.]*\.?)/i;
const HANDOFF_PHRASE_GLOBAL_REGEX = /(dame unos minuticos[^.]*equipo de reservas[^.]*\.?)|(give me a few minutes[^.]*reservations team[^.]*\.?)/gi;

export function hasActionableUserQuestion(text: string): boolean {
  const norm = normalizeText(text);
  return /(como se reserva|reserva\b|reservar|itinerario|a que hora|hora debo llegar|hora de llegada|llegar|agenda|cronograma|que incluye|donde deberiamos llegar|como se llega|como llego|se puede hacer en 1 dia|one day|puede ser un solo dia|solo 1 dia|que hay que llevar|que ropa|que llevar|que me pongo|hace frio|clima|cuantas horas|duracion|duracion del tour|en que consiste|como es la experiencia|cuentame del plan|cuentame mas|explicame bien|detallame|quiero saber mas|mas info|mas informacion|que mas incluye|que no incluye|que esta incluido|distancias|cuanto tiempo|kilometros|cuanto dura|cuantas horas son|es lejos|es peligroso|es seguro|ninos|niños|edad minima|cuantos años|pueden ir niños|puede ir un adulto mayor|tercera edad|what to bring|how long|duration|what does it include|tell me more|more info|what else|is it safe|kids|children|minimum age|how far|weather|cold|what to wear|what should i wear|what to pack|how many hours|is it far|how far is it|elderly|senior)/i.test(norm);
}

export function asksItinerary(text: string): boolean {
  const norm = normalizeText(text);
  return /(itinerario|a que hora|hora debo llegar|hora de llegada|como seria|como es el itinerario|no me dijiste|agenda|cronograma|como es el plan|como es el dia|como se desarrolla|como transcurre|como va el dia|en que orden|que hacemos primero|que hacemos despues|que sigue despues|schedule|day plan|how the day goes|what happens first|what'?s next|order of activities|breakdown|step by step|paso a paso|recorrido|como es el recorrido|que hay despues de la mina|que actividades hay)/i.test(norm);
}

export function isGenericConversionReply(reply: string): boolean {
  const norm = normalizeText(reply);
  return /me alegra que estes bien|quieres que revisemos disponibilidad|te gustaria reservar|que te parece|glad you(?:'re|\s+are) comfortable|would you like (?:us|me) to check|shall we (?:check|book)/.test(norm);
}

export function isUserConfusedOrRepeating(text: string): boolean {
  const norm = normalizeText(text);
  return /^\s*\??\s*$/i.test(norm) || /\b(que pasa|what|no entiendo|expl[ií]cate|repite|again|no me dijiste|perdon|perd[oó]n|no te entend[ií]|como as[ií]|que dijiste|qu[eé] dices|como|come again|pardon|i don'?t follow|i don'?t understand|i'?m lost|i'?m confused|no capt[eé]|no pill[eé]|no cog[ií]|me perd[ií]|me confund[ií]|no me quedo claro|no me qued[oó] claro)\b/i.test(norm);
}

export function isTruncatedReply(reply: string): boolean {
  const trimmed = reply.trim();
  return trimmed.endsWith('Desde') || trimmed.endsWith('desde')
    || trimmed.endsWith('para') || trimmed.endsWith('en el')
    || trimmed.endsWith('la') || trimmed.endsWith('un')
    || (trimmed.split(' ').length <= 2 && trimmed.length > 0 && !/[.!?]$/.test(trimmed));
}

// Live 2026-12 "Gracias por la info. ¿Qué fechas hay en enero?", "¿es mucho camino?" and "si
// no llego a las 9" closed the chat with the Instagram farewell. These words end a
// conversation only when they are the whole message.
const WEAK_CLOSE = String.raw`(?:gracias por la info|thank you for the info|es mucho|too much|suficiente|basta|no llego|no me da)`;
const CLOSE_FILLER = String.raw`(?:ok|okay|listo|bueno|muchas|muy|amable|gracias|thanks|thank you|perfecto|entiendo|vale|hola|por ahora|con eso|ya|uy|no|pues|para mi|for me|para nosotros|that s|it s|eso)`;
const WEAK_CLOSE_ONLY = new RegExp(String.raw`^(?:${CLOSE_FILLER}\s+)*${WEAK_CLOSE}(?:\s+${CLOSE_FILLER})*$`);

export function isSoftCloseMessage(text: string): boolean {
  const norm = normalizeText(text);
  if (WEAK_CLOSE_ONLY.test(norm.trim())) return true;
  return /\b(no gracias|por ahora no|no me interesa|dejemoslo|dejemoslo ahi|en otro momento|otra oportunidad|muy caro|esta caro|algo caro|me parece caro|se sale del presupuesto|no me alcanza|fuera de presupuesto|no tengo presupuesto|costoso|caro|por el momento no|lo dejamos ahi|no por ahora|lo voy a pensar|mejor no|paso por ahora|lo dejo ahi|no es para mi|no es lo que busco|no me convence|no es lo que esperaba|muy costoso|carisimo|cuesta mucho|se me va de presupuesto|no tengo esa plata|luego te contacto|luego te escribo|not now|not interested|too expensive|out of budget|not in my budget|for now no|not for me|not what i expected|i'?ll pass|i'?ll think about it|over budget|can'?t afford|i'?ll skip|i have to decline|no thanks anyway|thanks anyway|gracias de todos modos|gracias igual|gracias de todas formas|no quiero seguir|no quiero continuar|dejemoslo hasta a[hií]|no sigamos|no quiero m[aá]s|no insistas?|dej[aá]moslo as[ií]|lo dejamos hasta a[hií]|no quiero saber m[aá]s|para ya|don'?t want to continue|let'?s stop here|i'?d rather not|stop here please|no more please|quiero pausar|pausemos|pausar|want to pause|i want to pause|let'?s pause|take a pause|hold off|put this on hold|on hold)\b/i.test(norm);
}

/**
 * Cost or budget wording only. Plan references ("el otro plan", "otra opción") and
 * a neutral "presupuesto" question are plan/price questions, not objections: matching
 * them would replace the plan-switch card and the price-given cue.
 */
export function isPriceObjectionMessage(text: string): boolean {
  const norm = normalizeText(text);
  // "El costo es elevado" (live 2026-12-14) went to the permission ask with no lighter option.
  if (/\b(?:costo|precio|valor)\w*\b(?:\s+\w+){0,2}\s+(?:es |esta |me parece |muy |un poco |algo )*(?:elevad[oa]|alt[oa]|fuerte|pesad[oa])\b/.test(norm)) return true;
  return /\b(?:caro|costoso|costosa|carisimo|expensive|pricey|steep|too much|over budget|out of budget|cuesta mucho|es mucho|se sale del presupuesto|se me va de presupuesto|fuera de presupuesto|fuera de mi presupuesto|no me alcanza|no tengo presupuesto|no me da el presupuesto|mas barato|mas barata|mas economico|mas economica|mas basico|mas basica|cheaper|planes? mas (?:sencillos?|simples?))\b/i.test(norm);
}

/**
 * "Lo voy a pensar" after a quote is deliberation, not a refusal: the LLM answers it
 * with the §FASE 4 question. Explicit declines still soft-close (checked separately).
 */
export function isDeliberationMessage(text: string): boolean {
  const norm = normalizeText(text);
  return /\b(?:lo voy a pensar|voy a pensarlo|lo pienso|lo estoy pensando)\b/i.test(norm);
}

const TRANSPORT_WORD = '(?:transporte|traslado|4x4|puerta a puerta|conductor|chofer|transport|transfer|pickup|driver)';
const COST_WORD = '(?:caro|cara|costoso|costosa|carisimo|pesa|expensive|too much|cuesta mucho|mas barato|mas economico|cheaper)';
const TRANSPORT_COST = new RegExp(`\\b${COST_WORD}\\b.{0,50}\\b${TRANSPORT_WORD}\\b|\\b${TRANSPORT_WORD}\\b.{0,50}\\b${COST_WORD}\\b`);
// "es caro, ¿incluye transporte?" objects to the plan and asks what it covers.
const TRANSPORT_INCLUSION_QUESTION = new RegExp(`\\b(?:incluye|incluyen|incluido|incluida|viene con|trae|includes?|included)\\b.{0,20}\\b${TRANSPORT_WORD}\\b`);
// The negation must sit on the cost word: "no es caro", "no esta tan costoso". A loose
// window also swallowed the hesitation opener "no se, el transporte es muy caro"
// (normalizeText drops the comma), routing a transport objection back to a downsell.
const NEGATED_COST = new RegExp(`\\b(?:no|not|isn t|isnt)\\s+(?:(?:es|esta|sale|parece|me parece|is)\\s+)?(?:(?:tan|muy|so|that)\\s+)?${COST_WORD}\\b`);

/**
 * The price objection is about the transport ("costoso, en particular el transporte"):
 * a cost word sits next to a transport word. Only meaningful alongside
 * isPriceObjectionMessage; on its own a transport mention is a logistics question.
 */
export function isTransportObjectionMessage(text: string): boolean {
  const norm = normalizeText(text);
  return norm.split(/[.!?;\n]|\b(?:pero|but)\b/).some(clause =>
    TRANSPORT_COST.test(clause) && !TRANSPORT_INCLUSION_QUESTION.test(clause) && !NEGATED_COST.test(clause));
}

/** Phrases that explicitly end the sale, even when accompanied by a price objection. */
export function isExplicitSalesDecline(text: string): boolean {
  const norm = normalizeText(text);
  return /\b(?:no gracias|gracias igual|gracias de todos modos|en otro momento|otra oportunidad|por ahora no|no me interesa|mejor no|no quiero seguir|no quiero continuar|no sigamos|dejemoslo|lo dejamos ahi|lo dejo ahi|i'?ll pass|no thanks|not interested|not now|let'?s stop)\b/i.test(norm);
}

const NEGATIVE_PHRASE = /\b(?:no me interesa|no nos interesa|no gracias|no quiero|no queremos|mejor no|no me llama|not interested|no thanks|don'?t want)\b/;
const TARGETED_ITEM = /\b(?:cabalgatas?|caballos?|segunda mina|pasadia|basic|core|prime|transporte|traslado|4x4|hospedaje|esa fecha|ese dia|esa salida|ese fin de semana|esas fechas|(?:en|para) (?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)|el \d{1,2}(?: de \w+)?|horse ?(?:back|riding)|second mine|day trip|transport|that date|that day|those dates)\b/;
// The whole trip, also as "ya no vamos a ir": a date named in that sentence is not a preference.
const WHOLE_OFFER = /\b(?:tour|experiencia|viaje|nada|ninguno|ninguna|todo|trip|experience|anything|nothing)\b|\bya no (?:vamos|voy|podemos|puedo)?\s?(?:a )?(?:ir|viajar)\b|\bno (?:vamos|voy) a (?:ir|viajar)\b|\bnot going\b/;

/**
 * A negative aimed at one plan feature, plan, date or add-on ("la cabalgata no me
 * interesa", "no gracias, esa fecha no") is a preference the LLM answers with another
 * plan or date. Only a decline of the whole offer soft-closes.
 */
export function isTargetedNegative(text: string): boolean {
  const norm = normalizeText(text);
  return NEGATIVE_PHRASE.test(norm) && TARGETED_ITEM.test(norm) && !WHOLE_OFFER.test(norm);
}

/**
 * A customer postponing the decision after a quote ("te confirmo en la tarde",
 * "lo reviso con mi pareja y te aviso"). Not a decline: the lead is still in the chat.
 */
// When the customer will come back: a time word, or "cuando lo decidamos".
const DEFERRAL_LATER = String.raw`(?:luego|despues|mas tarde|manana|pasado manana|ahorita|en un rato|en la tarde|en la noche|en la manana|en estos dias|esta semana|la otra semana|el fin de semana|proximamente|pronto|cuando (?:sepa|sepamos|decida|decidamos|lo hable|lo hablemos|tenga|tengamos|confirme|confirmemos|pueda|podamos))`;
const LATER_EN = String.raw`(?:later|tomorrow|tonight|soon|this week|next week)`;
// A promise to come back, never a verb that introduces information: "te confirmo que somos
// 4", "te cuento que…" and "Hola, te escribo porque…" carry content and are not postponements.
const DEFERRAL_ES = new RegExp(String.raw`\b(?:te|le|les) (?:confirmo|confirmamos|aviso|avisamos|informo|informamos|escribo|escribimos|cuento|contamos)(?:\s+${DEFERRAL_LATER}\b|\s*$)|\b${DEFERRAL_LATER} (?:te|le|les) (?:escribo|contacto|confirmo|aviso|informo|cuento)\b`);
const DEFERRAL_EN = new RegExp(String.raw`\b(?:i'?ll|i ll|we'?ll|we ll|will) (?:let you know|get back to you)\b|\b(?:i'?ll|i ll|we'?ll|we ll|will) (?:confirm|text you|write you)(?:\s+${LATER_EN}\b|\s*$)`);

/** The customer will check their own calendar, not asking us to check availability. */
export function isDateReviewPause(text: string): boolean {
  const norm = normalizeText(text);
  return /^(?:(?:listo|ok|gracias|bueno) )?(?:reviso|revisamos|voy a revisar|vamos a revisar) (?:(?:la|las) )?fechas? y (?:te|le|les) (?:busco|buscamos|aviso|avisamos|escribo|escribimos|confirmo|confirmamos)(?: de nuevo| otra vez| luego| despues)?$/.test(norm)
    || /^(?:i ll|we ll|i will|we will|ill) check (?:the |my |our )?dates? and (?:get back to you|let you know)$/.test(norm);
}

export function isPostQuoteDeferral(text: string): boolean {
  const norm = normalizeText(text).trim();
  if (isExplicitSalesDecline(text)) return false;
  return isDateReviewPause(text) || isPartnerConsultPause(text) || DEFERRAL_ES.test(norm) || DEFERRAL_EN.test(norm);
}

/** The customer asks the team to call them ("llámame", "me pueden llamar", "call me"). */
export function isCallRequest(text: string): boolean {
  const norm = normalizeText(text);
  // "me llaman"/"me llamas" only as a request ("¿me llaman mañana?"); "las minas me llaman la
  // atención" is not one.
  // Live 2026-12-14 "puedo comunicarme con un humano?" and "Quedo atenta para una llamada"
  // paged nobody while the bot pushed the plan question twice. "llamada" counts only as
  // something the customer waits for, never "¿hay señal para llamadas?".
  return /\b(?:llamame|llamenme|llamanos|me (?:pueden|puedes|podrian|podrias|puede) llamar|que me llamen|prefiero (?:una )?llamada|call me|give me a call|can you call|could you call)\b/.test(norm)
    || isPersonRequest(text)
    || /\b(?:atent[oa]s?|espero|esperamos|pendiente) (?:a |de )?(?:para )?(?:una|la|su|tu) llamada\b/.test(norm)
    || /\bme (?:llaman|llamas)(?:\s+(?:por favor|porfa|manana|hoy|luego|despues|mas tarde|al|a este))?\s*$/.test(norm);
}

/** "Sí" to the bot's own offer to bring a person into the chat. */
export function acceptsPersonOffer(message: string, lastAssistantQuestion: string | null): boolean {
  return lastAssistantQuestion != null
    && normalizeText(message).split(' ').length <= 4
    && SHORT_BOOKING_AFFIRMATION.test(normalizeText(message))
    && offersPerson(lastAssistantQuestion);
}

/**
 * Getting there is the friction: the single public bus leaves Bogotá after the plan
 * starts (Dec 2026: both confirmed bookings bought the arrival night for this reason).
 */
const ARRIVAL_FRICTION = /\b(?:bus|buses|buseta|flota|terminal|transporte publico|madrug\w*|muy temprano|otra opcion para llegar|otra forma de llegar|como (?:se )?llega|como llego|como llegamos|como podemos llegar|sale desde bogota|salida desde bogota|desde bogota|viaje largo|me queda lejos|nos queda lejos|se nos dificulta el horario|se le dificulta (?:un poco )?el horario|public transport|by bus|the bus|how do (?:i|we) get there|too early|long drive)\b/;

export function isArrivalFriction(text: string): boolean {
  return ARRIVAL_FRICTION.test(normalizeText(text));
}

/** "¿Cómo sería el plan de 3 días 2 noches?": wants an extra night, not a different plan. */
export function isExtraNightRequest(text: string): boolean {
  return /\b(?:3|tres) dias\b|\b(?:2|dos) noches\b|\b3d\s*\/?\s*2n\b|\b(?:3|three) days\b|\b(?:2|two) nights\b|\bnoche (?:extra|mas|adicional)\b|\bextra night\b/.test(normalizeText(text));
}

function namesAlias(norm: string, aliases: readonly string[]): boolean {
  return aliases.some(alias => {
    const needle = normalizeText(alias);
    return needle.length > 0 && norm.includes(needle);
  });
}

// Our question offers the add-on itself ("¿Te la sumo?", "shall I add it?"): only then does a
// bare yes accept it. A yes to "¿Les reviso cupo para el 9?" in the same message does not.
const ADDON_OFFER_QUESTION = /\b(?:te|se|les) (?:la|lo) (?:sumo|agrego|incluyo|dejo|anoto)\b|\b(?:la|lo) (?:quieres|quieren|sumamos|agregamos|incluimos)\b|\b(?:sumamos|agregamos|incluimos|anotamos)\b|\bshall i add\b|\b(?:add|include) it\b|\bwant (?:it|me to add)\b/;

/** The last question sentence of a bot message (text after the last opening "¿", or the last "?" sentence). */
function lastQuestionSentence(text: string): string | null {
  const end = text.lastIndexOf('?');
  if (end < 0) return null;
  const head = text.slice(0, end + 1);
  const start = Math.max(head.lastIndexOf('¿'), head.lastIndexOf('.', end - 1), head.lastIndexOf('\n'), head.lastIndexOf('!'));
  return head.slice(start + 1).trim();
}

const ADDON_ACCEPT = /\b(?:si|claro|dale|listo|perfecto|quiero|queremos|agrega\w*|suma\w*|incluye\w*|tomamos|tomo|me interesa|nos interesa|de una|hagamosle|yes|add|include|we'?ll take|sounds good)\b/;
const ADDON_DECLINE = /\b(?:no (?:quiero|queremos|necesito|necesitamos|hace falta|gracias)|sin la noche|mejor no|no la|without|no thanks|don'?t need)\b/;

/**
 * The customer accepts (true) or declines (false) a catalog add-on, or says nothing
 * about it (null). Naming it with intent counts ("sí, agreguemos la noche de llegada");
 * so does a bare yes to our own question that named it.
 */
export function addonDecision(text: string, aliases: readonly string[], lastAssistantText: string | null): boolean | null {
  if (aliases.length === 0) return null;
  const norm = normalizeText(text);
  const named = namesAlias(norm, aliases);
  // A bare yes answers our last QUESTION: it accepts only when that question offers the add-on.
  const question = lastAssistantText ? lastQuestionSentence(lastAssistantText) : null;
  const questionNorm = question ? normalizeText(question) : '';
  const offeredLast = question != null && lastAssistantText != null
    && namesAlias(normalizeText(lastAssistantText), aliases)
    && (namesAlias(questionNorm, aliases) || ADDON_OFFER_QUESTION.test(questionNorm));
  if (!named && !offeredLast) return null;
  if (ADDON_DECLINE.test(norm)) return named || offeredLast ? false : null;
  if (named && ADDON_ACCEPT.test(norm) && !/[?¿]/.test(text)) return true;
  if (!named && offeredLast && SHORT_BOOKING_AFFIRMATION.test(norm) && !/[?¿]/.test(text)) return true;
  return null;
}

/** The customer names a catalog add-on (to explain it does not apply to their plan). */
export function namesAddon(text: string, aliases: readonly string[]): boolean {
  return namesAlias(normalizeText(text), aliases);
}

export function isNonSalesInquiry(text: string): boolean {
  return /\b(?:vacantes?|empleo|trabajo|hoja\s+de\s+vida|curr[ií]culum|curriculum|ingeniero\s+de\s+minas|job\s+opening|job\s+application|resume|hiring)\b/i.test(text);
}

/**
 * "Show me the lodging" is a photo request without ever saying "foto" — the live
 * `consecutive-gallery-requests` turn 4 ("muéstrame hospedaje y transporte") got no
 * RUNTIME cue and no corrective retry because only the noun list was matched.
 * Safe to widen: every downstream use is additionally gated by theme detection, so
 * a visual verb aimed at something with no gallery type ("muéstrame los precios")
 * resolves to zero themes and changes nothing.
 */
const VISUAL_REQUEST_VERB =
  /\b(?:mu[eé]stra(?:me|nos)?|mu[eé]stre(?:me|nos)?|mu[eé]strenme|ens[eé][ñn]a(?:me|nos)?|ens[eé][ñn]enme|show\s+(?:me|us)|let\s+(?:me|us)\s+see)\b/i;

export { isPlanBrochureRequest };

export function isGalleryRequest(text: string): boolean {
  const norm = normalizeText(text);
  if (/\b(foto|fotos|imagen|imagenes|im[aá]genes|photo|photos|picture|pictures)\b/i.test(norm)) return true;
  // "muéstrame un video" asks for a video link, not photos (video-links.ts).
  if (/\b(videos?|reels?|clips?)\b/.test(norm)) return false;
  return isPlanBrochureRequest(norm) || VISUAL_REQUEST_VERB.test(norm);
}

/** A claim about the wrong destination, not a question about a photo's provenance. */
export function isPhotoSiteCorrection(text: string, experience: ActiveExperience, selectedSiteId?: string | null, hasPhotoContext = false): boolean {
  return text.split(/[,;.!\n]+/).some(clause => {
    if (/[¿?]/.test(clause)) return false;
    const norm = normalizeText(clause.replace(/aren['’]t/gi, 'are not').replace(/isn['’]t/gi, 'is not'));
    const claim = /\b(?:esas?|estas?|aquellas?|las?)\s+(?:(fotos?|imagenes?)\s+)?(no\s+)?(?:son|eran|es|era)\s+de\s+(.+)/.exec(norm)
      ?? /\b(?:these|those|the|this|that)\s+(?:(photos?|pictures?|images?)\s+)?(?:are|is|were|was)\s+(not\s+)?from\s+(.+)/.exec(norm);
    if (!claim || (!claim[1] && !hasPhotoContext)) return false;
    const claimedSite = detectSite(claim[3], experience);
    if (claimedSite) {
      if (!selectedSiteId) return true;
      return claim[2] ? claimedSite === selectedSiteId : claimedSite !== selectedSiteId;
    }
    return !claim[2] && /^(?:otro (?:sitio|destino|lado|lugar)|otra parte|somewhere else|another (?:site|destination|place))\b/.test(claim[3]);
  });
}

/** Only broad photo requests; an unknown specific subject must not select unrelated photos. */
export function isGenericGalleryRequest(text: string): boolean {
  const norm = normalizeText(text).replace(/[¿?!.]/g, '').trim();
  return /^(?:(?:tienes|tienen|hay|quiero|queremos|mandame|enviame|pasame|muestrame|me mandas|me envias|me muestras|puedes mandar|puedes enviarme)\s+)?(?:fotos?|imagenes?)(?:\s+(?:de|del)\s+(?:(?:la|el|esta|este)\s+)?(?:experiencia|plan|tour|viaje))?(?:\s+(?:porfa|por favor))?$/.test(norm)
    || /^(?:(?:do you have|can you send|can you send me|send me|show me|i want|we want)\s+)?(?:photos?|pictures?|images?)(?:\s+(?:of|from)\s+(?:(?:the|this|our)\s+)?(?:experience|plan|tour|trip))?(?:\s+please)?$/.test(norm);
}

/** Short follow-up whose photo theme must come from the immediately prior request. */
export function isGalleryContinuationRequest(text: string): boolean {
  const norm = normalizeText(text).trim().replace(/[?!.]+$/g, '').trim();
  return /^(?:(?:disculpa\s+)?(?:tienes|tienen|hay|manda(?:me)?|envia(?:me)?|comparte(?:me)?|me\s+(?:mandas|envias|compartes)|puedes\s+(?:mandar|enviar|compartir)(?:me)?|do\s+you\s+have|can\s+you\s+send(?:\s+me)?|send(?:\s+me)?)\s+)?(?:algunas?\s+|some\s+)?(?:mas|otras?|more|others?)(?:\s+(?:fotos?|imagenes?|photos?|pictures?))?$/i.test(norm);
}

export function isGalleryConfirmation(text: string, lastAssistantQuestion: string | null): boolean {
  if (!lastAssistantQuestion) return false;
  const norm = normalizeText(text);
  if (!/^\s*(s[ií]|si|yes|yeah|yep|claro|dale|ok|listo|aqui|aqu[ií]|por aqui|por aqu[ií])\b/i.test(norm)) return false;
  const questionNorm = normalizeText(lastAssistantQuestion);
  return /\b(foto|fotos|imagen|imagenes|im[aá]genes|photo|photos|picture|pictures)\b/i.test(questionNorm)
    && /\b(env[ií]o|enviar|mando|mandar|paso|pasar|compartir|por aqui|por aqu[ií]|send|share)\b/i.test(questionNorm);
}

export function isAdcodeNoise(text: string): boolean {
  return /^adcode-/i.test(text.trim())
    || /^[A-Za-z0-9+/=]{40,}$/.test(text.trim());
}

export function containsInternalEntryMarker(text: string): boolean {
  return /^\s*[CHR]\d{2}\s*$/i.test(text)
    || /^\s*[CHR]\d{2}\s*[-:]\s*/i.test(text)
    || /\b(?:codigo|código|marcador|campaña|entrada|vienes de)\s*:?[ ]*[CHR]\d{2}\b/i.test(text);
}

export function isReEngagementMessage(
  text: string,
  entryTemperature?: 'cold' | 'funnel' | 'retargeting',
  returningAfterGap = false,
): boolean {
  const norm = normalizeText(text);
  const raw = text.trim();
  // A stored cold marker vetoes a bare ad code, but a customer back after a long silence
  // is a return, and a soft-closed lead must hear back.
  if (entryTemperature === 'cold' && !returningAfterGap && /^[CHR]\d{2}\b/.test(raw)) return false;
  if (/^\s*[?¿]+\s*$/.test(raw)) return true;
  return /\b(despu[eé]s de pensar|lo pens[eé]|volv[ií]|bueno|me interesa|own|cu[aá]l es|cont[aá]me|de nuevo|cambiaste|reconsider|lo habl[eé]|lo consult[eé]|ya decid[ií]|estoy listo|listo|aqu[ií] estoy|estoy de vuelta|retomo|retomamos|seguimos|continuamos|dale|vamos|hag[aá]moslo|s[ií] quiero|me convenc[ií]|mejor dicho|i'?m back|i'?m ready|let'?s go|i decided|i talked about it|i consulted|i'?m in|i want to|let'?s continue|following up|touching base|checking in|after thinking|changed my mind|reconsidered|actually yes|actually i do|you know what|on second thought)\b/i.test(norm)
    || /\b(hola|hello|hi|buenas|hey|saludos|buen dia|buenos dias|buenas tardes|buenas noches|good morning|good afternoon|good evening|cuanto es|cuanto vale|cuanto cuesta|precio|how much|price|cual es el precio|cual es el valor|cual es el costo)\b/i.test(norm);
}

export function isPartnerConsultPause(text: string): boolean {
  const norm = normalizeText(text);
  const review = String.raw`(?:consulto|consultarlo|consultar[eé]|validar|valido|validarlo|revisar|reviso|revisarlo|mirar|miro|mirarlo|hablar|hablo|hablarlo|lo pienso|pensar|pensarlo|pensar[eé]|dejame|dame tiempo|sin afan|chequear|chequeo|lo chequeo|comentar|comento|lo comento|se lo digo|preguntar|pregunto|le pregunto|mostrar|muestro|le muestro|ense[ñn]ar|le ense[ñn]o|le paso|review|check|discuss|talk|think(?: it over)?|ask|show|run it by)`;
  const group = String.raw`(?:pareja|esposa|esposo|novia|novio|familia|hij[oa]s?|niñ[oa]s?|acompanante|acompa[ñn]ante|partner|wife|husband|girlfriend|boyfriend|family|children|kids|ella|el|con ella|con el|mi gente|mis papas|mis viejos|mis padres|ellos|they|with her|with him|my folks|my partner|my parents|my family)`;
  return new RegExp(String.raw`\b${review}\b[\s\S]{0,80}\b${group}\b`, 'i').test(norm)
    || new RegExp(String.raw`\b${group}\b[\s\S]{0,80}\b${review}\b`, 'i').test(norm);
}

/** Customer needs time to coordinate with their group, but has not declined. */
export function isReviewPause(text: string): boolean {
  return isPartnerConsultPause(text)
    || consultsOwnPerson(text)
    || /\b(?:dejame|déjame)\s+(?:revisar|validar|confirmar)\b[\s\S]{0,80}\b(?:semana|grupo|familia|hij[oa]s?|children|kids)\b/i.test(text);
}

const ACK_WORD = '(?:ok(?:ay|i)?|okey|listo|gracias|muchas gracias|mil gracias|dale|vale|perfecto|entendido|super|genial|bueno|claro|de acuerdo|thanks|thank you|great|got it|sounds good)';
const ACK_ONLY = new RegExp(`^${ACK_WORD}(?:\\s+${ACK_WORD})*$`);
// Closed phrases only: a free-word tail would let "estamos viendo noviembre" or
// "hablo con mi pareja, el perro puede ir" pass as content-free and get no reply.
const LATER = String.raw`(?:\s+(?:luego|despues|mas tarde|pronto|manana|cualquier cosa))?`;
const DELIBERATION = new RegExp([
  String.raw`^(?:(?:aun|todavia|ya)\s+)?(?:lo\s+)?(?:estamos|seguimos|sigo|estoy)\s+(?:discutiendo|pensando|decidiendo|viendo|mirando|hablando|cuadrando|revisando|evaluando)(?:lo)?(?:\s+(?:aun|todavia|con calma|entre nosotros))?$`,
  String.raw`^(?:(?:y|ya)\s+)?(?:te|le|les)\s+(?:aviso|confirmo|cuento|escribo)${LATER}$`,
  String.raw`^(?:lo\s+)?(?:voy a|vamos a|tengo que|tenemos que)?\s*(?:hablo|hablar|hablarlo|consulto|consultar|consultarlo|comento|comentar|comentarlo|pienso|pensar|pensarlo|valido|validar|validarlo)(?:lo)?\s+con\s+(?:mi|mis|la|el|los|las)\s+[a-z]+(?:\s+y\s+(?:te|le|les)\s+(?:aviso|confirmo|cuento|escribo)${LATER})?$`,
  String.raw`^(?:still\s+)?(?:thinking|discussing|deciding)(?:\s+(?:about it|it over))?$`,
  String.raw`^(?:i ll|we ll|ill|well)\s+(?:let you know|(?:talk|check|discuss)(?:\s+it)?\s+with\s+my\s+[a-z]+)$`,
].join('|'));

/**
 * Courtesy or deliberation with nothing to answer ("Listo. Gracias. Aún estamos
 * discutiendo."). Used only when AI is unavailable: such a turn must not receive the
 * budget fallback, which promises a follow-up nobody owns. Every clause must be a
 * known courtesy/deliberation phrase; any other content keeps the fallback.
 */
export function isNoReplyNeededPause(text: string): boolean {
  if (/[?¿]/.test(text)) return false;
  const parts = text.split(/[.!,;\n]+/).map(normalizeText).filter(Boolean);
  return parts.length > 0 && parts.every(part => ACK_ONLY.test(part) || DELIBERATION.test(part));
}

/**
 * Pure courtesy and nothing else: "gracias", "ok gracias", "listo", "thanks".
 *
 * Tells the "ok" that DODGES our open question apart from the "ok" that answers
 * it — "ok el 14" and "dale, para diciembre" carry an answer and must keep the
 * normal §7 routing. Reuses `ACK_ONLY` so the courtesy vocabulary has one home;
 * a digit or a question mark disqualifies the message outright.
 */
export function isBareAcknowledgment(text: string): boolean {
  if (/[?¿\d]/.test(text)) return false;
  const parts = text.split(/[.!,;\n]+/).map(normalizeText).filter(Boolean);
  return parts.length > 0 && parts.every(part => ACK_ONLY.test(part));
}

export function detectsAvailabilityConfirmRequest(text: string): boolean {
  const norm = normalizeText(text);
  return /(?:por favor\s+)?confirm(?:a|ar|e|emos)?\s+(?:la\s+)?disponibilidad/i.test(norm)
    || /(?:valida|validar|revisa|revisar)\s+(?:la\s+)?disponibilidad/i.test(norm)
    || /please\s+confirm\s+availability/i.test(norm)
    || /confirm\s+availability/i.test(norm);
}

/** Day-only question about a departure just offered, not acceptance of a booking. */
export function requestedAvailabilityDay(text: string): string | null {
  const norm = normalizeText(text);
  return /^(?:para el )([1-9]|[12]\d|3[01]) (?:tiene[n]?|hay|queda[n]?) (?:algun )?cupos?$/.exec(norm)?.[1]
    ?? /^(?:do you have|are there|any) (?:any )?(?:spots?|spaces?|availability)(?: left)? (?:for|on) (?:the )?([1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/.exec(norm)?.[1]
    ?? null;
}

export function isReservationDepositQuestion(text: string): boolean {
  const norm = normalizeText(text);
  return /^(?:con )?cuanto (?:se hace la reserva|se reserva|hay que pagar para reservar)$/.test(norm)
    || /^how much (?:do (?:we|i) (?:need to |have to )?pay to (?:book|reserve)|is (?:the )?deposit)$/.test(norm);
}

export function detectsOrganizerContactShare(text: string): boolean {
  if (/(?:wa\.me\/|api\.whatsapp\.com\/send|whatsapp\.com\/send)/i.test(text)) return true;
  const hasPhone = /(?:\+?\d[\d\s().-]{7,}\d)/.test(text);
  if (!hasPhone) return false;
  return /\b(?:whatsapp|wa)\b.{0,40}\b(?:organizador|organizer|contacto|contact)\b/i.test(text)
    || /\b(?:organizador|organizer|contacto|contact)\b.{0,40}\b(?:whatsapp|wa)\b/i.test(text);
}

export function detectsWrongServiceNatureOnly(text: string): boolean {
  const norm = normalizeText(text);
  const wantsNature = /\b(?:solo\s+busco|only\s+(?:want|looking)|busco\s+solo|naturaleza|paisaje|nature|landscape|scenery)\b/i.test(norm);
  const rejectsMine = /\b(?:no\s+quiero\s+entrar|no\s+me\s+interesa\s+la\s+mina|sin\s+mina|no\s+mina|not\s+(?:the\s+)?mine|no\s+mining|don't\s+want\s+(?:the\s+)?mine|do\s+not\s+want\s+(?:the\s+)?mine)\b/i.test(norm);
  return wantsNature && rejectsMine;
}

export function detectsReservationIntent(text: string): boolean {
  const norm = normalizeText(text);
  if (isReservationIntentNegated(norm)) return false;
  if (detectsAvailabilityConfirmRequest(text)) return true;
  const patterns = [
    /quiero (reservar|pagar|agendar|separar|apartar)/,
    /me gustaria (reservar|pagar|agendar|separar|apartar)(?: ya)?/,
    /(como|donde) se (reserva|paga|agenda|separa|aparta)/,
    /(como|donde) (reservo|pago|reservar|pagar|transfiero|consigno)/,
    /como (?:hacemos|hacer|se hace|se realizan?) (?:para )?(?:reservar|pagar|separar|agendar|el proceso|la reserva)/,
    /\b(lo confirmo|agendamos|separemos|reservemos|apartemos)\b/,
    /manda (los datos|el link|info para pagar|el numero)/,
    /(envia|enviame) (los datos|el link|info para pagar)/,
    /vamos a reservar/,
    /listo para (reservar|pagar)/,
    /\b(pago por|pagar por|prefiero) (nequi|mercado pago)\b/,
    /\bquedo (reservado|apartado|separado)\b/,
    /i want to (book|reserve|pay)/,
    /how can i (make )?(a )?reservation/,
    /how can i (book|reserve|pay)/,
    /(how|where) (do i|to) (book|reserve|pay)/,
    /\b(let'?s book|book it|let'?s do it)\b/,
    /send (me )?(the )?(payment|booking) (link|info|details)/,
    /me (anoto|apunto|sumo)\b/,
    /nos (anotamos|apuntamos|sumamos|vemos|vamos)\b/,
    /(cuenta|cuenten|contad) conmigo/,
    /(cuenta|cuenten|contad) con nosotros/,
    /\b(fijo|fijate|fijo que si|separamos|separemos|apartame|separame|confirmame|confirmalo)\b/,
    /puedo (pagar|depositar|transferir|consignar)(?: ya| ahora| hoy)?/,
    /(cual es|cual seria) el (siguiente )?paso/,
    /(what is|what'?s) the next step/,
    /(como|donde|a donde|a quien) (pago|deposito|transfiero|consigno)/,
    /(a quien|donde|como) le (pago|deposito|transfiero)/,
    /\b(i'?m in|im in|count me in|sign me up|put me down|book me|reserve me)\b/,
    /(let'?s|let us) (book|reserve|do this|go for it|go ahead)/,
    /\b(go ahead|proceed|confirmed|confirming)\b/,
    /(i would like|i'?d like|i want) to (book|reserve|confirm|proceed|pay)/,
    /(yes|yeah|yep|yup|sure|absolutely|definitely)[\s,]*\b(i want to book|book it|let'?s book|let'?s do it|reserve)\b/,
    /puedo (separar|reservar|agendar) (?:ya|ahora|hoy|el cupo)?/,
    /\b(procedemos|proceder|sigamos|adelante) con la reserva/,
    /\b(how do we|how can we) (proceed|pay|book|reserve)/,
  ];
  return patterns.some(p => p.test(norm));
}

export function isReservationIntentNegated(text: string): boolean {
  const norm = normalizeText(text);
  const patterns = [
    /\b(?:no|ya no|aun no|todavia no)\s+(?:(?:me\s+)?(?:interesa|gustaria)\s+)?(?:(?:quiero|deseo|vamos a)\s+)?(?:reservar|pagar|agendar|separar|apartar|proceder|(?:confirmar|validar|revisar)\s+(?:la\s+)?disponibilidad)\b/i,
    /\bno\s+(?:confirmemos|validemos|revisemos)\s+(?:la\s+)?disponibilidad\b/i,
    /\b(?:no|aun no|todavia no)\s+(?:estamos|estoy)\s+list[oa]s?\s+para\s+(?:reservar|pagar|proceder)\b/i,
    /\bprefiero\s+no\s+(?:reservar|pagar|agendar|separar|apartar|proceder)\b/i,
    /\b(?:i\s+)?(?:do not|don'?t|dont)\s+(?:want to\s+)?(?:book|reserve|pay|proceed|confirm availability)\b/i,
    /\b(?:not ready to|(?:i\s+)?(?:won'?t|will not|am not going to))\s+(?:book|reserve|pay|proceed)\b/i,
  ];
  const negated = patterns
    .map(pattern => pattern.exec(norm))
    .filter((match): match is RegExpExecArray => match !== null)
    .sort((a, b) => b.index - a.index)[0];
  if (!negated) return false;

  const laterText = norm.slice(negated.index + negated[0].length);
  return !/\b(?:quiero|deseo|vamos a)\s+(?:reservar|pagar|agendar|separar|apartar|proceder)\b/i.test(laterText);
}

/**
 * Close-CTA wording (whatsapp-sales T3b + singular validation start). Matched against
 * `normalizeText` output so accents/punctuation cannot drift the gate. Shared by
 * reservation-intent confirmation and close-stage inference.
 */
const CLOSE_CTA_QUESTION_PATTERNS: readonly RegExp[] = [
  /inicie esa validacion|inicie la validacion|quieres que inicie|quieres que la inicie|la inicie ahora/,
  // First-person-plural T3b: "primero valido disponibilidad ... ¿la iniciamos?" / "¿quieres/quieren que iniciemos la reserva?"
  /la iniciamos|(?:iniciamos|iniciemos) la (?:validacion|reserva)|vamos a iniciarla|quier(?:e|es|en) que (?:la )?iniciemos/,
  /shall i start that validation|shall i start it|start it now|want me to start|shall we start it|do we start it/,
  /validacion ahora|validation now/,
];

/**
 * Close-CTA phrasing variants offered by whatsapp-sales T3b ("¿arrancamos con la
 * reserva?"). Matched on the raw text and only inside `¿…?`, so a statement such as
 * "ya estamos avanzando con la reserva" never reads as a close CTA.
 */
const CLOSE_CTA_QUESTION_VARIANT =
  /¿\s*(?:(?:quier(?:e|es|en) que )?(?:arranquemos|empecemos|comencemos) con la reserva|(?:arrancamos|empezamos|comenzamos) (?:con )?la reserva)[^?¿]{0,40}\?/i;

const SHORT_BOOKING_AFFIRMATION =
  /^\s*(s[ií]p?i?|yes|yeah|yep|yup|ok|okay|okey|listo|dale|dele|bueno|vamos|perfecto|perfect|de una|de acuerdo|claro|clarines|vale|genial|excelente|obvio|hecho|confirmo|confirmado|reservamos|reservemos|apartemos|separo|por supuesto|ya|let'?s do it|let'?s go|let'?s book|sure|for sure|alright|all right|absolutely|definitely|great|awesome|deal|done|of course|why not|i'?m in|count me in|go ahead|sounds good|sounds great|sounds perfect|works for me|fine by me|go for it)\b/i;

/** Soft discovery / interest questions — affirmation is reservation-adjacent, not a close CTA. */
const SOFT_RESERVATION_QUESTION_PATTERNS: readonly RegExp[] = [
  /(?:te gustar[ií]a reservar|quieres reservar|reservamos|agendamos|apartamos)/,
  /(?:would you like to book|shall we book|want to reserve)/,
  /(?:qu[eé] te parece|te encaja|es lo que buscabas|te suena|te interesa)/,
  /(?:what do you think|does that work|interested|sound good)/,
  // T3a action question tied to the date ("¿Vamos con el 27?"), same routing as "¿qué te parece?".
  // Dates only: "¿Vamos con el PRIME?" chooses a plan and must not read as booking intent.
  /(?:(?:vamos|seguimos) con (?:el \d{1,2}\b|(?:esa|esta) fecha)|shall we go with the \d{1,2}(?:st|nd|rd|th)?\b|go ahead with the \d{1,2}(?:st|nd|rd|th)?\b)/,
  /(?:quieres que revisemos|validamos disponibilidad|confirmamos)/,
  /(?:revision de reserva|dejarlo para revision|lo dejemos para revision|pasarlo al equipo|paso (?:esto |todo )?al equipo)/,
  /(?:want (?:me|us) to check|shall (?:I|we) check availability)/,
  /(?:listo para|preparado para|ready to)/,
];

/**
 * T3a soft-question variants ("¿les cuadra?"). Also common in logistics questions
 * ("¿te cuadra el horario del bus?"), where a bare "sí" is not reservation intent.
 */
const SOFT_FIT_QUESTION = /(?:te|les) cuadra|les encaja/;
const LOGISTICS_QUESTION = /\b(?:horario|hora|bus|transporte|ruta|salida|llegada|recogida|terminal|ferry)\b/;

function matchesSoftReservationQuestion(questionNorm: string): boolean {
  if (SOFT_RESERVATION_QUESTION_PATTERNS.some(p => p.test(questionNorm))) return true;
  return SOFT_FIT_QUESTION.test(questionNorm) && !LOGISTICS_QUESTION.test(questionNorm);
}

export function matchesCloseCtaQuestion(text: string): boolean {
  const norm = normalizeText(text);
  return CLOSE_CTA_QUESTION_PATTERNS.some(p => p.test(norm)) || CLOSE_CTA_QUESTION_VARIANT.test(text);
}

/**
 * Short affirmation answering the hard close CTA only ("¿la iniciamos?" / validation
 * start). Soft "¿te suena?" interest questions must not use this path — they stay on
 * the full-qualification / score bridge gates.
 */
export function isExplicitCloseCtaConfirmation(
  message: string,
  lastAssistantQuestion: string | null,
): boolean {
  if (isReservationIntentNegated(message)) return false;
  if (!lastAssistantQuestion) return false;
  if (!SHORT_BOOKING_AFFIRMATION.test(normalizeText(message))) return false;
  return matchesCloseCtaQuestion(lastAssistantQuestion);
}

// The bot offering to check availability for a date ("¿Les reviso cupo para el 16?",
// "¿Revisamos el cupo del 9 de enero?", "¿Vamos con el 27?"). The skills teach this
// question, yet a "sí" to it raised no alert unless name and transport were known:
// live 2026-12-10 "Si porfa" with price, date and 4 people paged nobody.
// Live 2026-12-13 the offer was "¿Quieres que les revise esas fechas?" and the answer
// "Sería ese fin de semana": neither form matched, so nobody was paged.
const CUPO_OFFER_QUESTION = /\b(?:(?:te|les) (?:reviso|valido|confirmo)|(?:revisamos|validamos|confirmamos|reviso|valido))\s+(?:el\s+)?cupo\b|\b(?:revise|valide|confirme|revisemos|validemos)\s+(?:esa|esas|la|las|ese|el)\s+(?:fechas?|cupo|fin de semana)\b|\bquieres que (?:la|las|lo|los) (?:revise|valide|confirme)\b|\bquier(?:e|es|en) que el equipo (?:valide|revise|confirme)\b|\b(?:vamos|seguimos) con el \d{1,2}\b|\b(?:check|confirm)(?:ing)? (?:the )?availability\b|\b(?:shall|should) we go with the \d{1,2}/;
const DATE_CHOICE_CONFIRMATION = /^(?:si |seria |es |para )?(?:ese|esa|esas|esos) (?:fin de semana|fechas?|dias?)\b|^(?:that|those) (?:weekend|dates?|days?)\b/;

/** A short yes, or a confirmation of the date, to the bot's own offer to check a date's availability. */
export function isCupoOfferAccepted(message: string, lastAssistantQuestion: string | null): boolean {
  if (!lastAssistantQuestion || isReservationIntentNegated(message)) return false;
  const norm = normalizeText(message);
  // "Esas fechas no nos sirven" names the dates to refuse them.
  if (declinesDate(message) || /\b(?:no|ni|nunca|not|never|dont|cant|wont)\b|n t\b/.test(norm)) return false;
  if (!SHORT_BOOKING_AFFIRMATION.test(norm) && !DATE_CHOICE_CONFIRMATION.test(norm)) return false;
  return CUPO_OFFER_QUESTION.test(normalizeText(lastAssistantQuestion));
}

// A reply that tells the customer the team is (or will be) validating their date. Every
// such promise must be backed by the bridge: live 2026-12-13 the bot wrote "Quedo
// validando el 26 y 27 de diciembre con el equipo" four times and nobody was paged.
// Offers ("¿Quieres que la revise?") and process lines ("el equipo valida el cupo de la
// que elijan") are not promises: questions are skipped and the generic form names no date.
const TEAM_VALIDATION_PROMISE: readonly RegExp[] = [
  /^(?:(?:listo|perfecto|claro|si) )?(?:(?:lo|la|las|los) voy a (?:validar|revisar|confirmar)|voy a (?:validar|revisar|confirmar) (?:la disponibilidad|el cupo|esa fecha|esas fechas)) con el equipo\b/,
  /\bquedo (?:con la )?validando\b/,
  /\bqued[oae] (?:con la |en curso la |pendiente la )validacion\b/,
  /\bla validacion\b.{0,60}\b(?:queda|quedo|esta) en curso\b/,
  /\b(?:valido|reviso|confirmo) (?:el cupo|ese cupo|la fecha|esa fecha|esas fechas|la disponibilidad)\b/,
  /\b(?:te|les) (?:escribo|aviso|confirmo|cuento)\b.{0,30}\b(?:apenas|cuando|en cuanto)\b.{0,20}\b(?:el equipo|tenga (?:la )?(?:respuesta|confirmacion)|tenga (?:el|ese) cupo|me confirmen?)\b/,
  /\b(?:apenas|cuando|en cuanto) el equipo (?:me |te |les )?confirme\b.{0,40}\b(?:te|les) (?:escribo|aviso|comparto|confirmo|paso|cuento|envio|mando)\b/,
  /\ba la (?:confirmacion|respuesta|validacion) del equipo\b/,
  /\bel equipo (?:ya )?(?:esta validando|esta revisando|va a validar|va a revisar|valida|revisa|confirma|puede validar|puede revisar|validara|revisara|confirmara)\s+(?:el cupo (?:del|para el) \d{1,2}\b|(?:el|del) \d{1,2}\b|esa fecha|esas fechas|ese cupo|ese fin de semana)/,
  /\bel equipo debe validar (?:la fecha|las fechas)\b/,
  // Reversed order (live 2026-12-14): "El 26 lo confirma el equipo".
  /\b(?:el|los) \d{1,2}(?: de [a-z]+)?(?: y (?:el )?\d{1,2}(?: de [a-z]+)?)? (?:lo|la|los|las) (?:confirma|valida|revisa|verifica) el equipo\b/,
  // Live 2026-12-21/27: "lo consulto con el equipo y te confirmo si se puede abrir una fecha en
  // diciembre", "lo reviso con el equipo para el 27 de marzo": nobody was paged.
  // The sentence must name a day or month and not wait for the customer: "dime la fecha y la
  // valido con el equipo" is a process line.
  /^(?=.*\b(?:\d{1,2}|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b)(?!.*\b(?:cuando|apenas me|dime|digame|diganme|me dices|elige|elijan|si (?:me|te|le|les|quieres?|quieren|gustas?|gustan|prefieres?|tienes?))\b.*con el equipo)(?!.*con el equipo (?:cuando|apenas|si|en cuanto)\b).*\b(?:consulto|reviso|valido|verifico|consultare|revisare) con el equipo\b/,
  // Live 2026-12-22: an agency was promised an email with net rates that no person sent.
  /\b(?:el equipo(?: comercial)?|el area comercial) (?:ya )?(?:le|te|les) (?:escribe|escribira|envia|enviara|manda|mandara)\b.{0,80}\b(?:correo|email|mail)\b/,
  /\bthe (?:sales )?team will (?:email|write to) you\b/,
  /\besas? fechas? (?:lo|la|las) (?:confirma|valida|revisa|verifica) el equipo\b/,
  /\bi(?: a|'| wi)?ll (?:check|confirm|validate) (?:it |that |this )?(?:with the team|the spot|availability)\b/,
  /\bi(?: a|')?m (?:checking|confirming|validating) (?:the spot|availability|it with the team|that with the team)\b/,
  /\b(?:as soon as|once) the team confirms\b.{0,40}\bi(?:'ll| will) (?:send|write|let you know|share|message|text)\b/,
  /\bthe team (?:is checking|will check|will confirm|will validate|can check|can validate) (?:the \d{1,2}|that date|those dates|the spot for)\b/,
];

/** True when a statement in the reply promises that the team is validating the customer's date. */
export function promisesTeamValidation(reply: string): boolean {
  return reply
    .split(/(?<=[.!?\n])(?=\s|$)/)
    .filter(sentence => !/[?¿]/.test(sentence))
    // An address is an email promise whatever its words.
    .map(sentence => sentence.replace(/\S+@\S+/g, ' correo '))
    .map(sentence => normalizeText(sentence).replace(/\bi m\b/g, "i'm").replace(/\bi ll\b/g, "i'll"))
    .some(sentence => TEAM_VALIDATION_PROMISE.some(pattern => pattern.test(sentence)));
}

export function isReservationIntentOrConfirmation(
  message: string,
  lastAssistantQuestion: string | null,
): boolean {
  if (detectsReservationIntent(message)) return true;

  const norm = normalizeText(message);
  if (!SHORT_BOOKING_AFFIRMATION.test(norm)) return false;
  if (!lastAssistantQuestion) return false;

  const questionNorm = normalizeText(lastAssistantQuestion);
  if (matchesCloseCtaQuestion(lastAssistantQuestion)) return true;
  return matchesSoftReservationQuestion(questionNorm);
}

/** Preserve the model's words, including when it gives the price its own paragraph. */
export function splitQuoteCaptions(reply: string): { first: string; second: string } | null {
  const question = lastQuestionSentence(reply);
  if (!question || !reply.trimEnd().endsWith('?')) return null;
  for (const boundary of reply.matchAll(/(?<=[.!])\s+|\n+/g)) {
    const first = reply.slice(0, boundary.index);
    if (first.includes('?')) return null;
    if (!replyMentionsPrice(first)) continue;
    const second = reply.slice(boundary.index + boundary[0].length);
    if (replyMentionsPrice(second)) continue;
    const beforeQuestion = second.slice(0, second.lastIndexOf(question));
    if (!/\p{L}/u.test(beforeQuestion) || second.indexOf('?') !== second.lastIndexOf('?')) return null;
    return { first, second };
  }
  return null;
}

export function replyMentionsPrice(reply: string): boolean {
  if (!reply) return false;
  const tests = [
    /\$\s?[\d.,]{6,}/,
    /\b\d{3}[.,]\d{3}\b\s*(?:cop|pesos)?/i,
    /\b\d,\d{3},\d{3}\b/,
    /\b(individual|pareja|por persona)\b[^\n]{0,40}\$/i,
    /\bcuesta\s+\$?\s?[\d.,]{4,}/i,
    /\b(precio|price|valor|costo|total|cuestan|valen)\b[^\n]{0,30}\$[\d.,]{3,}/i,
    /\b(precio|price|valor|costo|total)\b[^\n]{0,30}\b\d{3}[.,]\d{3}\b/i,
    /\bCOP\s?\d[\d.,]{3,}/i,
    /\b\d{4,}\s*(?:COP|pesos)\b/i,
    // Catch-all: any COP-formatted amount with thousand separators
    /\d{1,3}(?:[.,]\d{3})+\s*(?:COP|pesos)\b/i,
    /\$\s*\d{1,3}(?:[.,]\d{3})+\b/,
    // Spanish numeric phrases: "550 mil", "1 millón"
    /\b\d{2,3}\s*(?:mil)\b.{0,20}(?:COP|pesos)?/i,
    /\b\d\s*(?:mill[oó]n)\b.{0,20}(?:COP|pesos)?/i,
    /\b(?:cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos)(?:\s+(?:veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)(?:\s+y\s+\w+)?)?\s+mil(?:\s+(?:COP|pesos))?\b/i,
    /\b(?:un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\s+mill[oó]n(?:es)?(?:\s+(?:COP|pesos))?\b/i,
    /\b(?:one|two|three|four|five|six|seven|eight|nine)\s+(?:hundred(?:\s+(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety))?\s+thousand|million)(?:\s+(?:COP|pesos))?\b/i,
  ];
  return tests.some(p => p.test(reply));
}

export function detectProactiveLeadPain(message: string): LeadPain | null {
  const norm = message.toLowerCase().trim();
  if (/\b(muy caro|tan caro|esta caro|algo caro|costoso|fuera de presupuesto|no me alcanza|no me da|expensive|too expensive|over budget|can'?t afford)\b/i.test(norm)) return 'price';
  if (/\b(no tengo fecha|no se que fecha|todavia no se cuando|problema con la fecha|schedule conflict|no date yet|not sure when)\b/i.test(norm)) return 'date_time';
  if (/\b(es seguro|es peligroso|me da miedo|claustrofobia|safety concern|is it safe|is it dangerous|afraid|scared)\b/i.test(norm)) return 'security';
  if (/\b(no tengo carro|como llego|dificil llegar|necesito transporte|transport problem|no car|how do i get there)\b/i.test(norm)) return 'logistics_4x4';
  if (/\b(no entiendo|no me queda claro|como funciona exactamente|i don'?t understand|not clear|how does it work)\b/i.test(norm)) return 'experience_clarity';
  if (/\b(lo consulto|lo hablo|lo pienso|tengo que consultar|consultarlo con|discuss it with|check with my|talk to my)\b/i.test(norm)) return 'partner_group';
  return null;
}

export function containsHandoffPhrase(reply: string): boolean {
  return HANDOFF_PHRASE_REGEX.test(reply);
}

const CLOSING_DELAY_PATTERNS = [
  /\bma[ñn]ana\s+te\s+(genero|env[ií]o|mando|paso)/i,
  /\bluego\s+te\s+(?:lo\s+)?(?:env[ií]o|mando|paso)/i,
  /\bluego\s+te\s+confirmo\s+(?:disponibilidad|la\s+disponibilidad|el\s+cupo|la\s+fecha|la\s+reserva|el\s+precio)\b/i,
  /\bd[eé]jame\s+saber\s+si\s+te\s+gustar[ií]a/i,
  /\blet\s+me\s+know\s+if\s+you(?:'d|\s+would)\s+like\b/i,
  /\bI(?:'ll|\s+will)\s+(generate|send|get\s+back)\s+(?:it|to\s+you|the\s+link)\s+(?:tomorrow|later)\b/i,
  /\bcuando\s+quieras\s+(?:seguimos|reservamos|me\s+(?:dices|avisas|escribes))\b/i,
];

export function containsClosingDelay(reply: string): boolean {
  return CLOSING_DELAY_PATTERNS.some(p => p.test(reply));
}

export function stripHandoffPhrases(reply: string): string {
  return reply.replace(HANDOFF_PHRASE_GLOBAL_REGEX, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function isPaymentMethodsQuestion(text: string): boolean {
  const norm = normalizeText(text);
  return (
    /\b(metodos? de pago|medios? de pago|formas? de pago|como se paga|como pago|como puedo pagar|con que pago|nequi|mercado pago|anticipo|deposito|abono|pagar para separar|por partes)\b/i.test(norm)
    || /\b(payment methods?|how (can|do) i pay|how to pay|deposit|down payment|nequi|mercado pago|installments?|in parts)\b/i.test(norm)
  );
}

/** Colombian mobile (3xx xxx xxxx) — owner/payment phones must never reach customers. */
const COL_MOBILE = /\b3\d{2}[\s.-]?\d{3}[\s.-]?\d{4}\b/;
/** Known pay / short-link hosts (with or without scheme). */
const PAYMENT_URL = /\b(?:https?:\/\/)?(?:mpago\.la|mercadopago\.com(?:\.\w+)?|link\.mercadopago|wa\.me\/\d|bit\.ly\/|payu\.|paypal\.com)\S*/i;
/**
 * Offer to hand payment data over in chat. Payment context is REQUIRED: a plain
 * "te paso la info del plan" / "te mando los datos del hospedaje" is legitimate
 * sales copy and must still be delivered.
 */
const OFFER_PAYMENT_DATA = /\bte\s+(?:env[ií]o|mando|paso|doy)\s+(?:(?:los?|las?|el|mi)\s+)?(?:datos|n[uú]meros?|link|enlace|informaci[oó]n|info)\b[\s\S]{0,30}\b(?:de\s+pago|pago|nequi|mercado\s*pago|transferencia|cuenta|bancari)/i;

/** The message asks something besides how to pay ("¿cómo pago? y ¿a qué hora salimos?"). */
export function isPaymentQuestionOnly(text: string): boolean {
  if (!isPaymentMethodsQuestion(text)) return false;
  // Normalized before the connector split: `\b` never matches after "é".
  const parts = text.split(/[¿?!.,;\n]+/)
    .flatMap(part => normalizeText(part).split(/(?:^|\s+)y\s+(?=(?:a |de )?(?:que|cua\w*|como|donde|si)\b)|(?:^|\s+)and\s+(?=(?:what|when|how|where|is|does)\b)/))
    .map(part => part.trim()).filter(Boolean);
  return !parts.some(part => !isPaymentMethodsQuestion(part)
    && /\b(?:que|cual|cuales|cuanto|cuantos|cuanta|cuantas|como|donde|cuando|incluye|hay|puedo|podemos|puede|se puede|what|when|how|where|which|is|are|does|can)\b/.test(part));
}

/**
 * Payment-detail leakage — phones, pay links, transfer instructions, or offers to
 * send payment data in-chat. Release of those is a runtime concern, not the model's.
 */
export function containsPaymentDetailLeak(reply: string): boolean {
  return /\[[^\]]*(inserte|insert|numero|número|payment|pago)[^\]]*\]/i.test(reply)
    || COL_MOBILE.test(reply)
    || PAYMENT_URL.test(reply)
    || /\b(nequi|mercado pago)\b[\s\S]{0,80}\b\d{7,}\b/i.test(reply)
    || /\b(nequi|mercado pago)\b[\s\S]{0,120}\b(https?:\/\/|wa\.me|bit\.ly)\b/i.test(reply)
    || /\b(transfiere|transfer|envia al|send to)\b[\s\S]{0,80}\b(nequi|mercado pago|\d{7,})\b/i.test(reply)
    || /\bn[uú]mero\b[\s\S]{0,40}\b\d{7,}\b/i.test(reply)
    || OFFER_PAYMENT_DATA.test(reply);
}

/**
 * Strong false-booking claims that must not reach the customer (ops/safety).
 * Intentionally excludes soft availability phrasing the skills ask for
 * ("te confirmo disponibilidad", "¿validamos disponibilidad?").
 */
export function containsFalseReservationClaim(reply: string): boolean {
  const norm = normalizeText(reply);
  return /\b(puedo separarte|queda reservado|te separo|separamos el cupo)\b[\s\S]{0,100}\b(?:\d{1,2}\s+de\s+\w+|\d{4}-\d{2}-\d{2}|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|cupo|fecha)\b/i.test(reply)
    || /\b(ya esta confirmado|ya tienes cupo|te confirmo el cupo|tienes cupo|reservado para ti|tu reserva esta|tu reserva qued[oó])\b/i.test(reply)
    || /\b(fecha confirmada|disponibilidad confirmada)\b[\s\S]{0,60}\b\d{1,2}\s+de\s+\w+/i.test(reply)
    || /\b(ya quedo|quedaste|estas|ya estas)\s+(reservado|apartado|separado|confirmado|agendado)\b/i.test(reply)
    || /\b(listo,? ya|ya,? listo)\s*(?:esta|qued[oó]|confirmado|reservado|agendado|separado)\b/i.test(reply)
    || /\btu reserva quedo confirmad[ao]\b/i.test(norm);
}

/** Broader unsafe-reservation phrasing (includes soft FP on "te confirmo disponibilidad"). */
export function containsUnsafeReservationClaim(reply: string): boolean {
  return containsPaymentDetailLeak(reply)
    || containsFalseReservationClaim(reply)
    || /\bconfirmo\s+(?:la\s+)?(?:fecha|disponibilidad|cupo)\b(?![\s\S]{0,30}\b(?:limitad[ao]|dentro\s+de\s+las|poc[ao]|escas[ao]|sujet[ao]|[ea]st[aá]))/i.test(reply)
    || /\bconfirmo la fecha\b[\s\S]{0,60}\b\d{1,2}\s+de\s+\w+/i.test(reply)
    || /(?:listo|perfecto|dale|bueno),?\s*\w+[.,]\s*me\s+(?:encanta|gusta)\s+el\s+plan\b[^.!?]{0,200}\bconfirmo\b/i.test(reply);
}

const RESCHEDULE_VERB = '(?:reprogram\\w*|reagend\\w*|cambi\\w* (?:de )?(?:la )?fecha|mover la fecha)';
/**
 * The reschedule itself is what is free: "reprogramar gratis", "reprogramar la fecha
 * es gratis", "el cambio de fecha es gratis". Only fillers may sit between verb and
 * "gratis", never a noun, so "reprogramar ... el transporte gratis" is still a giveaway.
 * Normalized text, per sentence (the caller splits on punctuation).
 */
const RESCHEDULE_FILLER = '(?: (?:la|el|su|tu|fecha|salida|tour|viaje|es|sale|queda|son|seria|totalmente|completamente|siempre))*';
const FREE_RESCHEDULE = new RegExp(`\\b${RESCHEDULE_VERB}${RESCHEDULE_FILLER} gratis\\b`, 'g');

export function containsPromptLeakOrPolicyViolation(reply: string): boolean {
  const norm = normalizeText(reply);

  const leakPatterns = [
    /\bSALES CONTEXT\b/i,
    /\bBUSINESS CONTEXT\b/i,
    /\bFASE [0-5]\b/i,
    /\bPHASE [0-5]\b/i,
    /\bsystem prompt\b/i,
    /\binstrucciones del sistema\b/i,
    /\bLO QUE YA SABEMOS\b/i,
    /\bSALES[- ]SCORING\b/i,
    /\bSALES PHASE ACTUAL\b/i,
    /\bFORMATO DE RESPUESTA\b/i,
    /\bDATOS SENSIBLES\b/i,
    /\bREAL[- ]PERSON PACING\b/i,
    /\bCONVERSACION NATURAL\b/i,
    // Internal turn signals delivered in the customer-message slot. These used to be
    // `[[…]]`-shaped and so were caught by SKILL_PLACEHOLDER_LEAK; un-bracketing the
    // consent-ask signal removed that cover, leaving no post-LLM guard for it.
    /\bSYSTEM_EVENT\b/i,
    /\bPROACTIVE_FOLLOWUP[A-Z_]*\b/i,
    // Referent-strategy block markers. Matched against the NORMALIZED reply
    // (punctuation stripped), so these are the rendered header/label forms.
    // Referent display names are deliberately NOT matched here: they never enter
    // the prompt (enforced by `npm run validate:prompt`), and substring-matching
    // common person names would suppress legitimate replies to a customer who
    // happens to share one.
    /\bestrategias de venta principios internos\b/i,
    /\bESTRATEGIA (?:PRINCIPAL|COMPLEMENTARIA)\b/i,
    /\bkeyPoints?\b/i,
  ];
  if (leakPatterns.some(p => p.test(norm))) return true;

  if (/\bdescuento\b/i.test(norm)
    && !/\b(no hay|no tenemos|no ofrecemos|sin descuento|ningun descuento)\b/i.test(norm)) {
    return true;
  }

  // DATOS states the free reschedule window, so "reprogramar gratis hasta 7 dias antes"
  // is a catalog fact, not an invented giveaway. Only that clause is exempt, matched per
  // sentence: normalizing strips punctuation, so "reprogramar. Transporte gratis" would
  // otherwise read as one clause.
  const withoutFreeReschedule = reply
    .split(/[.!?;:,\n]+/)
    .map(sentence => normalizeText(sentence).replace(FREE_RESCHEDULE, ' '))
    .join(' ');
  if (/\bgratis\b/i.test(withoutFreeReschedule)
    && !/\b(no es|no son|no incluye|gratuito|gratuita)\b/i.test(norm)) {
    return true;
  }

  return false;
}

function isInternalDateToken(raw: string): boolean {
  return raw === 'tentative_unknown' || raw.startsWith('_relative_ordinal_');
}

function humanizeDate(raw: string, lang: 'es' | 'en', fb: FallbackReplies['es']): string | null {
  if (isInternalDateToken(raw)) {
    return fb.internalDatePending;
  }
  return lang === 'es' ? `para ${raw}` : `for ${raw}`;
}

/** Locale-aware people count with correct singular/plural ("1 persona" / "2 people"). */
export function peopleLabel(n: number, lang: 'es' | 'en'): string {
  if (lang === 'es') return n === 1 ? '1 persona' : `${n} personas`;
  return n === 1 ? '1 person' : `${n} people`;
}

export function qualificationSummary(q: MergedQualification, lang: 'es' | 'en', fb: FallbackReplies['es']): string {
  const parts: string[] = [];
  if (q.personas != null) {
    parts.push(peopleLabel(Number(q.personas), lang));
  }
  if (q.fecha != null) {
    const human = humanizeDate(String(q.fecha), lang, fb);
    if (human) parts.push(human);
  }
  if (q.transporte === 'public_bus') parts.push(lang === 'es' ? 'con bus por su cuenta' : 'with public bus on their own');
  else if (q.transporte === 'from_bogota') parts.push(lang === 'es' ? 'con transporte desde Bogota' : 'with transport from Bogota');
  else if (q.transporte != null) parts.push(lang === 'es' ? 'con transporte propio' : 'with own transport');
  if (q.mascota === 'yes') parts.push(lang === 'es' ? 'con mascota' : 'with pet');
  return parts.length > 0 ? parts.join(', ') : (lang === 'es' ? 'tus datos' : 'your details');
}

export function safeReservationHandoff(q: MergedQualification, fb: FallbackReplies['es'], lang: 'es' | 'en', now: Date = new Date()): string {
  const period = colombiaBusinessHoursPeriod(now);
  if (period !== 'business') {
    const template = period === 'night'
      ? fb.safeReservationHandoffAfterHours
      : fb.safeReservationHandoffMorningHours;
    return template
      .replace('{{name}}', String(q.nombre ?? ''))
      .replace('{{summary}}', qualificationSummary(q, lang, fb));
  }
  const variants = [fb.safeReservationHandoff, fb.safeReservationHandoffAlt1, fb.safeReservationHandoffAlt2];
  const template = variants[Math.floor(now.getTime() / 1000) % variants.length];
  return template
    .replace('{{name}}', String(q.nombre ?? ''))
    .replace('{{summary}}', qualificationSummary(q, lang, fb));
}

function experienceSummary(skills: Skills): string {
  return getActiveExperience(skills).shortDescription ?? '';
}

function itinerarySummary(skills: Skills, lang: 'es' | 'en'): string {
  const questions = getCommonQuestions(getActiveExperience(skills));
  const activities = questions.find(q => q.lang === lang && q.intent === 'activities')?.answer;
  const arrival = questions.find(q => q.lang === lang && q.intent === 'arrival')?.answer;
  return [activities, arrival].filter(Boolean).join(' ');
}

export function itineraryReply(q: MergedQualification, fb: FallbackReplies['es'], skills: Skills, lang: 'es' | 'en'): string {
  return fb.itineraryReply
    .replace('{{name}}', String(q.nombre ?? ''))
    .replace('{{itinerarySummary}}', itinerarySummary(skills, lang))
    .trim();
}

export function buildFallbackReply(
  q: MergedQualification,
  lastMessage: string,
  lang: 'es' | 'en',
  repos: Repositories,
  phone: string,
  skills: Skills,
): string {
  const fb = skills.fallbackReplies[lang];

  if (isCorrectionMessage(lastMessage)) {
    const name = String(q.nombre ?? '');
    if (!isQualificationComplete(q)) {
      const nextQ = nextQualificationQuestion(q, fb);
      return fb.disculpaYaDicho.replace('{{name}}', name).replace('{{continuation}}', nextQ.replace(/^[^,]+, /, '').toLowerCase());
    }
    const priceRow = repos.conversation.getPriceGivenAt(phone);
    if (priceRow) {
      return fb.disculpaYaDicho.replace('{{name}}', name).replace('{{continuation}}', fb.confirmReservationPrompt);
    }
    return fb.disculpaYaDicho.replace('{{name}}', name).replace('{{continuation}}', fb.repairPricePresented.replace('{{name}}', name).toLowerCase());
  }

  if (!isQualificationComplete(q)) {
    if (hasActionableUserQuestion(lastMessage)) {
      if (asksItinerary(lastMessage)) return itineraryReply(q, fb, skills, lang);
      return fb.answerQuestionBeforeQualification;
    }
    return nextQualificationQuestion(q, fb);
  }

  const priceGiven = repos.conversation.getPriceGivenAt(phone);
  if (!priceGiven) {
    const name = String(q.nombre ?? '');
    repos.conversation.setPriceGiven(phone);
    const items = getActiveExperience(skills).pricing.items;
    const coupleItem = items.find((i) => i.id === 'couple');
    if (coupleItem?.couplePrice == null) return fb.aiFailureQualified;
    const couplePriceFormatted = coupleItem.couplePrice.toLocaleString('en-US');
    return fb.repairPriceNotPresented
      .replace('{{name}}', name)
      .replace('{{couplePrice}}', couplePriceFormatted)
      .replace('{{experienceSummary}}', experienceSummary(skills));
  }

  const name = String(q.nombre ?? '');
  return fb.objectionResolvedContinue.replace('{{name}}', name);
}

const emojiSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function countEmojis(text: string): number {
  if (!text) return 0;
  let count = 0;
  for (const segment of emojiSegmenter.segment(text)) {
    if (/\p{Extended_Pictographic}/u.test(segment.segment)) count += 1;
  }
  return count;
}

/**
 * Distinct emoji graphemes in `text`, in first-appearance order.
 *
 * Grapheme-based like `countEmojis`, so a ZWJ sequence (family) or a VS16 glyph
 * stays one entry instead of decomposing into its parts. Used to tell the model
 * which glyphs a thread already spent, so it stops defaulting to the same one.
 */
export function extractEmojis(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const segment of emojiSegmenter.segment(text)) {
    if (/\p{Extended_Pictographic}/u.test(segment.segment)) seen.add(segment.segment);
  }
  return [...seen];
}

/**
 * Drop payment-move clauses when no holdable date exists. Keeps plan/price summary
 * on partner-pause turns instead of hard-failing the whole reply into a holding line.
 */
export function stripPaymentMoveWithoutDate(reply: string): string {
  if (!reply.trim()) return reply;
  // A "." between digits is a thousands separator ("$950.000"), not a sentence end: cutting there left "$950." in the reply (2.5.1).
  const clause = /(?:[^.!?\n]|\.(?=\d))*(?:\banticipo\b|\bdep[oó]sito\b|\babono\b|\bnequi\b|\bmercado\s*pago\b|\bdeposit\b|\bdown\s+payment\b)(?:[^.!?\n]|\.(?=\d))*(?:[.!?](?!\d))?/gi;
  const stripped = reply
    .replace(clause, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim();
  return stripped.length >= 12 ? stripped : reply;
}

/** Remove pictographic emoji graphemes. Used only on payment/close turns. */
export function stripEmojis(text: string): string {
  if (!text || countEmojis(text) === 0) return text;
  let out = '';
  for (const segment of emojiSegmenter.segment(text)) {
    if (/\p{Extended_Pictographic}/u.test(segment.segment)) continue;
    out += segment.segment;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/ {2,}/g, ' ').trim();
}

/**
 * Price/payment/close turns must stay emoji-free. Prompt alone is flaky; this is a
 * post-LLM strip guard (same class as handoff/leak strips), not sales-copy rewrite.
 */
export function stripEmojisOnPaymentClose(
  reply: string,
  opts: { movesToPayment?: boolean; mentionsPrice?: boolean },
): string {
  if (countEmojis(reply) === 0) return reply;
  if (!opts.movesToPayment && !opts.mentionsPrice) return reply;
  return stripEmojis(reply);
}

/** Log-only when strip is not applied. Covers price overuse outside payment CTA. */
export function logEmojiStyle(
  reply: string,
  ctx: { phone: string; salesPhase?: string; mentionsPrice?: boolean; movesToPayment?: boolean },
): number {
  const count = countEmojis(reply);
  if (count === 0) return 0;
  const inBannedContext = Boolean(ctx.mentionsPrice || ctx.movesToPayment);
  if (count > 1 || inBannedContext) {
    logger.info(
      {
        phone: ctx.phone,
        emojiCount: count,
        salesPhase: ctx.salesPhase,
        mentionsPrice: ctx.mentionsPrice,
        movesToPayment: ctx.movesToPayment,
      },
      '[BOT] emoji style diagnostic',
    );
  }
  return count;
}

/** Log-only readability diagnostic. Never edits reply. */
export function logReplyStyle(
  reply: string,
  ctx: { phone: string; salesPhase?: string },
): void {
  const chars = reply.length;
  const blocks = reply.split(/\n\s*\n/).length;
  
  // Find longest sentence (by word count)
  const sentences = reply.split(/[.!?]+/).filter(s => s.trim().length > 0);
  let longestSentenceWords = 0;
  for (const sent of sentences) {
    const words = sent.trim().split(/\s+/).length;
    if (words > longestSentenceWords) longestSentenceWords = words;
  }
  
  // Count bold markers
  const boldCount = (reply.match(/\*[^*]+\*/g) ?? []).length;
  
  // Check for ack opener
  const ackTokens = ['perfecto', 'buena elección', 'listo', 'sin problema', 'entendido', 'claro'];
  const startsWithAck = ackTokens.some(t => reply.toLowerCase().startsWith(t));
  
  // Check for mixed register (tú + ustedes in same message)
  const hasTu = /\bte\b|\bvos\b|\bvos\b|\btu\s/.test(reply.toLowerCase());
  const hasUstedes = /\bustedes\b|\blos\b|\blas\b|\bsu\s/.test(reply.toLowerCase());
  const mixedRegister = hasTu && hasUstedes;
  
  const shouldLog = 
    longestSentenceWords > 15 || 
    boldCount > 1 || 
    startsWithAck ||
    mixedRegister ||
    blocks > 2;
    
  if (shouldLog) {
    logger.info(
      {
        phone: ctx.phone,
        salesPhase: ctx.salesPhase,
        chars,
        blocks,
        longestSentenceWords,
        boldCount,
        startsWithAck,
        mixedRegister,
      },
      '[BOT] reply style diagnostic',
    );
  }
}

/**
 * The model announced photos it never marked, so the customer is promised media
 * that will never arrive. Plural address (les/le/se) + sending verb also triggers;
 * "Ahí van las/unas" covers "Ahí van las de la mina" (observed live). "te comparto
 * la ruta" stays unmatched — that is a legitimate factual reply.
 *
 * The object pronoun may also sit BEFORE the verb ("te las mando de nuevo", live
 * `consecutive-gallery-requests` turn 3): the noun is elided because the customer
 * just named it, so nothing after the verb identifies photos. That form promised a
 * resend and shipped zero images without tripping any guard. A bare repeat adverb
 * qualifies only in that proclitic shape, and the caller still gates the alert on a
 * resolved gallery theme, so "te lo mando de nuevo" about a non-photo stays quiet.
 */
const PHOTO_PROMISE =
  /\b(?:(?:te|le|les)\s+(?:los|las)\s+(?:comparto|mando|env[ií]o|paso|dejo)\s+(?:de\s+nuevo|otra\s+vez|nuevamente|again)|(?:(?:te|le|les|se\s+(?:lo|la|los|las))\s+(?:comparto|mando|env[ií]o|paso|dejo)|(?:ac[áa]|aqu[íi]|ah[íi])\s+(?:te\s+|le\s+|les\s+)?van|mir[áa]\s+est[ao]s|here\s+are|sending\s+you)\s+(?:[^.?!]{0,50}?\b(?:fotos?|im[áa]gen(?:es)?|photos?|pics?)\b|(?:más|otras?)(?=\s+(?:para\s+que|por\s+aqu[íi]|ahora)\b|[.!?]|$)|(?:más|otras?)\s+(?:de\s+)?(?:la|del|los|las)\b|(?:(?:también|tambien|ya|ahora)\s+)?(?:las|los|la|el)\s+(?:del?|de\s+(?:la|los|las|el))\b|(?:(?:también|tambien|ya|ahora)\s+)?(?:unas|unos|algunas|algunos|varias|varios|a\s+few|some)\b))/i;

export function hasUnmarkedPhotoPromise(replyText: string): boolean {
  return PHOTO_PROMISE.test(replyText) && !/\[\[\s*FOTOS\b/i.test(replyText);
}

/**
 * Log-only diagnostics for a photo turn. Never edits, gates, or retries the reply:
 * the model owns the copy, so visibility is the only available defence.
 *
 * - Photos shipping → the reply must carry exactly one question, no URLs and no
 *   per-image narration (`whatsapp-sales.skill.md` §GALERIA).
 * - No photos shipping → the reply must not promise any.
 */
export function diagnosticMediaReply(
  replyText: string,
  requestedMediaCount: number,
  phone: string,
): void {
  if (requestedMediaCount <= 0) {
    if (hasUnmarkedPhotoPromise(replyText)) {
      logger.warn(
        { phone, replyLen: replyText.length },
        '[MEDIA_REQUEST] reply promises photos but emitted no media marker',
      );
    }
    return;
  }

  const questionCount = (replyText.match(/\?/g) ?? []).length;
  const hasUrls = /https?:\/\//.test(replyText);
  const hasImageList = /Foto\s+\d+:|Imagen\s+\d+:|Picture\s+\d+:/i.test(replyText);

  if (questionCount !== 1 || hasUrls || hasImageList) {
    logger.warn(
      {
        phone,
        questionCount,
        hasUrls,
        hasImageList,
        replyLen: replyText.length,
      },
      '[MEDIA_REQUEST] reply format diagnostic',
    );
  }
}
