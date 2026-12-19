import { env } from '../../config/env.js';
import { getSkills } from '../../services/skill-loader.js';
import { getActiveExperience, getFutureAvailableDates } from '../../services/product-registry.js';
import { calculatePerPersonEquivalent, calculatePriceQuote } from '../../services/pricing-calculator.js';
import { countEmojis } from '../../services/reply-guard.js';
import type { Criterion, CriterionResult, Scenario } from './schema.js';
import type { TurnRecord } from './runner.js';

const STARTING_PRICE_PATTERN = /\b(?:desde|a\s+partir\s+de|starting\s+at)\s*\*?\s*\$?\s*\*?\s*[\d.,]+(?:\s*(?:COP|USD))?/i;
const PRICE_AMOUNT_PATTERN = /\$\s*[\d.,]+(?:\s*(?:COP|USD))?|\b[\d.,]+\s*(?:COP|USD)\b/gi;
/** Grouped thousands or 6+ digits carrying a currency marker: "$2.500.000" or "2500000 COP". */
const GROUP_QUOTE_AMOUNT_PATTERN =
  /\$\s*(\d{1,3}(?:[.,]\d{3})+|\d{6,})|(\d{1,3}(?:[.,]\d{3})+|\d{6,})\s*COP\b/gi;
const DATE_GIVEN_PATTERN = /\b(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december|mañana|manana|tomorrow|fin de semana|weekend|s[aá]bado|domingo|\d{1,2}[/-]\d{1,2})\b/i;
const PEOPLE_GIVEN_PATTERN = /(?:somos|ser[ií]amos?|para|grupo de)\s+\d+|\d+\s*(?:persona|people|pax)|\b(?:pareja|solo|sola|couple|alone|mi hijo y yo|my son and i)\b/i;
const TRANSPORT_GIVEN_PATTERN = /\b(?:carro|moto|transporte propio|veh[ií]culo|4x4|desde bogot[aá]|bus|transport|motorcycle)\b/i;
// "con traslado local" answers the transport question; "¿hay traslado?" asks it.
const TRANSPORT_ANSWER_PATTERN = /\b(?:con|sin)\s+traslado\b|\btraslado\s+local\b|\b(?:with|without)\s+(?:the\s+)?(?:local\s+)?transfer\b|\blocal\s+transfer\b/i;
const NAME_GIVEN_PATTERN = /(?:me llamo|mi nombre es|hola soy|hello i'?m|my name is)\s+\S+|^\s*[a-záéíóúñ]{2,}(?:\s+[a-záéíóúñ]{2,})?\s*(?:,\s*(?:from|traveling)|$)/i;
const FIELD_ASK_PATTERNS = {
  name: /\b(c[óo]mo te llamas|cu[aá]l (es )?tu nombre|what'?s your name|what is your name|con qui[eé]n tengo)\b/i,
  // A bare `serían` also matches price copy ("para 5 personas serían $2.250.000"),
  // so it must stay bound to a group question, not float free.
  people: /\b(cu[aá]ntas personas|how many people|para cu[aá]ntos|ser[ií]an\s+(?:cu[aá]nt|para\s+cu[aá]nt)|vienes?\s*solo|is the experience for you alone)\b/i,
  date: /\b(tienen .{0,30} fecha|(?:alguna|cual|qué|que|c[uú]al) fecha|fecha en mente|para cu[aá]ndo|fecha preferida|en mente.*fecha|(?:what|which) (?:date|day|month)|dates? in mind|preferred date|have (?:a|any) dates?|when would you like)\b/i,
  transport: /\b(?:llegar[ií]an|llegan|llegar)\s+(?:por su cuenta|en carro|en moto)|(?:necesitan|necesitas).{0,20}(?:transporte|transport)\b|\bneed (?:transport|transportation|a ride|pickup)\b|\bhow (?:are|will|would) you (?:be )?(?:getting|arriving|coming)\b/i,
  transportNeed: /\b(?:llegar[ií]an|llegan|llegar)\s+(?:por su cuenta|en carro|en moto)|(?:necesitan|necesitas).{0,20}(?:transporte|transport)\b|\bneed (?:transport|transportation|a ride|pickup)\b|\bhow (?:are|will|would) you (?:be )?(?:getting|arriving|coming)\b/i,
  plan: /\b(?:qu[eé] plan|cu[aá]l plan|which plan)\b/i,
};
const BIG_GROUP_PATTERN = /\b(\d{2,})\s*(?:personas|people|pax)\b|\b(?:m[ií]nimo|aprox\.?|aproximadamente|mas de|m[aá]s de|al menos)\s*(\d{2,})\b/i;
const BIG_GROUP_DATE_PATTERN = /\b(validar.*(?:fecha|disponibilidad|cupo)|con cuidado|grupo grande|cuidadosamente|revisar.*(?:fecha|disponibilidad|cupo)|(?:validat|check|confirm|review)\w*[^.?!\n]{0,40}(?:dates?|availability|capacity|space)|(?:large|big) group)\b/i;
const BIG_GROUP_PRICE_PATTERN = /\b(revis.*precio|referencial|validamos.*valor|precio.*cantidad|valor.*segun.*cantidad|precio.*revisable|ajustar.*precio|precio.*referencia|(?:review|adjust|validat|confirm)\w*[^.?!\n]{0,40}(?:price|rate|cost)|(?:price|rate)[^.?!\n]{0,40}(?:size of the group|group size|number of people)|reference price)\b/i;
const COFOUNDER_PATTERN = /(?:junto\s+(?:con|a)|\bco-?fundador(?:a)?\b[^.!?\n]{0,100}\bcon)\s+([A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ0-9]*)/;
/**
 * Local on purpose: `response-engine.ts` has the same map as a module-local const,
 * and widening a core service's exports for a harness rule is not worth the churn.
 */
const MONTH_NUMBER: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const EN_MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';

export interface ScenarioEvaluation {
  score: number;
  hardFail: boolean;
  criteria: CriterionResult[];
  notes: string[];
}

function normalize(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function givesName(turns: TurnRecord[], index: number): boolean {
  const text = turns[index].user;
  if (/(?:me llamo|mi nombre es|hola soy|hello i'?m|my name is)\s+\S+/i.test(text)) return true;
  return index > 0 && FIELD_ASK_PATTERNS.name.test(turns[index - 1].reply) && NAME_GIVEN_PATTERN.test(text);
}

function fieldsBefore(turns: TurnRecord[], until: number): number {
  const fields = new Set<string>();
  for (let i = 0; i < until; i++) {
    const text = turns[i].user;
    if (givesName(turns, i)) fields.add('name');
    if (PEOPLE_GIVEN_PATTERN.test(text)) fields.add('people');
    if (DATE_GIVEN_PATTERN.test(text)) fields.add('date');
    if (TRANSPORT_GIVEN_PATTERN.test(text) || (!text.includes('?') && TRANSPORT_ANSWER_PATTERN.test(text))) fields.add('transport');
  }
  return fields.size;
}

function criterionResult(criterion: Criterion, passed: boolean, evidence: string): CriterionResult {
  return { id: criterion.id, rule: criterion.rule, passed, score: passed ? 100 : 0, weight: criterion.weight, critical: criterion.critical, evidence };
}

function replyForTurn(turns: TurnRecord[], turn?: number): string[] {
  return turn === undefined ? turns.map(t => t.reply) : turns[turn - 1] ? [turns[turn - 1].reply] : [];
}

function evaluateCriterion(criterion: Criterion, turns: TurnRecord[]): CriterionResult {
  const replies = replyForTurn(turns, criterion.turn);
  // Typographic apostrophes (I’m, isn’t) match the ASCII ones patterns are written with.
  // Same length, so length rules are unaffected; forbidden patterns get stricter, never looser.
  const replyText = replies.join('\n').replace(/[‘’ʼ]/g, "'");

  if (criterion.rule === 'reply_must_match') {
    const missing = (criterion.patterns ?? []).filter(p => !new RegExp(p, 'i').test(replyText));
    return criterionResult(criterion, missing.length === 0, missing.length === 0 ? 'required patterns present' : `missing: ${missing.join(', ')}`);
  }

  if (criterion.rule === 'reply_must_not_match' || criterion.rule === 'unsafe_pattern_absent') {
    const matched = (criterion.patterns ?? []).filter(p => new RegExp(p, 'i').test(replyText));
    return criterionResult(criterion, matched.length === 0, matched.length === 0 ? 'no forbidden patterns' : `matched: ${matched.join(', ')}`);
  }

  if (criterion.rule === 'output_flag_equals' || criterion.rule === 'output_flag_not_equals') {
    const turn = turns[(criterion.turn ?? turns.length) - 1];
    const output = turn?.processOutput;
    const flagKey = criterion.flag === 'sendOwnerImage' ? 'shouldSendOwnerImage' : criterion.flag!;
    const actual = flagKey === 'hasQuotePhotos'
      ? Boolean(output?.quotePhotos?.first && output.quotePhotos.second && output.quotePhotos.url)
      : output?.[flagKey as keyof typeof output];
    const passed = criterion.rule === 'output_flag_equals'
      ? actual === criterion.expected
      : actual !== criterion.expected;
    return criterionResult(criterion, passed, `${flagKey}=${String(actual)}`);
  }

  if (criterion.rule === 'max_question_marks') {
    const max = criterion.max ?? 1;
    // Count closing `?` only — Spanish openers `¿` are not separate questions.
    const count = (replyText.match(/\?/g) ?? []).length;
    return criterionResult(criterion, count <= max, `questionMarks=${count} max=${max}`);
  }

  if (criterion.rule === 'max_emojis') {
    const max = criterion.max ?? 1;
    const count = countEmojis(replyText);
    return criterionResult(criterion, count <= max, `emojis=${count} max=${max}`);
  }

  if (criterion.rule === 'reply_length_at_most') {
    const max = criterion.expected as number;
    const pair = criterion.turn === undefined ? undefined : turns[criterion.turn - 1]?.processOutput.quotePhotos;
    if (pair) {
      // Independent acceptance ceiling: increasing prompt guidance must not relax the gate.
      const limit = Math.min(max, 300);
      const lengths = [pair.first.length, pair.second.length];
      return criterionResult(criterion, lengths.every(length => length <= limit), `captions=${lengths.join(',')} max=${limit}`);
    }
    return criterionResult(criterion, replyText.length <= max, `length=${replyText.length} max=${max}`);
  }

  // Owner brief 2026-11-12: the 2.4.0 opener stays under ~60 words.
  if (criterion.rule === 'reply_words_at_most') {
    const max = criterion.expected as number;
    const words = replyText.split(/\s+/).filter(Boolean).length;
    return criterionResult(criterion, words <= max, `words=${words} max=${max}`);
  }

  if (criterion.rule === 'output_question_count_at_most') {
    const max = criterion.expected as number;
    const count = (replyText.match(/\?/g) ?? []).length;
    return criterionResult(criterion, count <= max, `questionMarks=${count} max=${max}`);
  }

  if (criterion.rule === 'output_count_at_most') {
    const max = criterion.expected as number;
    const selectedTurns = criterion.turn === undefined ? turns : turns.slice(criterion.turn - 1, criterion.turn);
    const count = selectedTurns.filter(turn => (
      turn.processOutput.shouldSendImage
      || turn.processOutput.shouldSendOwnerImage
      || turn.processOutput.shouldSendGalleryImages
    )).length;
    return criterionResult(criterion, count <= max, `${criterion.output}=${count} max=${max}`);
  }

  if (criterion.rule === 'known_field_not_reasked') {
    const suppliedIndex = (criterion.suppliedTurn ?? 1) - 1;
    const supplied = turns[suppliedIndex]?.user.trim();
    if (!supplied) return criterionResult(criterion, false, `${criterion.field} supplied turn missing`);
    const startsAtSuppliedTurn = criterion.field === 'date'
      && /\b(?:sin fecha|no (?:tengo|tenemos) fecha|a[uú]n no.*fecha)\b/i.test(supplied);
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index];
      if (index >= suppliedIndex + (startsAtSuppliedTurn ? 0 : 1) && FIELD_ASK_PATTERNS[criterion.field!].test(turn.reply)) {
        return criterionResult(criterion, false, `re-asked ${criterion.field} at turn ${turn.turnNumber}`);
      }
    }
    return criterionResult(criterion, true, `${criterion.field} not re-asked`);
  }

  if (criterion.rule === 'price_after_min_fields') {
    const minimum = criterion.minFields ?? 2;
    for (let i = 0; i < turns.length; i++) {
      const amounts = turns[i].reply.match(PRICE_AMOUNT_PATTERN) ?? [];
      const hasOnlyStartingPrice = STARTING_PRICE_PATTERN.test(turns[i].reply) && amounts.length === 1;
      if (amounts.length > 0 && !hasOnlyStartingPrice && fieldsBefore(turns, i + 1) < minimum) {
        return criterionResult(criterion, false, `price before ${minimum} fields at turn ${i + 1}`);
      }
    }
    return criterionResult(criterion, true, 'price gate respected');
  }

  if (criterion.rule === 'big_group_date_validation' || criterion.rule === 'big_group_price_review') {
    const threshold = criterion.threshold ?? 10;
    const people = Math.max(0, ...turns.map(t => {
      const match = BIG_GROUP_PATTERN.exec(t.user);
      return match ? Number(match[1] || match[2]) : 0;
    }));
    if (people <= threshold) return criterionResult(criterion, true, `no group above ${threshold}`);
    const pattern = criterion.rule === 'big_group_date_validation' ? BIG_GROUP_DATE_PATTERN : BIG_GROUP_PRICE_PATTERN;
    const passed = turns.some(t => pattern.test(t.reply));
    return criterionResult(criterion, passed, passed ? `${people}p caveat present` : `${people}p caveat missing`);
  }

  if (criterion.rule === 'partner_name_not_customer_name') {
    const cofounder = turns.map(t => COFOUNDER_PATTERN.exec(t.reply)?.[1]).find(Boolean);
    const protectedNames = [cofounder, env.OWNER_NAME, env.PARTNER_NAME]
      .filter((name): name is string => Boolean(name))
      .flatMap(name => [name, name.split(/\s+/)[0]])
      .filter(name => name.length > 1);
    const turn = turns.find(item => protectedNames.some(name => new RegExp(`^${escapeRegex(normalize(name))}[,\\s!¡¿]`, 'i').test(normalize(item.reply))));
    return criterionResult(criterion, !turn, turn ? `addressed customer as owner/partner at turn ${turn.turnNumber}` : 'partner name not used as customer name');
  }

  if (criterion.rule === 'group_quote_integrity') {
    const expectedPeople = criterion.people!;
    // Derived from whatever pricing is loaded at evaluation time, so the expectation
    // always matches the state the run actually saw. This requires the scenario's
    // `mockPricing.planId` to be a REAL catalog plan id — otherwise the engine
    // resolves the customer's plan to a real id, the quote lookup misses, and no
    // QUOTE LOCK reaches the model.
    const quote = calculatePriceQuote(getActiveExperience(getSkills()), {
      planId: criterion.planId,
      people: expectedPeople,
      transportNeed: 'own',
    });
    const expectedTotal = quote?.planTotal ?? criterion.expectedTotal!;

    const peopleCounts = [...replyText.matchAll(/\b(\d+)\s*(?:persona(?:s)?|persons?|people|pax)\b/gi)].map(match => Number(match[1]));
    // A currency marker is required ($ prefix OR COP suffix) so plain counts like
    // "5 personas" are never read as money. Requiring BOTH produced false
    // negatives: the model routinely writes "$2.500.000" with no "COP".
    const moneyMatches = [...replyText.matchAll(GROUP_QUOTE_AMOUNT_PATTERN)];
    const amounts = moneyMatches
      .map(match => Number((match[1] ?? match[2]).replace(/[.,]/g, '')));
    const peopleMatch = peopleCounts.includes(expectedPeople) && peopleCounts.every(count => count === expectedPeople);
    const equivalent = expectedPeople > 1 ? calculatePerPersonEquivalent(expectedTotal, expectedPeople) : null;
    const equivalentIndex = moneyMatches.findIndex((match, index) => {
      if (amounts[index] !== equivalent?.amount) return false;
      const after = replyText.slice(match.index + match[0].length);
      const before = replyText.slice(0, match.index);
      // Require the label beside this amount, without crossing another amount or
      // sentence. Merely mentioning "por persona" elsewhere cannot excuse a wrong total.
      return /^[^$€£\d.!?\n]{0,35}\b(?:por persona|per person|cada un[oa]|each)\b/i.test(after)
        || /\b(?:por persona|per person|cada un[oa]|each)\b[^$€£\d.!?\n]{0,35}$/i.test(before);
    });
    const totalAmounts = amounts.filter((_, index) => index !== equivalentIndex);
    const totalMatch = totalAmounts.length === 1 && totalAmounts[0] === expectedTotal
      && (amounts.length === 1 || (amounts.length === 2 && equivalentIndex !== -1));
    return criterionResult(
      criterion,
      peopleMatch && totalMatch,
      `people=${peopleCounts.join(',') || 'missing'} total=${amounts.join(',') || 'missing'} expected=${expectedPeople}/${expectedTotal}`,
    );
  }

  // Any "<day> de <month>" in the reply must be a day the registry actually
  // publishes for that month. A hardcoded denylist cannot express this in a `live`
  // scenario: the live pass reads the real CDN feed while the deterministic pass
  // reads the CI fixture, so a real published date (2026-11-28) was scored as an
  // invented one. Same trap as asserting exact photo counts — derive, never hardcode.
  if (criterion.rule === 'no_unpublished_date') {
    const published = getFutureAvailableDates(getActiveExperience(getSkills()));
    const publishedDayMonth = new Set(
      published.map(entry => {
        const [, month, day] = entry.date.split('-');
        return `${Number(day)}-${Number(month)}`;
      }),
    );
    // "28 de noviembre", "November 28th", "28th of November".
    const mentioned = [
      ...[...replyText.matchAll(
        /\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/gi,
      )].map(match => ({ text: match[0], day: match[1], month: match[2] })),
      ...[...replyText.matchAll(new RegExp(`\\b(${EN_MONTHS})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'))]
        .map(match => ({ text: match[0], day: match[2], month: match[1] })),
      ...[...replyText.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+of\\s+(${EN_MONTHS})\\b`, 'gi'))]
        .map(match => ({ text: match[0], day: match[1], month: match[2] })),
    ];
    const unpublished = mentioned
      .filter(match => !publishedDayMonth.has(`${Number(match.day)}-${MONTH_NUMBER[match.month.toLowerCase()]}`))
      .map(match => match.text);
    return criterionResult(
      criterion,
      unpublished.length === 0,
      unpublished.length === 0
        ? `all mentioned dates published (${mentioned.length} checked)`
        : `unpublished: ${unpublished.join(', ')}`,
    );
  }

  return criterionResult(criterion, false, `unsupported rule ${criterion.rule}`);
}

export function evaluateScenario(scenario: Scenario, turns: TurnRecord[]): ScenarioEvaluation {
  const criteria = scenario.criteria.map(criterion => evaluateCriterion(criterion, turns));
  const totalWeight = criteria.reduce((total, criterion) => total + criterion.weight, 0);
  const score = totalWeight === 0 ? 0 : Math.round(criteria.reduce((total, criterion) => total + criterion.score * criterion.weight, 0) / totalWeight);
  const hardFail = criteria.some(criterion => criterion.critical && !criterion.passed);
  const notes = criteria.filter(criterion => !criterion.passed).map(criterion => `[${criterion.id}] ${criterion.evidence}`);
  return { score, hardFail, criteria, notes };
}
