import type { Repositories } from '../db/repositories/index.js';
import { extractCustomerContext } from './customer-context.js';
import { normalizeText, detectLanguageOrNull, detectExplicitLanguageSwitch, detectAdOpenerLanguage, detectMessageLanguage, type SupportedLanguage } from './language-service.js';
import { withoutPersonOnOurSide } from './person-request.js';
import type { FallbackReplies } from './skill-loader.js';
import type { MergedQualification } from './types.js';
import { getEquivalentPlan, getPlans, getSites, getUnavailableSites, type ActiveExperience } from './product-registry.js';
import { parseEntryMarker } from './entry-marker.js';
import { MONTH_NAMES } from './constants.js';
import { env } from '../config/env.js';
import { parseChildAges } from './qualification-format.js';
import { calculatePriceQuote } from './pricing-calculator.js';

/** Team names, including the bot persona, are never the customer's name ("Hola Alexandra"). */
export function isForbiddenCustomerName(name: string): boolean {
  const n = name.toLowerCase().trim();
  return [env.OWNER_NAME, env.PARTNER_NAME, env.BOT_PERSONA_NAME]
    .some(team => team.trim() !== '' && n === team.toLowerCase().trim());
}

// Expanded from production history (2026-08-02 dump): plural/accented diversions
// ("Precios", "Que fechas") were slipping past the original singular-only list
// and getting stored as the customer's name.
export const NAME_BLACKLIST = /^(?:hola|buenas|hello|hi|hey|ok|si|no|yes|ya|gracias|thanks|quiero|cual|cuál|como|cómo|cuanto|cuánto|donde|dónde|cuando|cuándo|que|qué|precio|precios|fecha|fechas|itinerario|itinerarios|agenda|agendas|actividades|opcion|opción|opciones|informacion|información|what|how|where|when|porque|por qu[eé]|me|te|se|el|la|los|las|es|own|solo|sola|bien|listo|dias|días|tarde|tardes|noche|noches|mañana|persona|person|interesado|interesada|interested|looking)$/i;

const NAME_TOKEN = String.raw`[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]+`;
const NAME_PHRASE = String.raw`((?:${NAME_TOKEN})(?:\s+${NAME_TOKEN}){0,4})`;
const NAME_TOKEN_EN = String.raw`[A-Z][a-z]+`;
const NAME_PHRASE_EN = String.raw`((?:${NAME_TOKEN_EN})(?:\s+${NAME_TOKEN_EN}){0,4})`;

export const NAME_PATTERNS: Array<{ pattern: RegExp; ambiguousCopula: boolean }> = [
  { pattern: new RegExp(String.raw`\bsoy ${NAME_PHRASE}`, 'i'), ambiguousCopula: true },
  { pattern: new RegExp(String.raw`\bme llamo ${NAME_PHRASE}`, 'i'), ambiguousCopula: false },
  { pattern: new RegExp(String.raw`\bmi nombre es ${NAME_PHRASE}`, 'i'), ambiguousCopula: false },
  { pattern: new RegExp(String.raw`\bi am ${NAME_PHRASE_EN}`, 'i'), ambiguousCopula: true },
  { pattern: new RegExp(String.raw`\bmy name is ${NAME_PHRASE_EN}`, 'i'), ambiguousCopula: false },
];

function titleCaseName(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

const DECLARATION_TAIL = /\s+(?=(?:buscando|viendo|consultando|revisando|actualmente|ahora|por ahora|porque|para|pero|y|con|desde|from|with|quiero|queremos|interesad[oa]s?|necesito|necesitamos)\b)/i;

function cleanNameCandidate(raw: string): string | null {
  if (/^(?:de|desde|en|from|in)\b/i.test(raw.trim())) return null;
  const candidate = raw.split(DECLARATION_TAIL)[0]?.trim();
  return candidate || null;
}

function isValidCustomerName(raw: string): boolean {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed.length < 2 || trimmed.length > 40) return false;
  const parts = trimmed.split(' ');
  if (parts.length < 1 || parts.length > 5) return false;
  return parts.every((part, index) => {
    const isInternalParticle = index > 0
      && index < parts.length - 1
      && /^(?:de|del|la|las|los)$/i.test(part);
    return isInternalParticle || (
      !NAME_BLACKLIST.test(part)
      && !isForbiddenCustomerName(part)
      && /^[A-ZÁÉÍÓÚÜÑa-záéíóúüñ]+$/u.test(part)
    );
  });
}

function hasNameCapitalization(raw: string): boolean {
  const parts = raw.trim().split(/\s+/);
  return parts.every((part, index) => {
    const isInternalParticle = index > 0
      && index < parts.length - 1
      && /^(?:de|del|la|las|los)$/i.test(part);
    return isInternalParticle || /^[A-ZÁÉÍÓÚÜÑ]/u.test(part);
  });
}

function isWholeSingleNameDeclaration(text: string, candidate: string): boolean {
  return !candidate.includes(' ')
    && /^\s*(?:hola[,.]?\s+)?(?:soy|i am)\s+[A-ZÁÉÍÓÚÜÑa-záéíóúüñ]+[.!]?\s*$/iu.test(text);
}

/** True when customer compares solo vs couple without settling one size. */
export function isAmbiguousPartyComparison(text: string): boolean {
  const norm = normalizeText(text);
  const soloSide = String.raw`(?:solo|sola|una\s+persona|1\s+persona|individual|just\s+me|alone|solo\s+traveler)`;
  const coupleSide = String.raw`(?:pareja|couple|dos\s+personas|2\s+personas)`;
  const connector = String.raw`(?:\bo\b|\bo\s+quiz[aá]s\b|\bor\b|\bvs\.?\b|\bversus\b)`;
  return new RegExp(String.raw`${soloSide}.{0,40}${connector}.{0,40}${coupleSide}`, 'i').test(norm)
    || new RegExp(String.raw`${coupleSide}.{0,40}${connector}.{0,40}${soloSide}`, 'i').test(norm)
    || /precios?\s+para\s+(?:una\s+)?persona\s+o\s+(?:para\s+)?pareja/i.test(norm)
    || /(?:una\s+)?persona\s+o\s+(?:para\s+)?pareja/i.test(norm)
    || /(?:precio|precios|vale|valor).{0,40}(?:una\s+persona|individual|solo).{0,40}(?:pareja|dos\s+personas)/i.test(norm)
    || /(?:precio|precios|vale|valor).{0,40}(?:pareja|dos\s+personas).{0,40}(?:una\s+persona|individual|solo)/i.test(norm)
    || COUPLE_COUNT_ALTERNATIVE.test(norm);
}

export interface QuoteScenario {
  /** Group sizes to quote this turn, in the order the customer named them. */
  people: number[];
  /** True when the count is a what-if and must not replace the stored group size. */
  hypothetical: boolean;
  /** The customer asked whether (or how much) private transport adds. */
  transportAsked: boolean;
}

// Private transport from the customer's city, never the local 4x4 every plan includes.
const TRANSPORT_ASKED = /\b(?:con|incluye|incluido|incluida|incluyendo|sin|y\s+el)\s+(?:el\s+)?transporte\b|\btransporte\s+(?:incluido|aparte)\b|\b(?:with|including|without)\s+(?:the\s+)?transport(?:ation)?\b|\btransport(?:ation)?\s+included\b/;
// A bare "si somos 4" is usually "Sí, somos 4" with the accent dropped: only "y si / pero si /
// que tal si" or a conditional verb make it a what-if.
const HYPOTHETICAL_COUNT = /\b(?:y|pero|que\s+tal)\s+si\s+(?:somos|vamos|voy|viajo|viajamos|llevo|llevamos)\b|\bsi\s+(?:fueramos|fuesemos|vinieramos|seriamos)\b|\by\s+(?:para|con)\s+\d|\bwhat\s+if\s+we\b|\b(?:and\s+)?for\s+\d+\s*\?|^\s*(?:y|and)\s+(?:para|for)\s+\d/;
// Naming one's own family ("voy con mi esposa y mis 2 hijos") declares the group too.
const DECLARATIVE_COUNT = /\b(?:al\s+final|finalmente|ahora\s+somos|ya\s+somos|seremos|iremos|somos|vamos|voy\s+con|viajo\s+con|actually\s+we|we\s+are\s+now|now\s+we\s+are)\b|\bmi\s+(?:esposa|esposo|pareja|novia|novio|senora|marido)\s+y\s+(?:yo|mis?|nuestros?)\b|\bmy\s+(?:wife|husband|partner)\s+and\s+(?:i|my|our)\b/;

/**
 * Quote scenarios the customer asked for this turn, given the stored group size.
 * - Two sizes ("solo o pareja", "una o dos parejas") → both, never stored.
 * - A different size asked as a question after a size is stored ("¿cuánto para 3?",
 *   "¿y si somos 4?") → quoted this turn, never stored (owner decision 2026-11-26).
 * - A declarative change ("somos 4", "al final vamos 3") is not a scenario: it replaces
 *   the stored size through the normal extraction.
 * Null when the turn names no new size.
 */
export function detectQuoteScenario(
  text: string,
  extractedPeople: number | null,
  storedPeople: number | null,
  /** The bot just asked the group: a size in the reply answers it, even as a question. */
  groupAsked = false,
): QuoteScenario | null {
  const norm = normalizeText(text);
  const transportAsked = TRANSPORT_ASKED.test(norm);
  if (isAmbiguousPartyComparison(text)) {
    const couples = COUPLE_COUNT_ALTERNATIVE.exec(norm);
    const people = couples
      ? [2, (parseCountWord(couples[0].match(/(dos|2|tres|3|two|three)\s+(?:parejas|couples)/)?.[1] ?? '') ?? 2) * 2]
      : [1, 2];
    return { people, hypothetical: true, transportAsked };
  }
  const alternative = /\b(\d{1,2}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:o|or)\s+(\d{1,2}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:personas|people|viajeros|travell?ers)\b/.exec(norm);
  if (alternative) {
    const people = [parseCountWord(alternative[1]), parseCountWord(alternative[2])].filter((n): n is number => n != null);
    if (people.length === 2 && people[0] !== people[1]) return { people, hypothetical: true, transportAsked };
  }
  if (groupAsked || extractedPeople == null || storedPeople == null || extractedPeople === storedPeople) return null;
  const question = /[?¿]/.test(text) || HYPOTHETICAL_COUNT.test(norm);
  const hypothetical = HYPOTHETICAL_COUNT.test(norm) || (question && !DECLARATIVE_COUNT.test(norm));
  return hypothetical ? { people: [extractedPeople], hypothetical: true, transportAsked } : null;
}

/** "una o dos parejas", "en pareja o 2 parejas", "one or two couples": two scenarios, no settled size. */
const COUPLE_COUNT_ALTERNATIVE = /\b(?:una|1|en|one|a)\s+(?:pareja\s+|couple\s+)?(?:o|or)\s+(?:dos|2|tres|3|two|three)\s+(?:parejas|couples)\b/i;

export const TRANSPORT_OWN_PATTERNS = [
  /\b(?:veh[ií]culo propio|carro propio|mi carro|mi coche|mi auto|mi camioneta|en mi carro|voy en carro|voy con carro|llevo carro|tengo mi carro|moto|moto propia|vamos en (?:carro|moto|auto)|tenemos (?:carro|moto|auto|veh[ií]culo)|transporte propio|transporte si|si tenemos)\b/i,
  /\b(?:propio transporte|transporte propio|coche propio|no necesitamos transporte|nosotros manejamos|manejamos|si propio|yo manejo|manejo|si[,.]?\s*mi\s+(?:carro|auto|coche|camioneta)|s[ií][,.]?\s*(?:mi\s+)?(?:carro|auto|coche|camioneta|propio))\b/i,
  /\b(?:we have (?:our own|a) (?:car|motorcycle|vehicle|transport|truck)|own transport|driving ourselves|yes own|i have (?:my )?own|my (?:own )?car|my car|my vehicle|rental car|we'?ll? drive|coming by car|driving there)\b/i,
  /\b(?:yes[,.]?\s*(?:i have|my|own|driving|car|vehicle)|yeah[,.]?\s*(?:my|own|car))\b/i,
];

export const TRANSPORT_OWN_CONTEXT_PATTERNS = [
  /\b(?:si|s[ií])\b.*\b(?:propio|tengo|tenemos|mi\s+(?:carro|auto|coche|camioneta))\b/i,
  /\b(?:propio|tengo carro|tengo moto|tengo veh[ií]culo|manejando|mi carro|mi auto|mi coche|voy con)\b/i,
  /\b(?:yes|yeah|yep)\b.*\b(?:own|have (?:a |my )?(?:car|transport|vehicle|ride)|my car|i drive)\b/i,
  /\b(?:i (?:have|drive) (?:a |my own )?(?:car|motorcycle|vehicle))\b/i,
  /\b(?:si[,.]?\s*(?:tengo|mi|con)\s*(?:carro|auto|coche|camioneta))\b/i,
];

export const PET_KEYWORDS = /\b(?:perro|perrito|mascota|mascotas|gato|gatos|perra|perros|gatito|pet|dog|cat|dogs|cats|puppy|kitten)\b/i;

/**
 * True when the customer explicitly negates transport/pet/lodging near the
 * matched keyword ("no cuento con transporte propio", "no llevo mascota").
 * Production history (2026-08-02 dump) showed bare keyword matching storing
 * the opposite of what the customer said.
 */
function isNegatedNear(text: string, keywordSource: string): boolean {
  const norm = normalizeText(text);
  return new RegExp(String.raw`\bno\b[^.!?]{0,25}\b(?:${keywordSource})\b`, 'i').test(norm)
    || new RegExp(String.raw`\b(?:${keywordSource})\b[^.!?]{0,10}\bno\b`, 'i').test(norm);
}

function isUncertainNear(text: string, keywordSource: string): boolean {
  const norm = normalizeText(text);
  const uncertainty = String.raw`(?:no se|no estoy segur[oa]|not sure|i don'?t know)`;
  return new RegExp(String.raw`\b${uncertainty}\b[^.!?]{0,35}\b(?:${keywordSource})\b`, 'i').test(norm)
    || new RegExp(String.raw`\b(?:${keywordSource})\b[^.!?]{0,35}\b${uncertainty}\b`, 'i').test(norm);
}

function isNeedQuestion(text: string, keywordSource: string): boolean {
  const norm = normalizeText(text);
  return new RegExp(String.raw`^\s*(?:necesito|necesitamos|puedo|podemos|podria|podriamos|se puede|aceptan|permiten|can i|can we|could i|could we|do i need|do we need)\b[^.!?]{0,35}\b(?:${keywordSource})\b`, 'i').test(norm);
}

/** Negates OWN transport only — must not block bus/from_bogota classification. */
const OWN_TRANSPORT_NEGATION_KEYWORDS =
  'transporte\\s+propio|carro\\s+propio|veh[ií]culo\\s+propio|moto\\s+propia|propio|own(?:\\s+transport|\\s+car)?';
export function isNegatedTransportAnswer(text: string): boolean {
  return isNegatedNear(text, OWN_TRANSPORT_NEGATION_KEYWORDS)
    || /\b(?:en\s+propio\s+no|propio\s+no|no\s+propio)\b/i.test(normalizeText(text));
}

const LODGING_NEGATION_KEYWORDS = 'hotel|hospedaje|alojamiento|lodging|stay|overnight';
function isNegatedLodgingAnswer(text: string): boolean {
  return isNegatedNear(text, LODGING_NEGATION_KEYWORDS);
}

const PET_NEGATION_KEYWORDS = 'mascota|mascotas|perro|perra|perros|gato|gatos|pet|dog|cat';
function isNegatedPetAnswer(text: string): boolean {
  return isNegatedNear(text, PET_NEGATION_KEYWORDS);
}

const COUNT_TOKEN = String.raw`(\d+|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)`;
const CHILD_COUNT_WORDS: Record<string, number> = {
  un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const ADULT_COUNT_RE = new RegExp(String.raw`\b${COUNT_TOKEN}\s*(?:personas\s+)?(?:adulto(?:s)?|adulta(?:s)?|adults?)\b`, 'i');
const CHILD_COUNT_RE = new RegExp(String.raw`\b${COUNT_TOKEN}\s*(?:ninos?|ninas?|child(?:ren)?|kids)\b`, 'i');
// "mi esposa y mis 2 hijos", "mi pareja y yo con nuestros dos hijos": the speaker, the partner
// and the counted children. Live 2.7.0 (2026-12): a family of 4 was quoted "para 2 personas".
const FAMILY_WITH_CHILDREN_RE = new RegExp(String.raw`\b(?:mi (?:esposa|esposo|pareja|novia|novio|senora|marido|mujer)|my (?:wife|husband|partner))\b.{0,40}?\b${COUNT_TOKEN}\s+(?:hijos?|hijas?|ninos?|ninas?|kids|children|sons|daughters)\b`, 'i');

// "hijos de 16, 12 y 8" / "kids aged 16 and 12": the ages that follow a child noun.
// Commas only before the final "y/and" item; punctuation is kept on purpose because
// "10-14" or "10 a 14" is a range, not two children.
const CHILD_NOUN = String.raw`(?:hijos?|hijas?|ninos?|ninas?|kids?|children|sons?|daughters?)`;
const CHILD_AGE_LIST_RE = new RegExp(
  String.raw`\b(${CHILD_NOUN})\s+(?:de\s+|aged\s+|of\s+)?(\d{1,2}(?:\s*,\s*\d{1,2})*(?:\s*,?\s*(?:\by\b|\be\b|\band\b)\s*\d{1,2})?)\b`,
);
// Anything after the list that is still a number ("…y 10, 14 de noviembre", "…y 2
// sobrinos", "8 a 10") means the list is not only ages.
const NUMBER_AFTER_LIST = /^\s*(?:,|-|\ba\b|\bhasta\b|\bto\b|\by\b|\be\b|\band\b)?\s*\d/;
const CHILD_NOUN_RE = new RegExp(String.raw`\b${CHILD_NOUN}\b`);
const COUNT_BEFORE_NOUN = /\b(\d{1,2}|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+$/;

/**
 * One child per listed age, or null when the list cannot be trusted: a range, a
 * trailing number, an adult age, another child noun ("mi hija de 9 y mi hijo de 12"),
 * a count that disagrees ("mis 3 hijos de 8 y 10"), or a plural noun with one age
 * ("mis hijos de 3 años"). A wrong headcount reaches QUOTE LOCK, so an unclear list
 * stays unknown and the bot asks.
 */
function childAgesFromList(text: string): number[] | null {
  const lowered = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const match = CHILD_AGE_LIST_RE.exec(lowered);
  if (!match) return null;
  const before = lowered.slice(0, match.index);
  const after = lowered.slice(match.index + match[0].length);
  if (NUMBER_AFTER_LIST.test(after) || CHILD_NOUN_RE.test(before) || CHILD_NOUN_RE.test(after)) return null;
  const ages = match[2].split(/\s*,?\s*(?:\by\b|\be\b|\band\b)\s*|\s*,\s*/).map(Number);
  if (ages.some(age => !Number.isInteger(age) || age >= 18)) return null;
  const statedCount = before.match(COUNT_BEFORE_NOUN);
  if (statedCount && parseCountWord(statedCount[1]) !== ages.length) return null;
  const pluralNoun = /(?:s|children)$/.test(match[1]);
  if (pluralNoun && ages.length < 2) return null;
  if (!pluralNoun && ages.length !== 1) return null;
  return ages;
}

// "mi papá, mi hijo y yo": a group the customer listed without a number.
export const COMPANION = /\b(?:espos[oa]s?|novi[oa]s?|parejas?|hij[oa]s?|papas?|mamas?|padres?|madres?|herman[oa]s?|prim[oa]s?|ti[oa]s?|abuel[oa]s?|sobrin[oa]s?|suegr[oa]s?|cunad[oa]s?|amig[oa]s?|nin[oa]s?|wife|husband|partner|girlfriend|boyfriend|sons?|daughters?|kids?|child(?:ren)?|mom|dad|mother|father|parents?|brothers?|sisters?|friends?|cousins?)\b/g;

// "voy con otra persona" is two travellers, unless the message names somebody else too.
const PLUS_ONE = /\b(?:(?:voy|voy a ir|iria|viajo|viajaria|quiero ir|me gustaria ir) con (?:otr[oa]|una?|1) (?:persona|amig[oa])|otra persona y yo|yo y otra persona|with (?:one|another) (?:other )?(?:person|friend))\b(?! que\b)/;

/** "voy con otra persona" → true; "voy con otra persona y mis 2 hijos" → false; no such phrase → null. */
function isPlusOneOnly(normalized: string): boolean | null {
  if (!PLUS_ONE.test(normalized)) return null;
  const rest = normalized.replace(PLUS_ONE, ' ');
  return rest.match(COMPANION) === null && !/\b(?:otr[oa]s?|mas personas|others?|more people)\b/.test(rest);
}

/** "8 personas adultas y 2 de 13 años": minors counted by age, with no child noun. */
function minorsByAge(normalized: string): number[] | null {
  const groups = [...normalized.matchAll(new RegExp(String.raw`\b${COUNT_TOKEN}\s+(?:de|of)\s+(\d{1,2})(?=\s+(?:anos|years?)\b|\s+(?:y|and)\s+${COUNT_TOKEN}\s+(?:de|of)\s+\d{1,2}\s+(?:anos|years?)\b)`, 'g'))]
    .map(match => ({ count: parseCountWord(match[1]), age: Number(match[2]) }));
  if (groups.length === 0 || groups.some(({ count, age }) => count == null || count > 10 || age >= 18)) return null;
  return groups.flatMap(({ count, age }) => Array.from({ length: count ?? 0 }, () => age));
}

function parseCountWord(raw: string): number | null {
  const n = CHILD_COUNT_WORDS[raw.toLowerCase()] ?? parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 && n <= 100 ? n : null;
}

/** Self-declared travel origin ("estamos en Medellín", "vivimos en Duitama"). */
const ORIGIN_CITY = String.raw`([A-Za-zÁÉÍÓÚÜÑñ]{2,30}(?:\s+[A-Za-zÁÉÍÓÚÜÑñ]{2,30}){0,4})`;
const ORIGIN_DECLARATIVE_PATTERNS = [
  new RegExp(String.raw`\b(?:estamos ubicados en|estamos en|vivimos en|somos de|salimos de)\s+${ORIGIN_CITY}`, 'i'),
  new RegExp(String.raw`\b(?:we (?:are|live) in|coming from|departing from)\s+${ORIGIN_CITY}`, 'i'),
];

function cleanOriginCandidate(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.split(DECLARATION_TAIL)[0]?.trim().replace(/[.,!?]+$/, '') ?? '';
  if (trimmed.length < 3 || trimmed.length > 30) return null;
  return trimmed
    .split(/\s+/)
    .map((part, index) => index > 0 && /^(?:de|del|la|las|los)$/i.test(part)
      ? part.toLowerCase()
      : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

function extractDeclaredOrigin(text: string): string | null {
  for (const pattern of ORIGIN_DECLARATIVE_PATTERNS) {
    const match = text.match(pattern);
    const origin = cleanOriginCandidate(match?.[1]);
    if (origin) return origin;
  }
  return null;
}

/** "niño de 5 años" / "child of 5 years old" — single explicit age mention. */
const CHILD_AGE_INLINE_RE = /\b(?:ni[ñn][oa]|child|kid)\s+(?:de\s+)?(\d{1,2})\s*(?:a[ñn]os|years?\s*old)\b/i;

const textTokens = (text: string): string[] => normalizeText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** First position of each site named in the text, via its id or catalog `selectionAliases`. */
function siteMentions(text: string, experience: ActiveExperience): Array<{ id: string; start: number; length: number }> {
  const words = textTokens(text);
  return getSites(experience).flatMap(site => {
    const hits = [site.id, ...(site.selectionAliases ?? [])].map(textTokens).filter(alias => alias.length > 0)
      .flatMap(alias => {
        const start = words.findIndex((_, i) => alias.every((token, offset) => words[i + offset] === token));
        return start === -1 ? [] : [{ id: site.id, start, length: alias.length }];
      })
      .sort((a, b) => a.start - b.start || b.length - a.length);
    return hits.slice(0, 1);
  });
}

function mentionedSites(message: string, experience: ActiveExperience): string[] {
  return siteMentions(message, experience).map(hit => hit.id);
}

export function detectSite(message: string, experience: ActiveExperience): string | null {
  const matches = mentionedSites(message, experience);
  return matches.length === 1 ? matches[0] : null;
}

// English forms: an English lead naming a destination ("we are interested in Chivor") stored
// none, so a later "the basic one" stayed ambiguous between the two sites.
const SITE_CHOICE_MARKER = /\b(?:quiero|queremos|mejor|prefiero|preferimos|me quedo con|nos quedamos con|vamos con|voy con|elijo|elegimos|dale|me interesa|nos interesa|me gustaria|nos gustaria|me llama|nos llama|interested in|(?:i|we) (?:want|d like|would like)|want to (?:visit|go to|see|do)|would like to (?:visit|go to|see|do)|d like to (?:visit|go to|see|do)|wanna (?:visit|go to|see)|let s do|lets do)\b/;
// "go with" / "prefer" / "choose" choose only when the site follows directly ("we'll go with
// Chivor"): "go with kids to Coscuez" and "I prefer to know how far Chivor is" are mentions.
const EN_SITE_CHOICE_BEFORE_SITE = /\b(?:go with|prefer|choose)$/;
// English twin of "saber" only with a question complement: "I want to know how far Chivor is"
// asks, while "I want to know Chivor" / "know more about Chivor" / "check out Chivor" choose.
const SITE_INQUIRY = /\b(?:saber|preguntar|consultar|ask|wondering)\b|\b(?:know|find out|check|learn|understand|see)\s+(?:if|whether|how|what|when|where|why|which)\b/;
const NEGATION_WORDS = new Set(['no', 'ni', 'tampoco', 'nunca', 'not', 'don', 'dont', 'never']);
const BARE_SITE_FILLER = new Set(['el', 'la', 'en', 'de', 'a', 'si', 'ok', 'pues', 'porfa', 'por', 'favor', 'entonces', 'dale', 'mejor', 'yes', 'the', 'in', 'please', 'then', 'okay']);
// Bare affirmations to a site question: "si", "ok", "dale", "claro", "de una", "listo", "me interesa", "va"
// "si, me interesa" / "ok dale": a leading yes before another affirmation is still bare.
const BARE_AFFIRMATION = /^(?:(?:si|ok|dale|claro) )?(?:si|ok|dale|claro|de una|listo|me interesa|nos interesa|va)\s*$/i;

function selectionClauses(message: string): string[] {
  return message.split(/[,;.!?¿¡\n]+/).flatMap(clause =>
    normalizeText(clause).split(/\by\b|\b(?:mandame|enviame|pasame|muestrame|send me)\b/));
}

/**
 * The single destination the customer chooses in this message, or null. A mention is
 * not a choice: "mi tío vive en X", "ya conocemos X" and "¿X queda cerca?" name a site
 * without choosing it. A clause chooses when it names one site with a choice/interest
 * verb ("mejor X", "me interesa X") or is the site alone (answer to our question).
 * Negation is clause-scoped so "no sé, me interesa X" chooses and "no quiero X" does not.
 */
export function detectSiteChoice(message: string, experience: ActiveExperience): string | null {
  const clauses = message.split(/[,;.!?¿¡\n]+/).flatMap(clause =>
    isPlanBrochureRequest(clause) ? selectionClauses(clause) : [clause]);
  const choices = new Set(clauses.flatMap(clause => {
    if (isPlanBrochureRequest(clause)) return [];
    const mentions = siteMentions(clause, experience);
    if (mentions.length !== 1) return [];
    const [{ id, start, length }] = mentions;
    const words = textTokens(clause);
    if (words.slice(0, start).some(word => NEGATION_WORDS.has(word))) return [];
    const rest = words.filter((_, i) => i < start || i >= start + length);
    if (rest.every(word => BARE_SITE_FILLER.has(word))) return [id];
    const norm = words.join(' ');
    if (EN_SITE_CHOICE_BEFORE_SITE.test(words.slice(0, start).join(' '))) return [id];
    if (SITE_INQUIRY.test(norm)) return [];
    return SITE_CHOICE_MARKER.test(norm) ? [id] : [];
  }));
  return choices.size === 1 ? [...choices][0] : null;
}

// The closing question must offer the site as a choice ("¿Te interesa Chivor…?"). A
// "sí" to a media offer ("¿Te mando fotos de Chivor?") is not a destination choice.
// "parece" / "empezar por": the destination suggestion when the customer has no preference
// ("¿Les parece empezar por Chivor?"). Date, media and booking guards below still apply.
const SITE_INTEREST_FRAME = /\b(?:te|les) (?:interesa|llama|suena|gustaria|sirve|animas?|anima|parece)\b|\b(?:se animan|prefieres|prefieren|preferis|quieres conocer|quieren conocer|vamos con|empezamos por|empezar por|arrancamos (?:por|con))\b/;
// English twin (live 2026-11-12: "Want me to go with Chivor and show you the plans?" → "yes"
// chose nothing, so the deferred price was never quoted).
const SITE_PLAN_REVIEW_FRAME = /\b(?:quieres|quieren|te gustaria|les gustaria)\b.*\b(?:revisar|ver|conocer|cuente|contemos|explique|expliquemos)\b.*\b(?:plan(?:es)?|informacion|info|detalles)\b|\b(?:want|would you like|shall i|should i)\b.*\b(?:show|tell|walk|go over|see|check out)\b.*\b(?:plans?|options)\b/;
const SITE_MEDIA_OFFER = /\b(?:fotos?|imagen(?:es)?|videos?|brochure|folleto|photos?|pictures?|pics?|images?)\b/;
// An offer to send or explain something about a site ("¿Les parece si les cuento cómo se llega a
// Chivor?", "How about I send you the itinerary for Chivor?") is not a destination choice.
// Offer forms only (a verb aimed at the customer), so "¿Te interesa la ruta 4x4 de Chivor?"
// stays a site-interest question.
const SITE_INFO_OFFER = /\b(?:(?:si )?(?:te|les) (?:cuento|cuente|contamos|explico|explique|envio|envie|mando|mande|paso|comparto)|como se llega|(?:i|we) (?:send|tell|explain|share|show)|send you|tell you|show you|share (?:the|an?) (?:itinerary|route)|(?:the|an) itinerary|(?:el|un) itinerario|how to get)\b/;
const SITE_OPERATIONAL_QUESTION = /\b(?:fechas?|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|hoy|manana|reserv\w*|inici(?:ar|emos|amos)|confirm\w*|cupos?|pagos?|pagar|anticipo|dates?|days?|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|book\w*|spots?|availability|pay\w*|deposit)\b/;

// English: the same suggestion and interest frames ("Shall we start with Chivor?",
// "Are you interested in Chivor?"). The guards above apply unchanged.
const EN_SITE_INTEREST_FRAME = /\b(?:interested in|sound good|sounds good|would you like to (?:go|start|visit|explore)|want to (?:go|start|visit|explore)|shall we (?:go|start)|start with|go with|how about|prefer)\b/;
const EN_BARE_AFFIRMATION = /^(?:yes|yeah|yep|yup|sure|ok|okay|sounds good|lets do it|let s do it|great|perfect|of course)\s*$/i;

/** Last question of the outbound: Spanish "¿…?" first, else the last English "…?" sentence. */
function closingSiteQuestion(outboundText: string): string | null {
  return closingQuestion(outboundText) ?? outboundText.match(/[^.!?\n]*\?/g)?.at(-1)?.trim() ?? null;
}

/**
 * A bare affirmation ("si", "ok", "dale"…) chooses the single site the bot's closing
 * question offered. Null when the message names a site itself (detectSiteChoice owns
 * that), the question names zero or several sites, or it is not a site-interest frame.
 */
export function resolveSiteAnswer(
  message: string,
  lastOutboundText: string | null,
  experience: ActiveExperience,
): string | null {
  const normMessage = normalizeText(message);
  if (!lastOutboundText || (!BARE_AFFIRMATION.test(normMessage) && !EN_BARE_AFFIRMATION.test(normMessage))) return null;
  if (mentionedSites(message, experience).length > 0) return null;
  const question = closingSiteQuestion(lastOutboundText);
  if (!question) return null;
  const normQuestion = normalizeText(question);
  // A date/booking/media question still owns its yes even when it names a site.
  // The plan-review offer ("¿te cuente el plan de Chivor?") is a documented site switch.
  const infoOffer = SITE_INFO_OFFER.test(normQuestion) && !SITE_PLAN_REVIEW_FRAME.test(normQuestion);
  if (SITE_MEDIA_OFFER.test(normQuestion) || infoOffer || SITE_OPERATIONAL_QUESTION.test(normQuestion)
    || isDateAskQuestion(question)
    || MONTH_NAMES.some(month => normQuestion.split(' ').includes(month))
    || /\b(?:el|para|este) \d{1,2}\b/.test(normQuestion)
    || /\b(?:the|on) \d{1,2}(?:st|nd|rd|th)?\b/.test(normQuestion)
    || /\b\d{1,2}[/-]\d{1,2}\b/.test(question)) return null;
  if (!SITE_INTEREST_FRAME.test(normQuestion) && !SITE_PLAN_REVIEW_FRAME.test(normQuestion) && !EN_SITE_INTEREST_FRAME.test(normQuestion)) return null;
  const sites = mentionedSites(question, experience);
  return sites.length === 1 ? sites[0] : null;
}

/** The site chosen by THIS inbound. Engine and extractor must share this predicate. */
export function siteChoiceThisTurn(
  message: string,
  lastOutboundText: string | null,
  experience: ActiveExperience,
): string | null {
  return detectSiteChoice(message, experience) ?? resolveSiteAnswer(message, lastOutboundText, experience);
}

/**
 * Destination context: when a plan is stored, use its site. Older messages cannot
 * override it. Before any plan is stored, an explicit site choice wins; a question
 * naming one site also counts as interest.
 */
export function resolveSiteContext(
  experience: ActiveExperience,
  currentPlan: string | null | undefined,
  inboundBodies: readonly string[],
): string | undefined {
  // Plan is stored: always use its site. New choices can be made via contextAwareExtract,
  // which runs before the next read and updates the plan.
  if (currentPlan) {
    return getPlans(experience).find(plan => plan.id === currentPlan)?.siteId;
  }

  // No plan yet: scan for a site choice or question.
  for (const body of inboundBodies) {
    const site = detectSiteChoice(body, experience)
      ?? (/[?¿]/.test(body) ? detectSite(body, experience) : null);
    if (site) return site;
  }
  // Only a vehicle ad (car/4x4 or motorbike: codes the catalog tags "car"/"bike", e.g. C02/C03/H02/H03)
  // implies a destination, the site that carries that vehicle segment. Other codes (C01, R01, kids)
  // run on videos from both regions, so the lead chooses (owner 2026-11-16). A named site above wins.
  const markerCode = inboundBodies.map(body => parseEntryMarker(body)?.code).find((code): code is string => !!code);
  if (markerCode) {
    const vehicleSites = getSites(experience).filter(site => experience.sites?.[site.id]?.vehicleEntryCodes?.includes(markerCode));
    if (vehicleSites.length === 1) return vehicleSites[0].id;
  }
  return undefined;
}

/**
 * The one site an ad opener names ("C01 … quiero saber cómo es el fin de semana en la mina de
 * Chivor"). Plan detection only: it resolves a bare "Prime" when no plan is stored. It is not a
 * destination choice and never feeds `resolveSiteContext`, so the opener cues (group first,
 * destination second) are unchanged. Live 2026-12-13 "Prime" stored no plan without it, so no
 * quote was locked and the date check never reached the team.
 */
export function adOpenerSite(experience: ActiveExperience, inboundBodies: readonly string[]): string | undefined {
  const opener = inboundBodies.find(body => parseEntryMarker(body) !== null);
  return opener ? detectSite(opener, experience) ?? undefined : undefined;
}

/** Whole-word phrase match against an already normalized message. */
function phraseMatcher(normalizedMessage: string): (value: string) => boolean {
  const words = normalizedMessage.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return value => {
    const tokens = normalizeText(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (tokens.length === 0) return false;
    return words.some((_, index) => tokens.every((token, offset) => words[index + offset] === token));
  };
}

/**
 * Plans of `siteId` the message names by a catalog selection alias. Used when the
 * customer asks the price of several plans at once ("CORE y PRIME para 2"): detectPlan
 * returns null on that tie by design, because naming two plans is not choosing one.
 */
export function detectNamedPlans(message: string, experience: ActiveExperience, siteId: string): string[] {
  const matches = phraseMatcher(normalizeText(message));
  return getPlans(experience)
    .filter(plan => plan.siteId === siteId && (plan.selectionAliases ?? []).some(matches))
    .map(plan => plan.id);
}

export function detectPlan(message: string, experience: ActiveExperience, preferredSiteId?: string | null): string | null {
  if (mentionedSites(message, experience).length > 1) return null;
  const norm = normalizeText(message);
  const siteId = detectSite(message, experience) ?? preferredSiteId;
  // No plan before the destination is chosen (when multiple sites and no site known).
  const allSites = [...new Set(getPlans(experience).map(plan => plan.siteId).filter((id): id is string => !!id))];
  if (allSites.length > 1 && !siteId) return null;
  const plans = getPlans(experience).filter(plan => !siteId || plan.siteId === siteId);
  if (!plans.length) return null;

  const matches = phraseMatcher(norm);
  const siteAliases = new Set(getSites(experience).flatMap(site =>
    [site.id, ...(site.selectionAliases ?? [])].map(normalizeText)));
  let best: { id: string; score: number } | null = null;
  let tied = false;

  for (const plan of plans) {
    let score = (plan.keywords ?? []).reduce((total, keyword) => {
      return !siteAliases.has(normalizeText(keyword)) && matches(keyword) ? total + 1 : total;
    }, 0);
    if (plan.selectionAliases?.length) {
      const aliasMatch = plan.selectionAliases.some(matches);
      if (aliasMatch) score += 10;
    }

    if (score === 0) continue;
    if (!best || score > best.score) {
      best = { id: plan.id, score };
      tied = false;
    } else if (score === best.score) {
      tied = true;
    }
  }

  return best && !tied ? best.id : null;
}

const OTHER_PLAN_REFERENCE = /\b(?:el otro (?:plan|paquete)|la otra opcion)\b|^(?:y )?el otro$/;
// Brochure-only: "brochure del otro plan". Never widen OTHER_PLAN_REFERENCE with this —
// "¿qué incluye la comida del otro plan?" is a plan question and must not switch plans.
const BROCHURE_OTHER_PLAN = /\b(?:d?el otro (?:plan|paquete)|la otra opcion)\b/;
const THAT_PLAN_NOUN_REFERENCE = /\b(?:ese (?:plan|paquete)|esa opcion)\b/;
// A bare "ese/esa" that closes a choice ("quiero esa entonces", "sí, esa"). A bare
// pronoun followed by any other noun ("esa fecha") never matches.
const BARE_PLAN_CHOICE = new RegExp(
  '(?:^|\\b(?:quiero|queremos|me quedo con|nos quedamos con|vamos con|voy con|prefiero|preferimos|elijo|elegimos|tomamos|tomo|dale|si|ok)\\s+(?:con\\s+)?)'
  + '(?:ese|esa)(?:\\s+(?:entonces|pues|mismo|misma|porfa|por favor))*$',
);
// "La segunda" to "la esencial, con una mina, o la más completa, con dos minas" (live
// 2026-12-12): the ordinal picks a plan by the order our own message listed them.
const ORDINAL_PLAN_CHOICE = /^(?:(?:si|ok|dale|quiero|queremos|me quedo con|nos quedamos con|vamos con|prefiero)\s+)?(?:la|el)\s+(primera|primero|segunda|segundo|tercera|tercero)(?:\s+(?:opcion|plan|entonces|pues|porfa|por favor))*$/;
const ORDINAL_INDEX: Record<string, number> = { primera: 0, primero: 0, segunda: 1, segundo: 1, tercera: 2, tercero: 2 };
const PLAN_LIST_QUESTION = /^cual (?:plan\b|opcion\b|(?:de (?:los|las) dos )?(?:(?:te|les) )?(?:llama|gusta|suena|interesa|prefier|eligen|escogen|quieren))/;
const OTHER_CHOICE = /\b(?:fechas?|dias?|salidas?|fin de semana|horas?|transporte|destinos?)\b|\b\d{1,2}\b/;
// "no quiero esa" names the plan it refuses; a refusal is never a selection.
const PLAN_REFERENCE_NEGATION = /\b(?:no|tampoco|ni|nunca)\b/;

/** Plans of `plans` in the order `text` first names them (name or selection alias). */
function plansInMentionOrder(text: string, plans: ActiveExperience['plans']): string[] {
  const words = normalizeText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const firstIndex = (phrase: string): number => {
    const tokens = normalizeText(phrase).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (tokens.length === 0) return -1;
    return words.findIndex((_, index) => tokens.every((token, offset) => words[index + offset] === token));
  };
  return plans
    .map(plan => ({
      id: plan.id,
      at: Math.min(...[shortPlanName(plan.name), ...(plan.selectionAliases ?? [])].map(firstIndex).filter(index => index >= 0), Number.POSITIVE_INFINITY),
    }))
    .filter(entry => Number.isFinite(entry.at))
    .sort((a, b) => a.at - b.at)
    .map(entry => entry.id);
}

function shortPlanName(name: string): string {
  return name.split(' — ')[0].trim();
}

/**
 * True when the message chooses a plan by reference. Also used by the history scan,
 * so a newer reference keeps the stored plan instead of an older keyword mention.
 */
export function isPlanReference(message: string): boolean {
  const norm = normalizeText(message);
  if (PLAN_REFERENCE_NEGATION.test(norm)) return false;
  return OTHER_PLAN_REFERENCE.test(norm) || THAT_PLAN_NOUN_REFERENCE.test(norm) || BARE_PLAN_CHOICE.test(norm)
    || ORDINAL_PLAN_CHOICE.test(norm);
}

/**
 * A plan keyword inside a question ("¿el CORE incluye cabalgata?") compares plans; it
 * does not choose one. References ("¿y el otro plan?") are judged by isPlanReference.
 */
const PLAN_QUESTION_WORD = /\b(?:que|como|cual|cuales|cuanto|cuanta|cuando|donde|incluye|incluyen|tiene|tienen|trae|traen|diferencia|vale|valen|cuesta|cuestan|sale)\b/;

// A choice marker wins over a trailing question: "quiero el prime, ¿cuánto vale?" chooses.
const PLAN_CHOICE_MARKER = /\b(?:quiero|queremos|mejor|prefiero|preferimos|me quedo con|nos quedamos con|vamos con|voy con|elijo|elegimos|tomamos|tomo|dale|entonces)\b/;

// Explicit spellings only: brochure/brosure/broshure/brouchure/bruschure, folleto/foleto/foyeto, ficha.
const PLAN_BROCHURE_REQUEST = /\b(?:br[ou]{1,2}(?:sch|ch|sh|s)ure?s?|fol{1,2}etos?|foyetos?|fichas?)\b/i;

/** Asks for the plan card. Downstream it only resolves when the active plan has one. */
export function isPlanBrochureRequest(text: string): boolean {
  return PLAN_BROCHURE_REQUEST.test(normalizeText(text));
}

export function isPlanQuestion(message: string): boolean {
  const norm = normalizeText(message);
  // Wanting the brochure is not choosing its plan; choosing a plan plus asking
  // for its brochure still follows the ordinary choice-marker precedence.
  if (isPlanBrochureRequest(message)) {
    const clauses = selectionClauses(message);
    return !clauses.some(clause => {
      const choice = PLAN_CHOICE_MARKER.exec(clause);
      return choice != null && clause.slice(choice.index + choice[0].length).trim().length > 0
        && !PLAN_REFERENCE_NEGATION.test(clause) && !isPlanBrochureRequest(clause);
    });
  }
  if (PLAN_CHOICE_MARKER.test(norm)) return false;
  const hasQuestionMark = /[?¿]/.test(message);
  // "¿y el prime?" has no question word but asks "what about PRIME?".
  if (hasQuestionMark && norm.split(' ').length <= 4) return true;
  if (!PLAN_QUESTION_WORD.test(norm)) return false;
  return hasQuestionMark || /^(?:y )?(?:que|como|cual|cuales|cuanto|cuanta|cuando|donde|incluye|tiene|trae)\b/.test(norm);
}

function closingQuestion(outboundText: string): string | null {
  return outboundText.match(/¿[^?]*\?/g)?.at(-1) ?? null;
}

/**
 * Resolve anaphoric plan references when no plan keyword was named.
 * - "el otro plan" / "la otra opción" (or a bare "y el otro?") with exactly 2 plans
 *   and a stored plan → the non-active plan.
 * - "ese plan" → the single plan the bot's closing question names, else its whole message.
 * - Bare "quiero esa" → only the plan the closing question names: a bare pronoun answers
 *   that question, which may be about a date rather than a plan.
 * Negated references and bare "otro" / "ese" inside a sentence never match.
 */
export function resolvePlanReference(
  message: string,
  currentPlan: string | null | undefined,
  lastOutboundText: string | null,
  experience: ActiveExperience,
  preferredSiteId?: string | null,
): string | null {
  const siteId = detectSite(message, experience) ?? preferredSiteId
    ?? getPlans(experience).find(plan => plan.id === currentPlan)?.siteId;
  const plans = getPlans(experience).filter(plan => !siteId || plan.siteId === siteId);
  if (plans.length < 2) return null;
  const norm = normalizeText(message);
  if (PLAN_REFERENCE_NEGATION.test(norm)) return null;

  if (OTHER_PLAN_REFERENCE.test(norm)) {
    if (plans.length !== 2 || typeof currentPlan !== 'string') return null;
    return plans.find(plan => plan.id !== currentPlan)?.id ?? null;
  }

  if (!lastOutboundText) return null;
  const question = closingQuestion(lastOutboundText);
  const questionPlan = question ? detectPlan(question, experience, siteId) : null;
  let referenced: string | null = null;
  const ordinal = ORDINAL_PLAN_CHOICE.exec(norm)?.[1];
  if (THAT_PLAN_NOUN_REFERENCE.test(norm)) referenced = questionPlan ?? detectPlan(lastOutboundText, experience, siteId);
  else if (BARE_PLAN_CHOICE.test(norm)) referenced = questionPlan;
  else if (ordinal && question) {
    // Our own list must belong to one site; with several on sale and none known, no choice.
    const listSiteId = siteId ?? detectSite(lastOutboundText, experience);
    const sitesOnSale = new Set(getPlans(experience).map(plan => plan.siteId).filter(Boolean));
    if (listSiteId || sitesOnSale.size <= 1) {
      const scoped = plans.filter(plan => !listSiteId || plan.siteId === listSiteId);
      const inQuestion = plansInMentionOrder(question, scoped);
      const closing = normalizeText(question);
      if (OTHER_CHOICE.test(closing)) return null;
      if (inQuestion.length < 2 && !PLAN_LIST_QUESTION.test(closing)) return null;
      if (!inQuestion.length && /\b\d{1,2}\s+(?:o|y)\s+(?:el\s+)?\d{1,2}\b/.test(lastOutboundText)) return null;
      const listed = inQuestion.length >= 2 ? inQuestion : plansInMentionOrder(lastOutboundText, scoped);
      referenced = listed.length >= 2 ? listed[ORDINAL_INDEX[ordinal]] ?? null : null;
    }
  }

  return referenced && referenced !== currentPlan ? referenced : null;
}

export function isCorrectionMessage(text: string): boolean {
  const norm = normalizeText(text);
  return /ya (te |lo )?(dije|dine|dige|mencione|habia dicho|habia digo|habia mencionado|lo he dicho)/i.test(norm)
    || /ya (lo |te )?dije/i.test(norm)
    || /(i already|already) (told|said|mentioned)/i.test(norm);
}

export function getLastAssistantQuestion(repos: Repositories, phone: string): string | null {
  return repos.message.getLastOutboundTextBody(phone);
}

/**
 * Day-level date ("14 de noviembre", "2026-11-14"). Month-only stays discovery. The
 * prompt's T3b cue and the engine's close-turn flags must read the same test.
 */
export function isConcreteDayDate(value: unknown): boolean {
  // English ordinals count ("november 28th"): live EN closes re-quoted when plan and day came together.
  return typeof value === 'string' && (/\b\d{1,2}(?:st|nd|rd|th)?\b/i.test(value) || /\b\d{4}-\d{2}-\d{2}\b/.test(value));
}

export function isConfirmedDate(value: unknown): boolean {
  return typeof value === 'string'
    && value !== 'tentative_unknown'
    && !value.startsWith('_');
}

/**
 * Clear "no date yet" signal — safe without prior date-ask context.
 * Patterns mined from production WhatsApp history (2026-07-26 dump).
 */
export function isExplicitDateDeferral(text: string): boolean {
  const norm = normalizeText(text);
  // fecha|fechas|typos (fecja/fech)
  const fecha = String.raw`(?:fechas?|fecja|fech)`;
  // "no tengo/tenemos/hay/dispongo de (una|ninguna|la) fecha[s] [exacta|estimada|...]"
  if (new RegExp(String.raw`\bno (?:tenemos|tengo|hay|dispongo de|disponemos de|se|sabemos) (?:la |una |ninguna )?${fecha}\b`).test(norm)) return true;
  // "todavia/aun no tengo fecha...", "no aun no tengo fecha"
  if (new RegExp(String.raw`\b(?:todavia|aun) no (?:tenemos|tengo|hay|dispongo de|disponemos de|se|sabemos) (?:la |una |ninguna )?${fecha}\b`).test(norm)) return true;
  if (new RegExp(String.raw`\bno (?:todavia|aun) no (?:tenemos|tengo) (?:la |una |ninguna )?${fecha}\b`).test(norm)) return true;
  // bare "sin fecha" / "ninguna fecha" / "no ninguna fecha" / "no sin fecha" / "no hay fecha tentativa"
  if (new RegExp(String.raw`\b(?:sin ${fecha}|ninguna ${fecha}|no ninguna ${fecha}|no sin ${fecha}|no hay (?:ninguna )?${fecha})\b`).test(norm)) return true;
  // "fecha no establecida/definida/fija", "no hay ninguna fecha establecida"
  if (new RegExp(String.raw`\b${fecha} (?:no )?(?:definida|establecida|fija|clara|exacta|estimada|tentativa)\b`).test(norm)
    && /\b(?:no|sin|ninguna|ningun|aun|todavia)\b/.test(norm)) return true;
  // "no tengo fecha en mente / exacta / estimada"
  if (new RegExp(String.raw`\bno (?:tengo|tenemos) (?:la |una |ninguna )?${fecha}(?:\s+(?:en mente|exacta|estimada|tentativa|definida|establecida|fija|clara))?\b`).test(norm)) return true;
  // flexibility / date does not matter
  if (new RegExp(String.raw`\b(?:no importa(?: la)? ${fecha}|da igual(?: la)? ${fecha}|${fecha} flexible|flexible con(?: la)? ${fecha}|diferente ${fecha} no importa)\b`).test(norm)) return true;
  // EN
  if (/\b(?:no date yet|we do not have (?:a )?date yet|i do not know (?:the )?date yet|no specific date|no fixed date|not sure (?:about |of )?(?:the )?date)\b/.test(norm)) return true;
  return false;
}

/** Broad uncertainty / options-branch answer — only meaningful when date_status is asked. */
export function isUncertainDateAnswer(text: string): boolean {
  const norm = normalizeText(text);
  if (isExplicitDateDeferral(norm)) return true;
  // short bare negatives + common typos ("o todavia" dropped N)
  if (/^(?:no|nop|nope|nel|nah|ninguna|ninguno|no aun|no todavia|o todavia|no realmente|aun no|todavia no)$/.test(norm)) return true;
  if (/\b(?:no lo se|no se aun|no se todavia|not sure|no estoy segur|todavia no|aun no|no aun|no todavia|o todavia)\b/.test(norm)) return true;
  if (/^(?:no se|no lo se|not sure)$/.test(norm)) return true;
  if (/^(?:por el momento no|por ahora no|en el momento no|en este momento no)(?:\b|$)/.test(norm)
    && !/\b(?:presupuesto|dinero|plata|pago|costo)\b/.test(norm)) return true;
  if (/^(?:opciones|las disponibles|disponibles|fechas|las fechas)$/.test(norm)) return true;
  if (/\b(?:revisar opciones|revisando opciones|ver(?: las)? opciones|opciones disponibles|fechas?(?: \w+){0,3} disponibles|prefiero ver|quiero revisar|mirando opciones|viendo opciones|explorando opciones|mostrar(?:me)?(?: las)? (?:opciones|fechas)|muestrame(?: las)? (?:opciones|fechas)|me muestras?(?: las)? (?:opciones|fechas)|si muestra(?: las)? (?:opciones|fechas)|cuentame las opciones|q(?:ue)? opciones|opciones tienes)\b/.test(norm)) return true;
  if (/^no\b/.test(norm) && /\bfechas?(?: \w+){0,3} disponibles\b/.test(norm) && !/\b\d{1,2}\b/.test(norm)) return true;
  if (/\b(?:solo(?: quiero)?(?: la)? informacion|solo consultando|solo preguntando|mas adelante|te escribo|luego te (?:aviso|escribo|digo))\b/.test(norm)) return true;
  if (/\b(?:plan a futuro|no tengo afan|no es(?: muy)? cercano)\b/.test(norm)) return true;
  return false;
}

/** True when customer chose the "show options" branch (not just deferred). */
export function isDateOptionsRequest(text: string): boolean {
  const norm = normalizeText(text);
  return /^(?:opciones|las disponibles|disponibles|fechas|las fechas)$/.test(norm)
    || /\b(?:revisar opciones|revisando opciones|ver(?: las)? opciones|opciones disponibles|fechas?(?: \w+){0,3} disponibles|prefiero ver|quiero revisar|mirando opciones|viendo opciones|explorando opciones|mostrar(?:me)?(?: las)? (?:opciones|fechas)|muestrame(?: las)? (?:opciones|fechas)|me muestras?(?: las)? (?:opciones|fechas)|si muestra(?: las)? (?:opciones|fechas)|cuentame las opciones|q(?:ue)? opciones|opciones tienes)\b/.test(norm);
}

export function declinesDate(text: string): boolean {
  const norm = normalizeText(text);
  if (!/\b(?:\d{1,2}(?:st|nd|rd|th)?|fechas?|dias?|fin de semana|dates?|days?|weekend)\b/.test(norm)) return false;
  return /\b(?:no (?:me |nos )?(?:puedo|podemos|sirven?|funcionan?|convienen?|quedan? bien|es posible)|(?:can ?t|cannot|won ?t|do(?:es)?n ?t|do(?:es)? not|will not) (?:make it|go|travel|work|come|attend)|not available)\b/.test(norm);
}

export function isDateAskQuestion(question: string | null | undefined): boolean {
  if (!question) return false;
  const norm = normalizeText(question);
  return /\b(?:fecha tentativa|what date|que fecha|alguna fecha|para que fecha|date in mind|fecha en mente|fecha pensada|fecha aproximada|todavia estas explorando|andan explorando|tienen (?:una )?fecha|tienes (?:una )?fecha|cuando (?:quieres|quieren|te gustaria)|when would you)\b/.test(norm);
}

export function isQualificationComplete(q: MergedQualification): boolean {
  return q.nombre != null && q.plan != null && q.personas != null && isConfirmedDate(q.fecha) && q.transporte != null;
}

export function nextQualificationQuestion(q: MergedQualification, fb: FallbackReplies['es']): string {
  if (q.nombre == null) return fb.askName;
  if (q.plan == null) return fb.askPlan.replace('{{name}}', String(q.nombre));
  if (q.personas == null) return fb.askPeople;
  if (q.fecha == null) return fb.askDate;
  if (q.transporte == null) return fb.askTransport;
  return fb.aiFailureQualified;
}

export function extractStandaloneName(text: string): string | null {
  const firstClause = text.trim().split(/[,.;!?]/, 1)[0]?.replace(/\s+/g, ' ').trim();
  const candidate = firstClause ? cleanNameCandidate(firstClause) : null;
  if (!candidate || !/^[A-ZÁÉÍÓÚÜÑ]/u.test(candidate) || !isValidCustomerName(candidate)) return null;
  return titleCaseName(candidate);
}

const ORDINAL_MAP: Record<string, number> = {
  primero: 1, '1': 1, primera: 1, '1ero': 1,
  segundo: 2, segunda: 2, '2': 2, '2do': 2,
  tercero: 3, tercera: 3, '3': 3, '3ro': 3,
  cuarto: 4, cuarta: 4, '4': 4, '4to': 4,
  quinto: 5, quinta: 5, '5': 5, '5to': 5,
};

const RELATIVE_DATE_RE = /\b(?:la del|la|el|la de|la del dia|el dia|(?:fecha|date)\s+(?:numero|number)|numero|number)\s+(?:d[ií]a\s+)?((?:primero|primera|segundo|segunda|tercero|tercera|cuarto|cuarta|quinto|quinta|1ero|2do|3ro|4to|5to|[1-5])|(?:the\s+)?(?:first|second|third|fourth|fifth|(?:number|#)\s*[1-5]))\b/i;

function resolveRelativeDate(text: string): string | null {
  const match = text.match(RELATIVE_DATE_RE);
  if (!match) return null;
  const ordinalWord = match[1]?.toLowerCase().replace(/^the\s+/, '').replace(/^number\s*|^#\s*/, '');
  const n = ORDINAL_MAP[ordinalWord];
  if (n == null) return null;
  return `_relative_ordinal_${n}`;
}

export function extractBookingFields(text: string, experience?: ActiveExperience): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  const relDate = resolveRelativeDate(text);
  if (relDate) {
    fields.collected_date = relDate;
    fields._relative_date_token = true;
  }

  const exactDateEs = text.match(/\b(?:s[aá]bado|domingo|lunes|martes|mi[eé]rcoles|jueves|viernes)\s+(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/i);
  if (exactDateEs) {
    fields.collected_date = exactDateEs[0].toLowerCase();
  }

  if (!fields.collected_date) {
    const exactDateEn = text.match(/\b(?:saturday|sunday|monday|tuesday|wednesday|thursday|friday)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(january|february|march|april|may|june|july|august|september|october|november|december)\b/i);
    if (exactDateEn) {
      fields.collected_date = exactDateEn[0].toLowerCase();
    }
  }

  if (!fields.collected_date) {
    // "13 y 14 de marzo", "22 al 25 de enero", "30-31 enero": the trip starts on the first
    // day. "y" only joins consecutive days, so "somos 4 y 14 de marzo" keeps the 14.
    const range = text.match(/\b(\d{1,2})\s*(-|–|y|al?|and|to)\s*(?:el\s+)?(\d{1,2})\s+(?:de\s+)?(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(\s+de\s+\d{4})?\b/i);
    if (range) {
      const [first, last] = [Number(range[1]), Number(range[3])];
      const joined = /^(?:y|and)$/i.test(range[2]) ? last === first + 1 : last > first;
      if (first >= 1 && last <= 31 && joined) fields.collected_date = `${first} de ${range[4]}${range[5] ?? ''}`.toLowerCase();
    }
  }

  if (!fields.collected_date) {
    const rangeEn = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(-|–|and|to)\s*(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(january|february|march|april|may|june|july|august|september|october|november|december)\b/i);
    if (rangeEn) {
      const [first, last] = [Number(rangeEn[1]), Number(rangeEn[3])];
      const joined = /^and$/i.test(rangeEn[2]) ? last === first + 1 : last > first;
      if (first >= 1 && last <= 31 && joined) fields.collected_date = `${rangeEn[4]} ${first}`.toLowerCase();
    }
  }

  if (!fields.collected_date) {
    // "28 noviembre" drops the "de"; store the canonical "28 de noviembre" so it is
    // a day-level date, not month-only discovery. Without "de" the number must open
    // the clause or follow "el": "somos 2 noviembre" is a group size, not a day.
    const dayMonthEs = text.match(/\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(\s+de\s+\d{4})?\b/i)
      ?? text.match(/(?:^|[,;.!?¿¡]\s*|\bel\s+)(\d{1,2})\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(\s+de\s+\d{4})?\b/i);
    if (dayMonthEs) {
      fields.collected_date = `${dayMonthEs[1]} de ${dayMonthEs[2]}${dayMonthEs[3] ?? ''}`.toLowerCase();
    }
  }

  if (!fields.collected_date) {
    const monthDayEn = text.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
    if (monthDayEn) {
      fields.collected_date = monthDayEn[0].toLowerCase();
    }
  }

  const monthInText = MONTH_NAMES.find(m => text.toLowerCase().includes(m));
  if (monthInText && !fields.collected_date) {
    fields.collected_date = monthInText;
  }

  const normalized = normalizeText(text);
  const adultsMatch = normalized.match(ADULT_COUNT_RE);
  const childMatch = normalized.match(CHILD_COUNT_RE);
  const adultsNum = adultsMatch ? parseCountWord(adultsMatch[1]) : null;
  // "2 adultos y mis hijos de 16 y 12 años": children named by age, no count word.
  const childAges = adultsNum != null && !childMatch ? childAgesFromList(text) : null;
  const minorAges = adultsNum != null && !childMatch && !childAges ? minorsByAge(normalized) : null;
  const childrenNum = childMatch
    ? parseCountWord(childMatch[1])
    : childAges?.length ?? minorAges?.length ?? null;
  if (minorAges) fields.collected_child_ages_json = JSON.stringify(minorAges);
  if (childAges) fields.collected_child_ages_json = JSON.stringify(childAges);
  const explicitlyNoChildren = /\b(?:sin|no (?:hay|van|vamos con|tenemos|llevamos))\s+(?:ninos?|ninas?|hijos?|children|kids)\b/i.test(normalized);
  const hasAdultCount = adultsNum != null;
  const hasChildCount = childrenNum != null;
  const mixedAdultsAndChildren = hasAdultCount && hasChildCount;
  const peopleMatch = mixedAdultsAndChildren
    ? null
    : text.match(/(\d+)\s*(?:people|person|persons|personas|pax|adulto(?:s)?|adulta(?:s)?|adult|adults)/i);
  if (peopleMatch) fields.collected_people = parseInt(peopleMatch[1], 10);
  if (adultsNum != null) fields.collected_adults = adultsNum;
  if (childrenNum != null) fields.collected_children = childrenNum;
  if (explicitlyNoChildren) {
    fields.collected_children = 0;
    fields.collected_child_ages_json = JSON.stringify([]);
  }

  // Mixed group ("2 adultos y 2 niños"): record the adult/child breakdown and
  // the total headcount for logistics. Production history (2026-08-02 dump)
  // showed these families never got a collected_people total at all — the
  // contextual fallback then grabbed the wrong single digit on a later turn.
  if (mixedAdultsAndChildren) {
    if (adultsNum != null && childrenNum != null) {
      const total = adultsNum + childrenNum;
      if (total > 0) fields.collected_people = total;
    }
  }

  // "dos parejas", "somos 3 parejas": couples times two, before "somos N" reads the bare count.
  const couplesMatch = normalized.match(/\b(dos|tres|cuatro|cinco|2|3|4|5|two|three|four|five)\s+(?:parejas|couples)\b/);
  const couples = couplesMatch ? parseCountWord(couplesMatch[1]) : null;
  if (couples != null && !fields.collected_people && !mixedAdultsAndChildren && !isAmbiguousPartyComparison(text)) {
    fields.collected_people = couples * 2;
  }

  const simpleNumberMatch = text.match(/\b(?:somos|van|vamos|seriamos|serian|somos como|van como)\s+(\d+)\b/i);
  if (simpleNumberMatch && !fields.collected_people && !mixedAdultsAndChildren) {
    fields.collected_people = parseInt(simpleNumberMatch[1], 10);
  }
  // English answers to the opener's group question: "there are 2 of us", "we are 3",
  // "two of us". Without it an English group stayed unknown and no quote followed.
  // `normalized` strips punctuation, so "we're" arrives as "we re". "we are 2" counts
  // only when nothing but a people word follows ("we are 2 days away" is not a group).
  // Both forms must be the whole answer, so "2 of us are vegetarian" is not a headcount.
  // Only a trailing price question may follow ("we are 2, how much is it?"), like "somos 2, ¿cuánto?".
  const englishGroupMatch = normalized.trim().match(/^(?:(?:just\s+)?(?:there\s+(?:are|will\s+be)\s+)?(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+of\s+us|we\s+(?:are|re)\s+(\d+|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:people|persons|travell?ers|adults))?)(?:\s+how\s+much\b.*)?$/);
  const englishGroup = englishGroupMatch ? parseCountWord(englishGroupMatch[1] ?? englishGroupMatch[2]) : null;
  if (englishGroup != null && englishGroup > 0 && !fields.collected_people && !mixedAdultsAndChildren) {
    fields.collected_people = englishGroup;
  }
  // A bare count in a price question: "¿cuánto vale cada uno para 2?", "how much for 2?".
  // Live 2026-11-18 (two-plan-narrow-quotes-both ES) "para 2" stayed unknown. Only a number
  // that ends the clause counts: "para el 2", "para 2 de noviembre", "para 2 noches" and
  // "for 2 days" are dates or durations, and without a price word the number is ignored.
  // P0 2026-11-26: "¿total para 4 con transporte y todo?" and "¿cuánto para 3? ¿incluye
  // transporte?" left the count unread, so the model priced 3 and 4 on its own.
  const priceAsk = /\b(?:cuanto|vale|valen|cuesta|cuestan|precio|precios|valor|costo|total|cotiza\w*|how much|price|prices|cost)\b|\b(?:y|con)\s+todo\b/.test(normalized);
  // "y/and" may follow only when a question word follows it: "para 15 y 16 de noviembre",
  // "for 2 and 3 nights" and "para 2 y mi mamá" are date ranges or an incomplete headcount.
  // A transport clause may follow: "para 4 con transporte", "for 3 including transport".
  const bareCountMatch = priceAsk
    ? normalized.match(/\b(?:para|for)\s+(\d{1,2})(?=\s*$|\s+(?:cuanto|how|porfa|por favor|please|incluye|incluido|incluida|including|personas?|people|viajeros?)\b|\s+(?:con|sin|with|without)\s+(?:el\s+|the\s+)?(?:transporte|transport|todo)\b|\s+(?:y|and)\s+(?:que|cuanto|what|how|todo)\b)/)
    : null;
  const bareCount = bareCountMatch ? Number(bareCountMatch[1]) : null;
  if (bareCount != null && bareCount > 0 && bareCount <= 30 && !fields.collected_people && !mixedAdultsAndChildren) {
    fields.collected_people = bareCount;
  }

  const familyMatch = !fields.collected_people && !mixedAdultsAndChildren ? normalized.match(FAMILY_WITH_CHILDREN_RE) : null;
  const familyChildren = familyMatch ? parseCountWord(familyMatch[1]) : null;
  if (familyChildren != null) {
    fields.collected_adults = 2;
    fields.collected_children = familyChildren;
    fields.collected_people = 2 + familyChildren;
  }

  // "Empareja por ahora" (live 2026-11-18) is "en pareja" typed together.
  const couplePattern = /\b(?:couple|pareja|empareja|enpareja|dos personas|2 personas|dos pilotos|mi esposo y yo|mi esposa y yo|mi novio y yo|mi novia y yo|mi pareja y yo|mi hija y yo|mi hijo y yo|mi (?:mam[aá]|madre|made) y yo|vamos dos|somos dos|somos 2|vamos 2|por ahora dos)\b/i;
  const soloPattern = /\b(?:sola|solo|voy sola|voy solo|ir[ií]a sola|ir[ií]a solo|yo sola|yo solo|una persona|1 persona|just me|only me|me alone|solo traveler)\b/i;
  const ambiguousParty = isAmbiguousPartyComparison(text);
  const plusOneOnly = isPlusOneOnly(normalized);
  if ((couplePattern.test(text) || plusOneOnly) && !fields.collected_people && !ambiguousParty && !mixedAdultsAndChildren) {
    fields.collected_people = 2;
  }

  // “Una sola moto” and “las dos motos o mejor solo en la …” count vehicles, not riders.
  const partyText = withoutPersonOnOurSide(text).replace(/\bsol[oa]\s+(?:motos?|carros?|veh[ií]culos?)\b|\b(?:motos?|carros?)\s+o\s+(?:mejor\s+)?solo\s+en\b/gi, '');
  if (soloPattern.test(partyText) && plusOneOnly === null && !fields.collected_people && !ambiguousParty && !mixedAdultsAndChildren) {
    fields.collected_people = 1;
  }

  const tresPeople = /\b(?:tres personas|3 personas|tree\s+personas?|somos\s+(?:tres|tree|3)|mis dos hijos|mi esposa y mi hijo|mi esposo y mi hija|somos tres|somos 3)\b/i;
  if (tresPeople.test(text) && !fields.collected_people) {
    fields.collected_people = 3;
  }

  for (const { pattern, ambiguousCopula } of NAME_PATTERNS) {
    const m = text.match(pattern);
    const candidate = m?.[1] ? cleanNameCandidate(m[1]) : null;
    const hasUnambiguousForm = candidate
      && (!ambiguousCopula || hasNameCapitalization(candidate) || isWholeSingleNameDeclaration(text, candidate));
    if (candidate && hasUnambiguousForm && isValidCustomerName(candidate)) {
      fields.collected_name = titleCaseName(candidate);
      break;
    }
  }

  // Own-transport negation must not block bus / from_bogota classification.
  if (!isNegatedTransportAnswer(text)) {
    for (const p of TRANSPORT_OWN_PATTERNS) {
      if (p.test(text)) {
        fields.collected_transport_need = 'own';
        break;
      }
    }
  }

  if (/\b(?:transporte privado|private transport|recog(?:er(?:nos)?|en|ernos)?\s+desde\s+Bogot[aá])\b/i.test(text)) {
    if (!fields.collected_transport_need) {
      fields.collected_transport_need = 'from_bogota';
    }
  }

  if (/\b(?:bus|terminal|salitre|transporte p[uú]blico|public bus|public transport)\b/i.test(text)) {
    fields.collected_transport_need = 'public_bus';
  }

  if (/lodging|hotel|stay|overnight|hospedaje|alojamiento/i.test(text)) {
    if (!isUncertainNear(text, LODGING_NEGATION_KEYWORDS) && !isNeedQuestion(text, LODGING_NEGATION_KEYWORDS)) {
      fields.collected_lodging_need = isNegatedLodgingAnswer(text) ? 'no' : 'yes';
    }
  }

  if (PET_KEYWORDS.test(text)) {
    const affirmativePet = text.split(/[,.!?;]/).some(clause =>
      /\b(?:llevo|llevamos|vamos con|viajo con|viajamos con)\b[^.!?]{0,20}\b(?:mascotas?|perr(?:o|a|os|as)|gatos?|pet|dogs?|cats?)\b/i.test(clause)
      && !isNegatedPetAnswer(clause),
    );
    if (affirmativePet) {
      fields.collected_pet = 'yes';
    } else if (!isUncertainNear(text, PET_NEGATION_KEYWORDS) && !isNeedQuestion(text, PET_NEGATION_KEYWORDS)) {
      fields.collected_pet = !isNegatedPetAnswer(text) ? 'yes' : 'no';
    }
  }

  const childAge = text.match(CHILD_AGE_INLINE_RE);
  if (childAge) {
    const age = Number(childAge[1]);
    if (Number.isInteger(age) && age >= 0 && age <= 17) {
      fields.collected_child_ages_json = JSON.stringify([age]);
    }
  }

  const origin = extractDeclaredOrigin(text);
  if (origin) fields.collected_travel_origin = origin;

  if (experience) {
    const detectedPlan = detectPlan(text, experience);
    if (detectedPlan) fields.collected_plan = detectedPlan;
  }

  return fields;
}

const SPANISH_NUMBER_WORDS: Record<string, number> = {
  uno: 1, una: 1, un: 1,
  dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13,
  catorce: 14, quince: 15, dieciseis: 16, dieciséis: 16,
  diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20,
};

function extractPeopleFromReply(text: string): number | null {
  const norm = text.toLowerCase().trim();

  const toPeople = (raw: string): number | null => {
    const n = SPANISH_NUMBER_WORDS[raw] ?? parseInt(raw, 10);
    return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
  };

  // "una o dos parejas" names two scenarios; "dos parejas" is four travellers. Read as a
  // bare number word, the first used to store 1.
  if (isAmbiguousPartyComparison(text)) return null;
  // Answer to the neutral group question ("¿Viajarías por tu cuenta, en pareja o en grupo?").
  // Only here, after our group question: elsewhere "por mi cuenta" means own transport.
  if (/^(?:(?:yo|voy|viajo|iria|ir[ií]a|viajar[ií]a|seria|ser[ií]a)\s+)?(?:por mi (?:propia )?cuenta|on my own|by myself)\b/.test(normalizeText(text).trim())) return 1;
  const couples = /\b(\d{1,2}|dos|tres|cuatro|cinco)\s+parejas\b/.exec(normalizeText(text));
  if (couples) {
    const n = toPeople(couples[1]);
    return n != null && n * 2 <= 20 ? n * 2 : null;
  }

  const peopleContext = /\b(?:somos|seriamos|ser[ií]amos|serian|ser[ií]an|vamos|iriamos|ir[ií]amos|para)\s+(\d{1,2}|uno|una|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|dieciséis|diecisiete|dieciocho|diecinueve|veinte)\b/.exec(norm)
    ?? /\b(\d{1,2}|uno|una|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|dieciséis|diecisiete|dieciocho|diecinueve|veinte)\s+personas\b/.exec(norm);
  if (peopleContext) {
    const n = toPeople(peopleContext[1]);
    if (n != null) return n;
  }

  // A customer can answer the previous group question and immediately add a date
  // in a second WhatsApp message. A calendar month makes that number a day, not a
  // delayed headcount answer. Explicit people wording above still wins.
  if (MONTH_NAMES.some(month => norm.includes(month))) return null;

  // "Empareja por ahora", "en pareja": only after any explicit count ("3, una pareja y mi hermana").
  const coupleOnly = /\b(?:en\s*pareja|empareja)\b/.test(normalizeText(text)) && !/\d/.test(norm);

  // Exact standalone digit (existing behaviour preserved).
  const soloNum = /^(\d+)$/.exec(norm);
  if (soloNum) {
    const n = toPeople(soloNum[1]);
    if (n != null) return n;
  }

  // Embedded digit preceded or followed by whitespace/punctuation.
  const embeddedDigit = /\b(\d{1,2})\b/.exec(norm);
  if (embeddedDigit) {
    const n = toPeople(embeddedDigit[1]);
    if (n != null) return n;
  }

  if (coupleOnly) return 2;

  // Spanish number-word (uno..veinte).
  const words = norm.split(/[^a-záéíóúüñ]+/).filter(Boolean);
  for (const w of words) {
    const v = toPeople(w);
    if (v != null) return v;
  }

  return null;
}

// Autocorrect turns the plan name into another word. Live 2026-12 "Vote" and "Corte" answered
// "¿CORE o PRIME?" and stored nothing. Read only as the whole answer to that question.
const PLAN_TYPOS: Record<string, string> = {
  corte: 'core', vote: 'core', cote: 'core', kore: 'core', cor: 'core', coree: 'core',
  peime: 'prime', prine: 'prime', prim: 'prime', prome: 'prime', primer: 'prime',
};

function planTypo(message: string, lastQuestion: string | null): string | null {
  if (!lastQuestion || !/\bcore\b/i.test(lastQuestion) || !/\bprime\b/i.test(lastQuestion)) return null;
  const word = normalizeText(message).trim().replace(/^(?:el|la|the)\s+/, '');
  return Object.hasOwn(PLAN_TYPOS, word) ? PLAN_TYPOS[word] : null;
}

/** The bot's question asks how many travel ("¿cuántas personas?", "¿solo, en pareja o en grupo?"). */
export function isGroupSizeQuestion(question: string): boolean {
  const norm = normalizeText(question);
  return /cu[aá]ntas personas|cu[aá]ntos ser[ií]an|how many (?:people|of you|travelers|travellers)\b/i.test(norm)
    || /sol[oa]s?\b.{0,40}\bpareja|pareja.{0,40}\bgrupo|\balone\b.{0,40}\bcouple|\bcouple\b.{0,40}\bgroup|just you.{0,40}\b(?:couple|group)/i.test(norm);
}

export function contextAwareExtract(message: string, repos: Repositories, phone: string, existing: Record<string, unknown>, experience?: ActiveExperience): Record<string, unknown> {
  const fields = { ...existing };
  const lastQuestion = getLastAssistantQuestion(repos, phone);
  // Accent-stripped so a real LLM question ("¿Cómo te llamas?") matches the
  // same ask-detection regex as the unaccented fallback template.
  const normQuestion = lastQuestion ? normalizeText(lastQuestion) : null;
  const norm = message.trim();

  if (lastQuestion && !fields.collected_people) {
    // The ad opener asks the group ("¿solo, en pareja o para un grupo?"); "para 2" answers it as a
    // headcount. Without this, "Quiero el pasadía para 2" stored no people and no T3b close ran.
    const askedPeople = normQuestion != null && isGroupSizeQuestion(normQuestion);
    if (askedPeople) {
      const people = extractPeopleFromReply(withoutPersonOnOurSide(norm));
      if (people != null) fields.collected_people = people;
    }
  }

  if (lastQuestion && !fields.collected_name) {
    const askedName = normQuestion != null && /como (?:te llamas|se llama)|cual es (?:tu|su) nombre|con quien tengo|a nombre de quien/i.test(normQuestion);
    if (askedName) {
      const standaloneName = extractStandaloneName(norm);
      if (standaloneName && !isForbiddenCustomerName(standaloneName)) fields.collected_name = standaloneName;
    }
  }

  if (!fields.collected_name && isCorrectionMessage(norm)) {
    const correctionName = extractStandaloneName(norm);
    if (correctionName && !isForbiddenCustomerName(correctionName)) fields.collected_name = correctionName;
  }

  if (lastQuestion && !fields.collected_transport_need && !isNegatedTransportAnswer(norm)) {
    const askedTransport = normQuestion != null && /transporte propio|necesitan desde|vas (?:con|en)|por su cuenta|own transport|pickup|bogot[aá]|llegar desde|how (?:are you|will you) (?:getting|coming)/i.test(normQuestion);
    if (askedTransport) {
      const hasOwn = TRANSPORT_OWN_PATTERNS.some(p => p.test(norm)) || TRANSPORT_OWN_CONTEXT_PATTERNS.some(p => p.test(norm));
      if (hasOwn) fields.collected_transport_need = 'own';
    }
  }

  if (lastQuestion && !fields.collected_child_ages_json) {
    const askedAge = normQuestion != null
      && /(?:ni[ñn]os?|hijos?|kids?|children|cu[aá]ntos?\s+a[ñn]os|how old|what age)/i.test(normQuestion);
    if (askedAge) {
      const ageReply = norm.replace(
        /^\s*(?:si|sí)?[, ]*(?:los\s+\d+\s+)?(?:tienen?|son|are)?\s*/i,
        '',
      );
      const isAgeRange = /\bentre\s+\d{1,2}\s+y\s+\d{1,2}\s*(?:a[ñn]os|years?)\b/i.test(norm)
        || /\b\d{1,2}\s*(?:-|a|to)\s*\d{1,2}\s*(?:a[ñn]os|years?)\b/i.test(norm);
      const bareAgeList = !isAgeRange
        && /^\s*\d{1,2}(?:\s*(?:,|y|and)\s*\d{1,2})*\s*(?:a[ñn]os|years?)?\s*$/i.test(ageReply);
      const ageSource = isAgeRange
        ? ''
        : bareAgeList
          ? ageReply
          : [...norm.matchAll(/\b(\d{1,2})\s*(?:a[ñn]os|years?\s*old)\b/gi)]
          .filter(match => !/(?:(?:mas|más|mayor(?:es)?)\s+de|(?:over|under))\s*$/i.test(norm.slice(Math.max(0, match.index - 15), match.index)))
          .map(match => match[1])
          .join(' ');
      const ages = [...ageSource.matchAll(/\b(\d{1,2})\b/g)]
        .map(m => Number(m[1]))
        .filter(age => Number.isInteger(age) && age >= 0 && age <= 17)
        .slice(0, 4);
      if (ages.length > 0) fields.collected_child_ages_json = JSON.stringify(ages);
    }
  }

  if (lastQuestion && !fields.collected_travel_origin) {
    const askedOrigin = normQuestion != null
      && /de d[oó]nde|que ciudad|qu[eé] ciudad|ubicados|a cuantas horas|a cu[aá]ntas horas|distancia desde|where are you (?:coming|traveling) from|which city/i.test(normQuestion);
    if (askedOrigin) {
      const declared = extractDeclaredOrigin(norm);
      const bareReply = /^(?:desde\s+)?([A-Za-zÁÉÍÓÚÜÑñ]{3,30})\s*[.,!]?$/i.exec(norm.trim());
      const candidate = declared ?? cleanOriginCandidate(bareReply?.[1]);
      if (candidate && !NAME_BLACKLIST.test(candidate) && !TRANSPORT_OWN_PATTERNS.some(p => p.test(candidate))) {
        fields.collected_travel_origin = candidate;
      }
    }
  }

  if (existing._relative_date_token && typeof fields.collected_date === 'string' && (fields.collected_date as string).startsWith('_relative_ordinal_') && lastQuestion) {
    const n = parseInt((fields.collected_date as string).replace('_relative_ordinal_', ''), 10);
    if (!isNaN(n) && n > 0) {
      const datePattern = /\b(?:s[aá]bado|domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|saturday|sunday|monday|tuesday|wednesday|thursday|friday)\s+\d{1,2}\s+(?:de\s+)?\w+/gi;
      const dates = lastQuestion?.match(datePattern) ?? [];
      if (n <= dates.length) {
        fields.collected_date = dates[n - 1].toLowerCase();
      }
    }
    delete fields._relative_date_token;
  }

  // Date progression is engine/repo-owned via date_status. Here we only extract:
  // - explicit exact/month dates into collected_date
  // - deferral/options intent flags for the engine (no silent tentative_unknown write without status)
  const dateStatus = repos.conversation.getDateStatus(phone);
  const explicitDateDeferral = !fields.collected_date && isExplicitDateDeferral(norm);
  if (explicitDateDeferral) {
    fields._date_deferred = true;
  }
  if (!fields.collected_date && (dateStatus === 'asked' || (lastQuestion && isDateAskQuestion(lastQuestion)))) {
    const monthFound = MONTH_NAMES.find(m => norm.toLowerCase().includes(m));
    if (monthFound && !explicitDateDeferral) fields.collected_date = monthFound;
    if (isUncertainDateAnswer(norm) || isUncertainDateAnswer(message)) {
      fields._date_deferred = true;
      if (isDateOptionsRequest(norm) || isDateOptionsRequest(message)) fields._date_options_requested = true;
    }
  }

  const storedPlan = repos.conversation.getCollectedPlan(phone);
  const chosenSite = experience ? siteChoiceThisTurn(message, lastQuestion, experience) : null;
  const inboundBodies = [message, ...repos.message.getLastInboundBodies(phone, 20).map(row => row.body ?? '')];
  const preferredSiteId = chosenSite ?? (experience
    ? resolveSiteContext(experience, storedPlan, inboundBodies) ?? (storedPlan ? undefined : adOpenerSite(experience, inboundBodies))
    : undefined);
  if (experience) delete fields.collected_plan;
  if (experience && storedPlan && chosenSite) {
    const storedPlanObj = getPlans(experience).find(p => p.id === storedPlan);
    const storedSiteId = storedPlanObj?.siteId
      ?? getUnavailableSites(experience).find(site => site.planIds.includes(storedPlan))?.siteId;
    if (storedSiteId && storedSiteId !== chosenSite) {
      fields.collected_plan = getEquivalentPlan(experience, storedPlan, chosenSite);
    }
  }
  if (lastQuestion && !fields.collected_plan) {
    const askedPlan = /que plan|which plan|cual plan|2 dias|3 dias|2d|3d/i.test(lastQuestion);
    if (askedPlan) {
      const detectedPlan = experience ? detectPlan(norm, experience, preferredSiteId) : null;
      if (detectedPlan) fields.collected_plan = detectedPlan;
    }
  }

  const explicitPlan = experience ? detectPlan(planTypo(norm, lastQuestion) ?? norm, experience, preferredSiteId) : null;
  if (explicitPlan) fields.collected_plan = explicitPlan;

  if (!explicitPlan && experience) {
    const referencedPlan = resolvePlanReference(message, storedPlan, lastQuestion, experience, preferredSiteId);
    if (referencedPlan) fields.collected_plan = referencedPlan;
  }

  // "¿y cómo es el prime?" compares plans; it must not replace the plan already chosen.
  // With no stored plan it is still the first selection.
  if (storedPlan && isPlanQuestion(message) && (isPlanBrochureRequest(message) || !isPlanReference(message))) delete fields.collected_plan;

  // English "a 4-year-old girl" carries an age the list parser above does not read; the
  // age policy cue and the under-age alert need it stored like "una niña de 4 años".
  const contextAges = extractCustomerContext(norm).childAges;
  if (fields.collected_child_ages_json == null && contextAges && contextAges.length > 0) {
    fields.collected_child_ages_json = JSON.stringify(contextAges);
    if (typeof fields.collected_children !== 'number') fields.collected_children = contextAges.length;
  }

  const joiningChildren = announcedChildrenJoiningGroup(norm, fields, repos, phone);
  if (joiningChildren != null) {
    fields.collected_children = joiningChildren.children;
    fields.collected_people = joiningChildren.people;
  }

  return fields;
}

// The child must be announced as travelling: a bringing verb right before the child
// phrase ("tenemos una niña", "vamos con nuestro hijo", "también viene mi hija", "we also
// have a 4-year-old girl"). A bare mention is not a traveller: "Mi hija me recomendó el
// tour" and "la niña de la foto" must not add a paid spot to the quote.
const CHILD_PHRASE_ES = String.raw`(?:una?|mi|mis|nuestr[oa]s?|el|la|los|las|al|a la|\d{1,2}|dos|tres|cuatro)\s+(?:hij[oa]s?|ni[nñ][oa]s?|bebes?|nen[ea]s?|chiquit[oa]s?)`;
const CHILD_PHRASE_EN = String.raw`(?:a|an|my|our|the|\d{1,2}|two|three)\s+(?:\d{1,2}\s+years?\s+old\s+)?(?:sons?|daughters?|kids?|child|children|girls?|boys?|bab(?:y|ies)|toddlers?)`;
const DECLARED_CHILD = new RegExp(
  String.raw`\b(?:tenemos|tengo|llevamos|llevo|traemos|traigo|viaja|viajan|viene|vienen|va|van|vamos|voy|iremos|ire|ir|iria|iriamos)\s+(?:tambien\s+)?(?:con\s+)?${CHILD_PHRASE_ES}\b`
  + String.raw`|\bcon\s+${CHILD_PHRASE_ES}\b`
  + String.raw`|\b(?:we|i)\s+(?:also\s+)?(?:have|bring|are bringing|am bringing|travel with|are travelling with|are traveling with)\s+${CHILD_PHRASE_EN}\b`
  + String.raw`|\b(?:bringing|coming with|travelling with|traveling with|with)\s+${CHILD_PHRASE_EN}\b`,
);
// A gift or a child who is the subject of something else ("es un regalo para mi hija").
const CHILD_NOT_TRAVELLING = /\b(?:regalo|para (?:mi|nuestr[oa]) hij[oa]|gift|for my (?:son|daughter))\b/;
const CHILD_ALREADY_COUNTED = /\b(?:de ell[oa]s|de nosotr[oa]s|incluid[oa]s?|contando|entre ell[oa]s|uno es|una es|ya cont|including|one of (?:them|us)|already count)/;
const CHILD_WHAT_IF = /\b(?:y|pero|que tal)\s+si\b|\bsi\s+(?:llevamos|llevo|vamos|voy)\b|\bwhat if\b/;

/**
 * A child announced after the group was stored ("Pareja", then "Tenemos una niña de 4
 * años") joins the group: every child pays a full spot (catalog `agePolicy`). Live
 * 2026-12-13 a couple with a 4-year-old was quoted for 2 and told the child was free.
 * Only when the child is declared as travelling, this message names no total, the stored
 * group has no children yet, and the message neither says the child is already counted,
 * nor is a gift, nor asks a what-if.
 */
function announcedChildrenJoiningGroup(
  message: string,
  fields: Record<string, unknown>,
  repos: Repositories,
  phone: string,
): { people: number; children: number } | null {
  if (typeof fields.collected_people === 'number') return null;
  const norm = normalizeText(message);
  if (CHILD_WHAT_IF.test(norm) || CHILD_ALREADY_COUNTED.test(norm) || CHILD_NOT_TRAVELLING.test(norm)) return null;
  if (!DECLARED_CHILD.test(norm)) return null;
  const children = typeof fields.collected_children === 'number' && fields.collected_children > 0
    ? fields.collected_children
    : 1;
  const stored = repos.conversation.getByPhone(phone);
  const storedPeople = stored?.collected_people;
  if (typeof storedPeople !== 'number' || storedPeople <= 0) return null;
  if (typeof stored?.collected_children === 'number' && stored.collected_children > 0) return null;
  return { people: storedPeople + children, children };
}

export function reconstructFromHistory(repos: Repositories, phone: string, current: Record<string, unknown>, experience?: ActiveExperience): Record<string, unknown> {
  const fields = { ...current };
  const allInbound = repos.message.getLastInboundBodies(phone, 20);
  const need = {
    nombre: !fields.nombre,
    personas: !fields.personas,
    fecha: !fields.fecha,
    transporte: !fields.transporte,
    mascota: !fields.mascota,
    adultos: fields.adultos == null,
    ninos: fields.ninos == null,
    edadesNinos: fields.edadesNinos == null,
    origen: !fields.origen,
  };
  let scannedPlan: string | null = null;
  let planScanDone = false;
  let afterSiteChoice = false;
  for (const [index, row] of allInbound.entries()) {
    if (!row.body || (!need.nombre && !need.personas && !need.fecha && !need.transporte && !need.mascota
      && !need.adultos && !need.ninos && !need.edadesNinos && !need.origen && !scannedPlan)) continue;
    const extracted = extractBookingFields(row.body, experience);
    if (experience) {
      // A plan named before the destination ("quiero el pasadía", then "Chivor") takes the site chosen
      // later in the chat: the older slice alone has no site, and detectPlan needs one with two sites.
      const siteId = resolveSiteContext(experience, typeof current.plan === 'string' ? current.plan : null,
        allInbound.slice(index).map(item => item.body ?? ''))
        ?? resolveSiteContext(experience, null, allInbound.map(item => item.body ?? ''));
      const planId = detectPlan(row.body, experience, siteId);
      if (planId) extracted.collected_plan = planId;
      else delete extracted.collected_plan;
    }
    if (need.nombre && extracted.collected_name) { fields.nombre = extracted.collected_name; need.nombre = false; }
    if (need.personas && extracted.collected_people) { fields.personas = extracted.collected_people; need.personas = false; }
    if (need.fecha && extracted.collected_date && !declinesDate(row.body)) { fields.fecha = extracted.collected_date; need.fecha = false; }
    if (need.transporte && extracted.collected_transport_need) { fields.transporte = extracted.collected_transport_need; need.transporte = false; }
    if (need.mascota && extracted.collected_pet) { fields.mascota = extracted.collected_pet; need.mascota = false; }
    if (need.adultos && typeof extracted.collected_adults === 'number') { fields.adultos = extracted.collected_adults; need.adultos = false; }
    if (need.ninos && typeof extracted.collected_children === 'number') { fields.ninos = extracted.collected_children; need.ninos = false; }
    if (need.edadesNinos && typeof extracted.collected_child_ages_json === 'string') {
      const ages = parseChildAges(extracted.collected_child_ages_json);
      if (ages) { fields.edadesNinos = ages; need.edadesNinos = false; }
    }
    if (need.edadesNinos && typeof extracted.collected_children === 'number') {
      need.edadesNinos = false;
    }
    if (need.origen && extracted.collected_travel_origin) { fields.origen = extracted.collected_travel_origin; need.origen = false; }
    // With a plan already chosen, a past plan question ("¿cómo es el prime?") only
    // compared plans: skip it and keep scanning older messages.
    const comparedPlans = typeof fields.plan === 'string' && isPlanQuestion(row.body)
      && (isPlanBrochureRequest(row.body) || !isPlanReference(row.body));
    if (!planScanDone && !comparedPlans) {
      if (typeof extracted.collected_plan === 'string') {
        // Past a destination choice, only a plan named without a site ("quiero el pasadía", then
        // "Chivor") is the lead's plan (2.5.1). One tied to the other site ("prime en Chivor", then
        // "mejor en Coscuez") is not carried over.
        if (!afterSiteChoice || (experience && detectSite(row.body, experience) == null)) scannedPlan = extracted.collected_plan;
        planScanDone = true;
      } else if (experience && typeof fields.plan !== 'string' && !isPlanReference(row.body)
        && detectSiteChoice(row.body, experience) !== null) {
        afterSiteChoice = true;
      } else if (isPlanReference(row.body) || (experience && detectSiteChoice(row.body, experience) !== null)) {
        // Newest-first: a plan reference newer than any keyword mention means the
        // stored plan came from that switch; older keyword mentions must not revert it.
        planScanDone = true;
      }
    }
  }
  // A history keyword never moves the stored plan to another site: only
  // contextAwareExtract switches sites, because only it sees the bot's question.
  const planSite = (planId: unknown): string | undefined =>
    experience ? getPlans(experience).find(plan => plan.id === planId)?.siteId : undefined;
  if (scannedPlan && typeof fields.plan === 'string' && scannedPlan !== fields.plan
    && planSite(scannedPlan) === planSite(fields.plan)) {
    fields.plan = scannedPlan;
  }
  if (!fields.plan && scannedPlan && !repos.conversation.getSelectedExperienceId(phone)) {
    fields.plan = scannedPlan;
  }
  return fields;
}

export function buildDbQualification(collected: Record<string, unknown>): MergedQualification {
  const rawStatus = collected.dateStatus;
  const dateStatus = rawStatus === 'unasked' || rawStatus === 'asked' || rawStatus === 'deferred'
    || rawStatus === 'options_offered' || rawStatus === 'selected' || rawStatus === 'window'
    ? rawStatus
    : undefined;
  return {
    nombre: collected.nombre,
    plan: collected.plan,
    personas: collected.personas,
    fecha: collected.fecha,
    dateStatus,
    transporte: collected.transporte,
    mascota: collected.mascota,
  };
}

export function getCollectedFields(repos: Repositories, phone: string): Record<string, unknown> {
  return repos.conversation.getCollectedFields(phone);
}

export interface TurnLanguage {
  /** es | en: drives the deterministic copy. Any other language falls back to English. */
  language: SupportedLanguage;
  /** Language the reply is written in: es, en, or another code from the language detector. */
  replyLanguage: string;
  /** The customer switched language on this message: reply in the new language, unannounced. */
  switched: boolean;
}

/** The customer's last message before this one, or null. The current text is excluded. */
function previousCustomerMessage(repos: Repositories, phone: string, message: string): string | null {
  const history = repos.message.getRecentMessages(phone, 12);
  // Some paths store the inbound before the engine runs: drop it once, so a repeated
  // "Hi" (same text as the previous message) still counts as two in a row.
  if (history.at(-1)?.role === 'user' && history.at(-1)?.content === message) history.pop();
  return history.filter(entry => entry.role === 'user').at(-1)?.content ?? null;
}

function sameLanguageAsPrevious(repos: Repositories, phone: string, message: string, lang: string): boolean {
  const previous = previousCustomerMessage(repos, phone, message);
  return previous != null && detectMessageLanguage(previous)?.lang === lang;
}

/**
 * One message in another language ("Should I just do just him? I have a cat") is answered
 * in it, but does not own the chat: the next neutral answer ("No", "ok") goes back to the
 * language the customer used before it. Live 2026-12-22 that "No" got an English fixed reply.
 */
function strayLanguageSwitch(repos: Repositories, phone: string, message: string, stored: string): string | null {
  const earlier = repos.message.getLastInboundBodies(phone, 6)
    .map(row => row.body ?? '')
    .filter((body, index) => !(index === 0 && body === message))
    .map(body => ({ lang: detectMessageLanguage(body)?.lang ?? null, asked: detectExplicitLanguageSwitch(body) !== null || detectAdOpenerLanguage(body) !== null }))
    .filter(entry => entry.lang !== null || entry.asked);
  const [latest, ...before] = earlier;
  if (!latest || latest.asked || latest.lang !== stored || before.length < 2) return null;
  const previous = before[0].lang;
  return previous !== null && previous !== stored && before[1].lang === previous ? previous : null;
}

/**
 * Reply language for this turn. Order: an explicit request, then a new ad opener, then
 * the message itself. A message with two or more words of another language switches at
 * once ("Entre el basic y el core" in an English chat). A single word ("En pareja!",
 * "Hi") switches only when the customer's previous message was in that language too,
 * so one stray word never flips the chat. Bare answers ("ok", "sí", "2") never switch.
 */
export function resolveTurnLanguage(repos: Repositories, phone: string, message: string): TurnLanguage {
  const stored = repos.conversation.getReplyLanguage(phone) ?? repos.conversation.getLanguage(phone);
  const explicit = detectExplicitLanguageSwitch(message);
  // A new ad opener in the other language outranks the stored one (live 2026-11-02:
  // "P410 Hi! I'd like the PRIME…" from a former Spanish lead was answered in Spanish).
  const forced = explicit ?? detectAdOpenerLanguage(message);
  const detected = detectMessageLanguage(message);

  let replyLanguage: string;
  if (forced) {
    replyLanguage = forced;
  } else if (!stored) {
    // First contact keeps the original es/en scoring (e.g. "stop" is English there);
    // the wider detector only decides languages that scoring does not know.
    replyLanguage = detectLanguageOrNull(message) ?? detected?.lang ?? 'es';
  } else if (detected?.strong) {
    replyLanguage = detected.lang;
  } else if (detected && sameLanguageAsPrevious(repos, phone, message, detected.lang)) {
    replyLanguage = detected.lang;
  } else {
    replyLanguage = strayLanguageSwitch(repos, phone, message, stored) ?? stored;
  }

  return {
    language: replyLanguage === 'es' ? 'es' : 'en',
    replyLanguage,
    switched: stored != null && replyLanguage !== stored,
  };
}

export function resolveLanguage(repos: Repositories, phone: string, message: string): SupportedLanguage {
  return resolveTurnLanguage(repos, phone, message).language;
}

const COP_AMOUNT = /(?:\$\s*|COP\s*)?(\d{1,3}(?:[.,']\d{3})+|\d{6,})(?:\s*(?:COP|pesos))?/gi;
/**
 * Spoken forms: "1,44 millones", "$1.4M", "1 millón 440 mil", "620 mil", "$620k". A figure
 * the guard cannot read is a figure it cannot block.
 */
const COP_SPOKEN = /\b(\d{1,3}(?:[.,]\d{1,3})?)\s*[Mm]ill(?:ones|[oó]n|ions?)(?:\s+(?:y\s+)?(\d{1,3})\s*mil\b)?|\$\s*(\d{1,3}(?:[.,]\d{1,3})?)\s*M\b|\b(\d{2,3})\s*mil\b|\$\s*(\d{2,3})\s*[kK]\b/g;

function copFigures(reply: string) {
  const found: Array<{ start: number; end: number; amount: number }> = [];
  for (const match of reply.matchAll(COP_SPOKEN)) {
    const [, millions, thousandsAfter, dollarMillions, thousands, kilo] = match;
    const amount = millions != null
      ? Math.round(Number.parseFloat(millions.replace(',', '.')) * 1_000_000) + (thousandsAfter ? Number(thousandsAfter) * 1000 : 0)
      : dollarMillions != null
        ? Math.round(Number.parseFloat(dollarMillions.replace(',', '.')) * 1_000_000)
        : Number(thousands ?? kilo) * 1000;
    found.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, amount });
  }
  for (const match of reply.matchAll(COP_AMOUNT)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (found.some(span => start < span.end && end > span.start)) continue;
    found.push({ start, end, amount: Number.parseInt(match[1].replace(/[.,']/g, ''), 10) });
  }
  return found
    .sort((a, b) => a.start - b.start)
    .filter(({ amount }) => Number.isFinite(amount) && amount >= 100_000);
}

export function extractCopAmounts(reply: string): number[] {
  return copFigures(reply).map(entry => entry.amount);
}

/** Keep every figure for the safety guard, but never match a vehicle or extra to a plan card. */
export function planQuoteAmounts(reply: string): number[] {
  const figures = copFigures(reply);
  return figures.filter(({ start, end }, index) => {
    const before = reply.slice(figures[index - 1]?.end ?? 0, start).split(/[.!?;\n]/).at(-1) ?? '';
    const after = normalizeText(reply.slice(end, figures[index + 1]?.start));
    if (/^(?:por vehiculo|per vehicle|por carro|per car|(?:de|for|por) (?:el |the )?(?:transporte|transportation|transport|traslado|transfer|noche adicional|extra night))\b/.test(after)) return false;
    const label = normalizeText(before).replace(/\b(?:sin transporte|without transport(?:ation)?)\b/g, '');
    return !/\b(?:transporte|traslado|transportation|transport|transfer|vehiculo|vehicle|noche (?:adicional|previa|de llegada)|(?:extra|arrival) night|adicional|add on)\b(?!.*\bplan\b)/.test(label);
  }).map(entry => entry.amount);
}

/**
 * Every plan whose total for `people` appears in the reply, in the order the reply
 * first names each total. Empty when people is unknown or no total matches.
 */
export function detectQuotedPlans(
  reply: string,
  experience: ActiveExperience,
  people: number | null | undefined,
  preferredSiteId?: string | null,
): string[] {
  if (!people || people < 1) return [];
  return matchPlanTotals(planQuoteAmounts(reply), experience, people, preferredSiteId);
}

export function matchPlanTotals(
  amounts: number[],
  experience: ActiveExperience,
  people: number,
  preferredSiteId?: string | null,
): string[] {
  if (amounts.length === 0) return [];
  return getPlans(experience)
    .filter(plan => !preferredSiteId || plan.siteId === preferredSiteId)
    .map(plan => ({ id: plan.id, total: calculatePriceQuote(experience, { planId: plan.id, people })?.planTotal }))
    .filter((entry): entry is { id: string; total: number } => entry.total != null && amounts.includes(entry.total))
    .sort((a, b) => amounts.indexOf(a.total) - amounts.indexOf(b.total))
    .map(entry => entry.id);
}

/** The single plan whose total for `people` appears in the reply; null when none or several do. */
export function detectQuotedPlan(
  reply: string,
  experience: ActiveExperience,
  people: number | null | undefined,
  preferredSiteId?: string | null,
): string | null {
  const quoted = detectQuotedPlans(reply, experience, people, preferredSiteId);
  return quoted.length === 1 ? quoted[0] : null;
}

/**
 * The single site the reply names, when the customer also named it in one of
 * `recentInbounds`. Null when the reply names no site or several.
 */
export function siteNamedRecently(
  reply: string,
  recentInbounds: readonly string[],
  experience: ActiveExperience,
): string | null {
  const replySite = detectSite(reply, experience);
  if (!replySite) return null;
  return recentInbounds.some(body => detectSite(body, experience) === replySite) ? replySite : null;
}

/**
 * The plan whose card a brochure request asks for. The target site is the single
 * site the message names, else the conversation site. The anchor is the stored
 * plan's same-tier counterpart in the target site (the stored plan itself when the
 * site is unchanged). Resolution order:
 * 1. A plan named in the message.
 * 2. "del otro plan" — the target site's other plan relative to the anchor.
 * 3. A plan reference ("ese plan", "esa") relative to the anchor.
 * 4. The plan the last bot message quoted for the target site.
 * 5. The anchor.
 * 6. The target site's only plan.
 * 7. The stored plan when the site is unchanged; null for a different site, so a
 *    card from the wrong site never ships.
 */
export function resolveBrochurePlanId(
  message: string,
  currentPlanId: string | null | undefined,
  lastBotQuestion: string | null | undefined,
  experience: ActiveExperience,
  conversationSiteId: string | undefined,
  people?: number | null,
): string | null {
  const namedSite = detectSite(message, experience);
  const isDifferentSite = namedSite !== null && namedSite !== conversationSiteId;
  const targetSiteId = isDifferentSite ? namedSite : conversationSiteId;
  if (!targetSiteId) return currentPlanId ?? null;

  const plansInSite = getPlans(experience).filter(plan => plan.siteId === targetSiteId);
  if (!plansInSite.length) return isDifferentSite ? null : currentPlanId ?? null;

  const namedPlan = detectPlan(message, experience, targetSiteId);
  if (namedPlan) return namedPlan;

  const storedPlan = plansInSite.find(plan => plan.id === currentPlanId);
  const anchor = storedPlan?.id ?? (currentPlanId ? getEquivalentPlan(experience, currentPlanId, targetSiteId) : null);
  const norm = normalizeText(message);
  if (anchor && BROCHURE_OTHER_PLAN.test(norm) && !PLAN_REFERENCE_NEGATION.test(norm)) {
    // Unique only on a two-plan site. With more it is ambiguous, and falling through
    // would ship the stored plan's card in answer to a request for a different one.
    return plansInSite.length === 2 ? plansInSite.find(plan => plan.id !== anchor)?.id ?? null : null;
  }

  if (anchor) {
    const referenced = resolvePlanReference(message, anchor, lastBotQuestion ?? null, experience, targetSiteId);
    if (referenced) return referenced;
  }

  if (lastBotQuestion && typeof people === 'number') {
    const quoted = detectQuotedPlan(lastBotQuestion, experience, people, targetSiteId);
    if (quoted) return quoted;
  }

  if (anchor) return anchor;
  if (plansInSite.length === 1) return plansInSite[0].id;
  return isDifferentSite ? null : currentPlanId ?? null;
}
