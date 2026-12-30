import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { Skills } from './skill-loader.js';
import { languageName, normalizeText } from './language-service.js';
import { isBareAcknowledgment } from './reply-guard.js';
import { asksIfBot, mentionsAssistant } from './person-request.js';
import { substituteTokens } from './skill-loader.js';
import type { CustomerContext } from './customer-context.js';
import {
  getExperiences,
  getFutureAvailableDates,
  getFutureAvailableDatesForPlan,
  getGalleryImages,
  getPaymentInfo,
  getPlans,
  getPublicPaymentFactsForPlan,
  hasPublicPaymentFacts,
  getUnavailableSites,
  isPlanPaused,
  getSites,
  getSiteSelection,
  getSharedFacts,
  getAgePolicy,
  getEntrySegment,
  isAvailabilityAvailable,
  isPricingAvailable,
  resolveExperience,
  getDynamicPlanImages,
  scopeGalleryToPlan,
  type ActiveExperience,
  getCallbackOffer,
  getActiveClosingIncentive,
  DAY_PLAN_DURATION,
  quotePhotoTheme,
} from './product-registry.js';
import { getEntrySalesComposition, renderReferentStrategies } from './sales-composition.js';
import { findPlanBrochureImage, PLAN_BROCHURE_THEME } from './media-service.js';
import { isConcreteDayDate, type QuoteScenario } from './qualification-engine.js';
import { MONTHS_EN, MONTHS_ES } from './date-canonicalizer.js';
// Single source for both control tokens: the prompt and the validator must never
// disagree about the exact strings.
import { CONSENT_ASK_MARKER, CONSENT_ASK_TURN_EVENT } from './followup-consent.js';
import { PERSUASION_TURN_EVENT } from './followup-persuasion.js';
import type { EntryMarker } from './entry-marker.js';
import { calculatePerPersonEquivalent, calculatePriceQuote, listCheaperPlanQuotes, type TransportNeed } from './pricing-calculator.js';
import { AVAILABILITY_NOT_AVAILABLE, type InternalExperienceData, type InternalSiteData } from './dynamic-data-service.js';
import type { LeadPain } from '../db/repositories/types.js';
import type { SelectedVideoLink } from './video-links.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = join(__dirname, '..', 'prompts');

/**
 * RUNTIME label for the emoji-rotation list.
 *
 * Exported because the prompt skills reference it by name to tell the model where
 * the list comes from. Renaming it here without updating those files would leave
 * the instruction pointing at a block that no longer exists — a test asserts both
 * stay in sync.
 */
export const USED_EMOJIS_RUNTIME_LABEL = 'EMOJIS YA USADOS EN ESTE HILO';

function readPrompt(name: string): string {
  return readFileSync(join(PROMPTS_DIR, name), 'utf-8');
}

/** Thousands separator follows the customer's language: "$950.000" (es) or "$950,000" (en). */
function formatMoney(amount: number, currency: string, lang: 'es' | 'en' = 'es'): string {
  const formatted = amount.toLocaleString(lang === 'en' ? 'en-US' : 'es-CO');
  return currency === 'COP' ? `$${formatted}` : `${formatted} ${currency}`;
}

/**
 * "2D/1N" / "2 días y 1 noche" in the customer's words, as a catalog duration key
 * ("2d/1n"). Null when the message names no duration.
 */
function mentionedDuration(message: string): string | null {
  const norm = message.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const short = /\b(\d)\s*d\s*\/\s*(\d)\s*n\b/.exec(norm);
  if (short) return `${short[1]}d/${short[2]}n`;
  const long = /\b(\d)\s*(?:dias?|days?)\s*(?:y|and|\/|,)?\s*(\d)\s*(?:noches?|nights?)\b/.exec(norm);
  return long ? `${long[1]}d/${long[2]}n` : null;
}

/** The plan's private transport addon: its catalog label and vehicle seats (`max`). */
function transportAddon(exp: ActiveExperience, planId: string): { label: string; seats: number | null } | null {
  const plan = exp.plans.find(candidate => candidate.id === planId);
  const item = exp.pricing.items.find(candidate => candidate.kind === 'addon' && candidate.role === 'transport'
    && (!candidate.planId || candidate.planId === planId)
    && (!plan?.siteId || !candidate.siteId || candidate.siteId === plan.siteId));
  return item ? { label: item.label, seats: item.peopleIncluded ?? null } : null;
}

function vehicleClause(addon: { label: string; seats: number | null } | null, lang: 'es' | 'en' = 'es'): string {
  return lang === 'en'
    ? `${addon ? ` (${addon.label})` : ''} per vehicle${addon?.seats ? `, up to ${addon.seats} passengers` : ''}`
    : `${addon ? ` (${addon.label})` : ''} por vehículo${addon?.seats ? `, hasta ${addon.seats} pasajeros` : ''}`;
}

/**
 * P0 2026-11-26: "4 con transporte" was answered with one lump figure the model built
 * itself. A quote that carries the vehicle names plan, vehicle and total apart.
 */
function transportBreakdown(exp: ActiveExperience, planId: string, quote: { planTotal: number; transportTotal: number | null; total: number | null; currency: string }, lang: 'es' | 'en'): string {
  if (quote.transportTotal == null || quote.total == null) return '';
  const money = (amount: number): string => `${formatMoney(amount, quote.currency, lang)} ${quote.currency}`;
  const addon = transportAddon(exp, planId);
  return lang === 'en'
    ? ` BREAKDOWN: plan ${money(quote.planTotal)} + transport ${money(quote.transportTotal)}${vehicleClause(addon, 'en')} = ${money(quote.total)}. Transport is per vehicle, not per person.`
    : ` DESGLOSE: plan ${money(quote.planTotal)} + transporte ${money(quote.transportTotal)}${vehicleClause(addon)} = ${money(quote.total)}. El transporte es por vehículo, no por persona.`;
}

/**
 * QUOTE LOCK for the group sizes the customer asked to price this turn ("¿cuánto para
 * 3?", "solo o pareja", "para 4 con transporte"). Quoted fresh even after an earlier
 * quote; every figure comes from the calculator. A what-if size never changes the
 * agreed group.
 */
function scenarioQuoteLock(
  skills: Skills,
  exp: ActiveExperience,
  planId: string,
  scenario: QuoteScenario,
  storedTransport: unknown,
  lang: 'es' | 'en',
): string {
  const transportRequested = scenario.transportAsked || storedTransport === 'from_bogota' || storedTransport === 'yes';
  const addon = transportAddon(exp, planId);
  const maxRegular = skills.salesStrategy.maxGroupSizePerDate;
  const lines = scenario.people.map(people => {
    const label = lang === 'en' ? `${people} ${people === 1 ? 'person' : 'people'}` : `${people} ${people === 1 ? 'persona' : 'personas'}`;
    const planOnly = calculatePriceQuote(exp, { planId, people, transportNeed: 'own' });
    if (!planOnly) {
      return lang === 'en'
        ? `For ${label} there is no automatic total: the team quotes it; do not calculate it.`
        : `Para ${label} no hay total automático: lo cotiza el equipo a medida; no lo calcules.`;
    }
    const money = (amount: number): string => `${formatMoney(amount, planOnly.currency, lang)} ${planOnly.currency}`;
    const sentence = lang === 'en'
      ? `"For ${label}, the plan comes to ${money(planOnly.planTotal)}"`
      : `"Para ${label}, el plan queda en ${money(planOnly.planTotal)}"`;
    const equivalent = people > 1 ? calculatePerPersonEquivalent(planOnly.planTotal, people) : null;
    const equivalentLine = equivalent ? (lang === 'en' ? ` (${money(equivalent.amount)} per person)` : ` (equivalente ${money(equivalent.amount)} por persona)`) : '';
    let transportLine = '';
    if (transportRequested) {
      const withTransport = calculatePriceQuote(exp, { planId, people, transportNeed: 'from_bogota' });
      transportLine = withTransport?.transportTotal != null && withTransport.total != null
        ? (lang === 'en'
          ? `; with transport: plan ${money(withTransport.planTotal)} + transport ${money(withTransport.transportTotal)}${vehicleClause(addon, 'en')} = ${money(withTransport.total)}`
          : `; con transporte: plan ${money(withTransport.planTotal)} + transporte ${money(withTransport.transportTotal)}${vehicleClause(addon)} = ${money(withTransport.total)}`)
        : lang === 'en'
          ? '; private transport for that group: the team confirms it (more than one vehicle or no price); do not add it'
          : '; transporte privado para ese grupo: lo confirma el equipo (supera un vehículo o no tiene precio); no lo sumes';
    }
    const capacityLine = people > maxRegular ? (lang === 'en' ? `; the team confirms space for ${people} people` : `; cupo de ${people} personas lo valida el equipo`) : '';
    return `${sentence}${equivalentLine}${transportLine}${capacityLine}`;
  });
  const scope = scenario.hypothetical
    ? ' Es un escenario que pidió el cliente: no cambia el grupo acordado ni la reserva.'
    : '';
  const transportRule = transportRequested
    ? ' El transporte privado es opcional, aparte y por vehículo, no por persona.'
    : ' Sin transporte: llegar es por cuenta del cliente salvo que pida transporte privado.';
  return `QUOTE LOCK (cotización pedida este turno): ${lines.join(' | ')}.${scope}${transportRule} Copia esas personas y esas cifras tal cual; no recalcules, no uses la tarifa individual por persona para un grupo ni cifras de cotizaciones anteriores. Si pidió varios escenarios, da cada uno con su cifra. Una sola pregunta de avance.`;
}

function perPersonQuoteCue(total: number, people: number, currency: string, lang: 'es' | 'en' = 'es'): string {
  const equivalent = people > 1 ? calculatePerPersonEquivalent(total, people) : null;
  return equivalent
    ? ` EQUIVALENTE POR PERSONA: ${formatMoney(equivalent.amount, currency, lang)} ${currency}${equivalent.approximate ? ' (aproximado por redondeo)' : ''}. Muestra este equivalente junto al total, sin sustituirlo; no es la tarifa individual del catalogo.`
    : '';
}

/**
 * FAQ intents whose answers are safety-critical (health limits, booking windows).
 * These are the topics the engine used to overwrite the LLM reply for; now they are
 * grounded in the prompt instead so the model answers them from validated copy.
 */
const SAFETY_FAQ_INTENTS = new Set(['physical_recovery', 'reservation_lead_time']);

function stripDynamicContextHeader(template: string): string {
  const marker = '# END HEADER';
  const idx = template.indexOf(marker);
  if (idx === -1) return template.trim();
  return template.slice(idx + marker.length).trim();
}

export function renderCatalog(skills: Skills, lang: string = 'es'): string {
  const experiences = getExperiences(skills);
  if (experiences.length === 0) {
    return 'CATALOGO: no hay experiencias cargadas';
  }

  const location = skills.andeanScapes.business.location;
  // Paused destinations: name + catalog note only. No prices, dates, itinerary or photos.
  const unavailable = experiences.flatMap(exp => getUnavailableSites(exp).map(site =>
    `DESTINO NO DISPONIBLE TEMPORALMENTE: ${site.siteName} (planes: ${site.planNames.join(', ')}). ${site.note}`));
  const rendered = experiences.flatMap(exp => {
    const dynamicExperience = skills.dynamicData?.experiences[exp.id];
    if (!dynamicExperience || Object.keys(dynamicExperience.sites).length === 0) {
      return [renderOneExperienceCatalog(exp, location, lang)];
    }
    const multipleSites = Object.keys(dynamicExperience.sites).length > 1;
    const selection = getSiteSelection(exp);
    const selectionLines = selection ? [
      `SITE_SELECTION: ${selection.context}`,
      ...(selection.comingSoon ?? []).map(site => `COMING_SOON: ${site.name}${site.shortDescription ? ` — ${site.shortDescription}` : ''}`),
    ] : [];
    return [...selectionLines, ...Object.entries(dynamicExperience.sites).map(([siteId, site]) => {
      const scoped = scopeExperienceToSite(exp, siteId, site);
      return renderOneExperienceCatalog(
        scoped,
        site.location ?? location,
        lang,
        multipleSites ? `${siteId}${site.name ? ` — ${site.name}` : ''}` : undefined,
      );
    })];
  }).join('\n\n');
  return unavailable.length > 0 ? `${rendered}\n\n${unavailable.join('\n')}` : rendered;
}

function scopeExperienceToSite(
  exp: ActiveExperience,
  siteId: string,
  site: InternalSiteData,
): ActiveExperience {
  const route = site.route;
  const safetyFaqs = site.safetyFaqs?.map(faq => ({
    lang: faq.lang,
    intent: faq.intent,
    question: faq.question ?? faq.intent,
    answer: faq.answer,
  }));
  return {
    ...exp,
    clarifications: [...exp.clarifications, ...site.clarifications],
    shortDescription: site.shortDescription ?? exp.shortDescription,
    fullDescription: site.fullDescription ?? exp.fullDescription,
    meetingPoint: site.meetingPoint ?? exp.meetingPoint,
    route: route ? {
      fromBogota: route.fromBogota ?? '',
      alternateRoute: route.alternateRoute,
      localAccess: route.localAccess ?? '',
      arrivalTips: route.arrivalTips,
      ferryInfo: route.ferryInfo,
      botRules: route.botRules ?? [],
    } : exp.route,
    included: site.included ?? exp.included,
    notIncludedUnlessConfirmed: site.notIncludedUnlessConfirmed ?? exp.notIncludedUnlessConfirmed,
    whatToBring: site.whatToBring ?? exp.whatToBring,
    plans: exp.plans.filter(plan => plan.siteId === siteId),
    mineDetails: site.mineDetails ? {
      type: site.mineDetails.type ?? '',
      multipleMines: site.mineDetails.multipleMines ?? true,
      notes: site.mineDetails.notes ?? '',
    } : exp.mineDetails,
    climateInfo: site.climateInfo ?? exp.climateInfo,
    difficulty: site.difficulty ? {
      level: site.difficulty.level ?? '',
      notes: site.difficulty.notes ?? [],
    } : exp.difficulty,
    experienceReality: site.experienceReality ? {
      whatItIs: site.experienceReality.whatItIs ?? '',
      whatItIsNot: site.experienceReality.whatItIsNot ?? '',
      physicalDemands: site.experienceReality.physicalDemands ?? '',
      roadConditions: site.experienceReality.roadConditions ?? '',
      idealFor: site.experienceReality.idealFor ?? '',
      notIdealFor: site.experienceReality.notIdealFor ?? '',
    } : exp.experienceReality,
    haciendaInfo: site.haciendaInfo ?? exp.haciendaInfo,
    safetyInfo: site.safetyInfo ?? exp.safetyInfo,
    commonQuestions: safetyFaqs ?? exp.commonQuestions,
  };
}

function renderOneExperienceCatalog(exp: ActiveExperience, location: string, lang: string = 'es', siteLabel?: string): string {
  const lines: string[] = [
    `### ${exp.id}${siteLabel ? ` / SITE ${siteLabel}` : ''} — ${exp.name}`,
    `status: ${exp.status}`,
    `location: ${location}`,
    `short: ${exp.shortDescription}`,
  ];

  // Clarifications at top level: highest priority, overrides other CATALOGO data.
  if (exp.clarifications && exp.clarifications.length > 0) {
    lines.push('', 'CLARIFICACIONES (prioridad maxima; corrigen cualquier otro dato de este bloque):');
    for (const clarification of exp.clarifications) {
      lines.push(`- ${clarification}`);
    }
  }

  if (exp.meetingPoint) lines.push(`meetingPoint: ${exp.meetingPoint}`);

  const reality = exp.experienceReality;
  if (reality) {
    if (reality.whatItIs) lines.push(`whatItIs: ${reality.whatItIs}`);
    if (reality.whatItIsNot) lines.push(`whatItIsNot: ${reality.whatItIsNot}`);
    if (reality.idealFor) lines.push(`idealFor: ${reality.idealFor}`);
    if (reality.notIdealFor) lines.push(`notIdealFor: ${reality.notIdealFor}`);
    if (reality.physicalDemands) lines.push(`physicalDemands: ${reality.physicalDemands}`);
    if (reality.roadConditions) lines.push(`roadConditions: ${reality.roadConditions}`);
  }

  const plans = getPlans(exp);
  if (plans.length > 0) {
    lines.push('', 'PLANS:');
    for (const plan of plans) {
      lines.push(`- ${plan.id}: ${plan.name} | duration: ${plan.duration}`);
      lines.push(`  short: ${plan.shortDescription}`);
      if (plan.benefits) lines.push(`  benefits: ${plan.benefits}`);
      if (plan.keywords?.length) lines.push(`  keywords: ${plan.keywords.join(', ')}`);
      if (plan.selectionAliases?.length) lines.push(`  selectionAliases: ${plan.selectionAliases.join(', ')}`);
      if (plan.includedAddonIds?.length) lines.push(`  includedAddonIds (no extra charge): ${plan.includedAddonIds.join(', ')}`);
      if (plan.included.length > 0) lines.push(`  includes: ${plan.included.join(', ')}`);
      if (plan.notIncludedUnlessConfirmed.length > 0) {
        lines.push(`  notIncludedUnlessConfirmed: ${plan.notIncludedUnlessConfirmed.join(', ')}`);
      }
      if (plan.itinerary.length > 0) {
        lines.push(`  itinerary: ${plan.itinerary.map(day => `day ${day.day} ${day.title}: ${day.activities.join(', ')}`).join(' | ')}`);
      }
      if (plan.clarifications && plan.clarifications.length > 0) {
        lines.push(`  clarifications: ${plan.clarifications.join(' / ')}`);
      }
    }
  }

  if (exp.included.length > 0) {
    lines.push('', `INCLUDES: ${exp.included.join(', ')}`);
  }
  if (exp.notIncludedUnlessConfirmed.length > 0) {
    lines.push(`NOT_INCLUDED_UNLESS_CONFIRMED: ${exp.notIncludedUnlessConfirmed.join(', ')}`);
  }

  const routeBits = [
    exp.route.fromBogota ? `fromBogota: ${exp.route.fromBogota}` : null,
    exp.route.alternateRoute ? `alternate: ${exp.route.alternateRoute}` : null,
    exp.route.localAccess ? `localAccess: ${exp.route.localAccess}` : null,
    exp.route.ferryInfo ? `ferry: ${exp.route.ferryInfo}` : null,
    exp.route.arrivalTips ? `arrivalTips: ${exp.route.arrivalTips}` : null,
    exp.route.botRules.length > 0 ? `routeRules: ${exp.route.botRules.join('; ')}` : null,
  ].filter((line): line is string => line !== null);
  if (routeBits.length > 0) {
    lines.push('', 'LOGISTICS / ROUTE:');
    lines.push(...routeBits);
  }

  lines.push('', `SAFETY / MINE: ${exp.mineDetails.notes}`);
  if (exp.safetyInfo) {
    const safety = [exp.safetyInfo.equipment, exp.safetyInfo.medicalSupport, exp.safetyInfo.regionSecurity, ...(exp.safetyInfo.notes ?? [])]
      .filter(Boolean);
    if (safety.length > 0) lines.push(`SAFETY_DETAILS: ${safety.join('; ')}`);
  }
  if (exp.haciendaInfo) {
    const hacienda = [exp.haciendaInfo.name, exp.haciendaInfo.activities, ...(exp.haciendaInfo.amenities ?? []), exp.haciendaInfo.notes]
      .filter(Boolean);
    if (hacienda.length > 0) lines.push(`HOST_SITE: ${hacienda.join('; ')}`);
  }
  lines.push(`EMERALD_POLICY: ${exp.emeraldPolicy.notes}`);
  lines.push(`DIFFICULTY: ${exp.difficulty.level}. ${exp.difficulty.notes.join('; ')}`);

  if (exp.climateInfo) {
    const climate = [
      exp.climateInfo.temperature,
      exp.climateInfo.rainySeason,
      exp.climateInfo.notes,
    ].filter(Boolean).join('. ');
    if (climate) lines.push(`CLIMATE: ${climate}`);
  }

  if (exp.whatToBring.length > 0) {
    lines.push(`WHAT_TO_BRING: ${exp.whatToBring.join(', ')}`);
  }

  const policyBits: string[] = [];
  if (exp.agePolicy) policyBits.push(`age min ${exp.agePolicy.minimumAge}: ${exp.agePolicy.notes}`);
  if (exp.petPolicy) policyBits.push(`pets ${exp.petPolicy.allowed ? 'allowed' : 'not allowed'}: ${exp.petPolicy.notes}`);
  if (exp.cancellationPolicy) policyBits.push(`cancel: ${exp.cancellationPolicy.notes}`);
  if (policyBits.length > 0) {
    lines.push(`POLICIES: ${policyBits.join(' | ')}`);
  }

  // Safety-critical FAQs are rendered verbatim. The engine no longer swaps the
  // model's reply for curated copy, so these health/booking-window answers must
  // be in the prompt or the model would have to improvise them.
  // One answer per intent in the active language; falls back to another language
  // when that intent has no copy for `lang`, so an intent is never dropped.
  const byIntent = new Map<string, typeof exp.commonQuestions[number]>();
  for (const q of exp.commonQuestions) {
    if (!SAFETY_FAQ_INTENTS.has(q.intent)) continue;
    const chosen = byIntent.get(q.intent);
    if (!chosen || (q.lang === lang && chosen.lang !== lang)) {
      byIntent.set(q.intent, q);
    }
  }
  const safetyAnswers = [...byIntent.values()];
  if (safetyAnswers.length > 0) {
    lines.push('', 'SAFETY_FAQ (usa estas respuestas casi textuales; no improvises sobre salud ni plazos):');
    for (const q of safetyAnswers) {
      lines.push(`- [${q.intent}${q.lang ? `/${q.lang}` : ''}] ${q.answer}`);
    }
  }

  return lines.join('\n');
}

/** Original flat rendering, used when there is no structured per-site dynamic data
 * (static-only fallback, or dynamic pricing genuinely unavailable). */
function renderFlatPricing(blocks: string[], exp: ActiveExperience): void {
  blocks.push('PLANS_PRICES:');
  for (const item of exp.pricing.items.filter(i => i.publiclyShow)) {
    const parts: string[] = [];
    if (item.pricePerPerson != null) parts.push(`individual ${formatMoney(item.pricePerPerson, exp.pricing.currency)}`);
    if (item.couplePrice != null) parts.push(`couple ${formatMoney(item.couplePrice, exp.pricing.currency)}`);
    const priceLine = parts.length > 0 ? parts.join(' | ') : 'consultar';
    const planKey = item.planId ?? item.id;
    blocks.push(`  ${planKey} (${item.label}): ${priceLine}`);
  }
  const pricingRules = [...new Set([...exp.pricing.botRules, ...exp.pricing.businessRules])];
  if (pricingRules.length > 0) {
    blocks.push(`PRICING_RULES: ${pricingRules.join('; ')}`);
  }
}

/**
 * Published dates for the quote close: the month the customer named, else the next
 * three departures. Data only; the model writes the sentence.
 */
function datesToOfferAfterQuote(skills: Skills, exp: ActiveExperience, planId: string, knownDate: unknown, lang: string): string[] {
  const dates = getFutureAvailableDatesForPlan(skills, exp, planId).map(entry => entry.date);
  // Month name only: the year is resolved by the published dates themselves.
  const lower = typeof knownDate === 'string' ? knownDate.toLowerCase() : '';
  const named = lower ? Math.max(MONTHS_ES.findIndex(month => lower.includes(month)), MONTHS_EN.findIndex(month => lower.includes(month))) : -1;
  const month = String(named + 1).padStart(2, '0');
  const inMonth = named >= 0 ? dates.filter(date => date.slice(5, 7) === month) : [];
  // Human day + month in the customer's language: an ISO date in the cue is copied verbatim.
  return (inMonth.length > 0 ? inMonth : dates).slice(0, 3).map(date => {
    const day = Number(date.slice(8, 10));
    const monthIndex = Number(date.slice(5, 7)) - 1;
    return lang === 'en'
      ? `${MONTHS_EN[monthIndex].charAt(0).toUpperCase()}${MONTHS_EN[monthIndex].slice(1)} ${day}`
      : `${day} de ${MONTHS_ES[monthIndex]}`;
  });
}

function renderFlatAvailability(blocks: string[], exp: ActiveExperience): void {
  if (!isAvailabilityAvailable(exp)) {
    blocks.push('AVAILABILITY: NO DISPONIBLE — el equipo confirma');
    return;
  }
  const dates = getFutureAvailableDates(exp);
  blocks.push(`AVAILABILITY tz=${exp.availability.timezone || 'America/Bogota'}:`);
  for (const d of dates) {
    const slots = d.slotsApprox != null ? `, ~${d.slotsApprox} slots` : '';
    blocks.push(`  ${d.date} (${d.status}${slots})`);
  }
  blocks.push(`AVAILABILITY_RULE: ${exp.availability.botRule}`);
}

/**
 * Emits the ONE campaign segment matching the lead's entry marker, never the whole
 * map. Rendering all six would cost ~950 tokens per request and invite cross-segment
 * bleed (a 4x4 hook offered to a family lead). No marker, or a marker the feed does
 * not define, renders nothing — the sales skill then uses its generic first-contact
 * path.
 */
function renderEntrySegment(
  blocks: string[],
  site: InternalSiteData,
  entryMarkerCode?: string | null,
  hiddenPlanTerms: readonly string[] = [],
): void {
  if (!entryMarkerCode) return;
  const segment = site.entrySegments?.[entryMarkerCode];
  if (!segment) return;
  // A segment line naming a plan the customer did not ask for (the day plan, owner rule
  // 2026-11-18) is not rendered: Spanish copied it verbatim over the plan-menu cue.
  const namesHiddenPlan = (text: string): boolean => {
    const norm = ` ${normalizeText(text)} `;
    return hiddenPlanTerms.some(term => norm.includes(` ${normalizeText(term)} `));
  };

  blocks.push(`  ENTRY_SEGMENT ${entryMarkerCode}${segment.label ? ` (${segment.label})` : ''}:`);
  if (segment.valueHook) blocks.push(`    valueHook: ${segment.valueHook}`);
  if (segment.diagnosisQuestion && !namesHiddenPlan(segment.diagnosisQuestion)) blocks.push(`    diagnosisQuestion: ${segment.diagnosisQuestion}`);
  if (segment.planMatch && !namesHiddenPlan(segment.planMatch)) blocks.push(`    planMatch: ${segment.planMatch}`);
}

/**
 * Site-grouped rendering: every plan price, addon, rule, and availability window is
 * scoped under `SITE <id>:` and pulled straight from the structured dynamic data (not
 * the flattened compat fields), so an addon or rule defined at one site can never be
 * misread as applying to another. Addons are tagged `[plans: ...]` when scoped to
 * specific plans, or `[site-wide]` when the site offers them independent of plan.
 *
 * Static `businessRules` (experience-level, not site-owned) are emitted once after all
 * SITE blocks, deduped against every site's rules so the prior DATOS contract
 * (botRules ∪ businessRules) is preserved on the live sites path.
 */
function renderSiteBlocks(
  blocks: string[],
  dynExp: InternalExperienceData,
  sites: Record<string, InternalSiteData>,
  currency: string,
  businessRules: string[] = [],
  includePricing = true,
  entryMarkerCode?: string | null,
  entrySiteId?: string,
  hiddenPlanTerms: readonly string[] = [],
): void {
  const emittedSiteRules = new Set<string>();

  for (const [siteId, site] of Object.entries(sites)) {
    blocks.push('', `SITE ${siteId}:`);
    if (siteId === entrySiteId) renderEntrySegment(blocks, site, entryMarkerCode, hiddenPlanTerms);
    const siteItems = includePricing
      ? dynExp.pricing.items.filter(i => i.siteId === siteId && i.publiclyShow)
      : [];

    const planItems = siteItems.filter(i => i.kind === 'plan');
    if (planItems.length > 0) {
      blocks.push('  PLANS_PRICES:');
      for (const item of planItems) {
        const parts: string[] = [];
        if (item.pricePerPerson != null) parts.push(`individual ${formatMoney(item.pricePerPerson, currency)}`);
        if (item.couplePrice != null) parts.push(`couple ${formatMoney(item.couplePrice, currency)}`);
        const priceLine = parts.length > 0 ? parts.join(' | ') : 'consultar';
        blocks.push(`    ${item.planId ?? item.id} (${item.label}): ${priceLine}`);
      }
    }

    const addonItems = siteItems.filter(i => i.kind === 'addon');
    if (addonItems.length > 0) {
      blocks.push('  ADDONS:');
      const byAddonId = new Map<string, typeof addonItems>();
      for (const item of addonItems) {
        byAddonId.set(item.id, [...(byAddonId.get(item.id) ?? []), item]);
      }
      for (const [addonId, group] of byAddonId) {
        const planTags = group.map(i => i.planId).filter((p): p is string => Boolean(p));
        const scope = planTags.length > 0 ? `plans: ${planTags.join(', ')}` : 'site-wide';
        const first = group[0];
        const priceParts: string[] = [];
        if (first.addonPricing) {
          priceParts.push(`1 persona ${formatMoney(first.addonPricing.individual, currency)}`, `2 personas ${formatMoney(first.addonPricing.couple, currency)}`, `cada persona adicional ${formatMoney(first.addonPricing.individual, currency)}`);
        }
        if (first.pricePerPerson != null) priceParts.push(`${formatMoney(first.pricePerPerson, currency)} pp`);
        if (first.couplePrice != null) {
          const maxNote = first.peopleIncluded != null ? ` (max ${first.peopleIncluded})` : '';
          priceParts.push(`${formatMoney(first.couplePrice, currency)}${maxNote}`);
        }
        const priceLine = priceParts.length > 0 ? priceParts.join(' | ') : 'consultar';
        blocks.push(`    ${addonId} [${scope}] (${first.label}): ${priceLine}`);
        if (first.category) blocks.push(`      category: ${first.category}`);
        if (first.quoteMode) blocks.push(`      quoteMode: ${first.quoteMode}`);
        if (first.depositApplies === false) blocks.push('      deposit: no aplica (el anticipo es solo sobre el plan)');
      }
    }
    if (includePricing) {
      for (const plan of dynExp.plans) {
        const included = plan.siteId === siteId ? plan.includedAddonIds ?? [] : [];
        if (included.length === 0) continue;
        blocks.push(`  INCLUDED_ADDONS ${plan.id}: ${included.join(', ')} (incluido en el precio del plan; no se cobra aparte)`);
      }
    }

    if (includePricing && site.rules.length > 0) {
      blocks.push(`  PRICING_RULES: ${site.rules.join('; ')}`);
      for (const rule of site.rules) emittedSiteRules.add(rule);
    }

    const bookableDates = site.availability.availableDates.filter(
      d => d.status === 'available' || d.status === 'limited',
    );
    if (site.availability.botRule !== AVAILABILITY_NOT_AVAILABLE || bookableDates.length > 0) {
      blocks.push(`  AVAILABILITY tz=${site.availability.timezone}:`);
      for (const d of bookableDates) {
        const slots = d.slotsApprox != null ? `, ~${d.slotsApprox} slots` : '';
        blocks.push(`    ${d.date} (${d.status}${slots})`);
      }
      blocks.push(`  AVAILABILITY_RULE: ${site.availability.botRule}`);
    } else {
      blocks.push('  AVAILABILITY: NO DISPONIBLE — el equipo confirma');
    }
  }

  const leftoverBusinessRules = includePricing
    ? [...new Set(businessRules.map(r => r.trim()).filter(Boolean))]
      .filter(rule => !emittedSiteRules.has(rule))
    : [];
  if (leftoverBusinessRules.length > 0) {
    blocks.push(`PRICING_RULES: ${leftoverBusinessRules.join('; ')}`);
  }
}

export function renderBusinessData(
  skills: Skills,
  entryMarkerCode?: string | null,
  preferredSiteId?: string,
  hiddenPlanTerms: readonly string[] = [],
): string {
  const blocks: string[] = [];
  const business = skills.andeanScapes.business;
  blocks.push('BRAND:');
  blocks.push(`name: ${business.name}`);
  blocks.push(`location: ${business.location}`);
  if (business.shortBrandIntro) {
    blocks.push(`shortBrandIntro: ${business.shortBrandIntro}`);
  }

  const paymentData = getPaymentInfo(skills);
  // Plans with their own anticipo. Rendered next to the global deposit so the model
  // never sees two unqualified percentages.
  const planDeposits = getExperiences(skills).flatMap(exp => exp.plans)
    .filter(plan => plan.depositPercentage != null)
    .map(plan => `${plan.id} ${plan.depositPercentage}%`);
  const planDepositLine = planDeposits.length > 0
    ? `deposit_by_plan: ${planDeposits.join(', ')} (estos planes usan su propio anticipo; el resto usa el deposit global)`
    : null;

  if (paymentData) {
    const enabledMethods = paymentData.methods.filter(m => m.enabled).map(m => m.name);
    blocks.push('PAYMENTS (global):');
    blocks.push(`currency: ${paymentData.currency}`);
    blocks.push(
      `deposit: ${paymentData.deposit.value}% — ${paymentData.deposit.label}; remaining ${paymentData.deposit.remainingBalance.value}%`,
    );
    if (planDepositLine) blocks.push(planDepositLine);
    if (enabledMethods.length > 0) {
      blocks.push(`methods_enabled: ${enabledMethods.join(', ')}`);
    }
    blocks.push(`confirmation: ${paymentData.confirmation.message}`);
    blocks.push(
      `displayPolicy: no payment details before availability validation=${paymentData.displayPolicy.showMethodsAfterAvailabilityValidation}; never full pay without confirmation=${paymentData.displayPolicy.neverRequestFullPaymentWithoutConfirmation}; LLM never outputs phones/links`,
    );
  } else if (!skills.dynamicData) {
    const fallback = skills.andeanScapes.business.publicPaymentFallback;
    blocks.push('PAYMENTS (global):');
    blocks.push(`deposit: ${fallback.depositPercent}%`);
    if (planDepositLine) blocks.push(planDepositLine);
    blocks.push(`methods_enabled: ${fallback.methodNames.join(', ')}`);
    blocks.push('displayPolicy: LLM never outputs phones/links; deterministic system owns payment-detail release');
  } else {
    blocks.push('PAYMENTS (global): NO DISPONIBLE — el equipo confirma');
  }

  const reservationPolicy = skills.dynamicData?.reservationPolicy;
  if (reservationPolicy?.rescheduling) {
    blocks.push('');
    blocks.push('RESERVATION_POLICY:');
    blocks.push(
      `reschedule free until ${reservationPolicy.rescheduling.freeUntilDaysBefore} days before; late: ${reservationPolicy.rescheduling.lateChangeRule}`,
    );
  }

  for (const exp of getExperiences(skills)) {
    blocks.push('');
    blocks.push(`### ${exp.id} — LIVE DATA`);
    blocks.push(`currency: ${exp.pricing.currency}`);

    const dynExp = skills.dynamicData?.experiences[exp.id];
    const sites = dynExp?.sites;
    const pricingAvailable = isPricingAvailable(exp);

    if (dynExp && sites && Object.keys(sites).length > 0) {
      if (!pricingAvailable) blocks.push('PRICING: NO DISPONIBLE — el equipo confirma');
      renderSiteBlocks(
        blocks,
        dynExp,
        sites,
        exp.pricing.currency,
        exp.pricing.businessRules,
        pricingAvailable,
        entryMarkerCode,
        entryMarkerCode ? getEntrySegment(skills, exp.id, entryMarkerCode, preferredSiteId)?.siteId : undefined,
        hiddenPlanTerms,
      );
    } else if (!pricingAvailable) {
      blocks.push('PRICING: NO DISPONIBLE — el equipo confirma');
      renderFlatAvailability(blocks, exp);
    } else {
      // Defensive fallback: pricing is available but the dynamic feed did not report
      // structured site data (should not happen once every payload uses sites).
      renderFlatPricing(blocks, exp);
      renderFlatAvailability(blocks, exp);
    }

    blocks.push('media: ownerImage/planImages/gallery available for code-side send');
  }

  return blocks.join('\n');
}

export interface AssembleSystemPromptInput {
  /** ISO departure to check, null when ambiguous, undefined on other turns. */
  requestedAvailabilityDate?: string | null;
  depositQuestion?: boolean;
  closeAcknowledgment?: boolean;
  availabilityPending?: boolean;
  postQuoteDoubtFollowup?: boolean;
  dateReviewPause?: boolean;
  skills: Skills;
  lang?: string;
  collectedFields?: Record<string, unknown>;
  salesPhase?: string;
  customerContext?: CustomerContext;
  selectedExperienceId?: string | null;
  entryMarker?: EntryMarker | null;
  priorContext?: string | null;
  /**
   * A retargeting marker AND real local history. R01 also brings new people from the
   * culture videos: without history they are a first contact, not a return.
   */
  retargetingWithHistory?: boolean;
  /** First inbound of the conversation: only here does a campaign segment own the plan question. */
  entryOpeningTurn?: boolean;
  /** REGRESO cue: previous conversation of a customer returning after a long silence. */
  returning?: string | null;
  leadPain?: LeadPain | null;
  /** True when the customer already saw a plan total earlier in this conversation. */
  priceGiven?: boolean;
  /** Latest inbound text — used only for RUNTIME intent cues, never quoted back. */
  latestCustomerMessage?: string;
  /** The customer asked something other than the price this turn (engine-detected). */
  otherQuestionThisTurn?: boolean;
  /**
   * Emoji graphemes this thread already used in our own replies. Passed as state so
   * the model can pick a different one: a static "no repitas" rule has no per-turn
   * signal behind it and the model defaults to the same glyph. It never selects the
   * emoji for the model, and an empty list adds no line at all.
   */
  usedEmojis?: string[];
  /** True only when this inbound selected a concrete date from current availability. */
  dateSelectedThisTurn?: boolean;
  /** True when this inbound accepts the hard T3b validation CTA. */
  closeCtaAcceptedThisTurn?: boolean;
  /** The customer asked for a day no site publishes; the team was paged this turn. */
  unpublishedDateRequested?: boolean;
  /** Customer asked to book ("¿cómo se reserva?") on a T3b turn: skip the start-booking question. */
  reservationRequestedThisTurn?: boolean;
  /**
   * Proactive (non-inbound) turn. `consent_ask` asks permission to keep writing
   * after the 24h window closes. The MODEL writes the text; the engine only
   * validates and strips the marker (see AGENTS.md invariants 8 and 9).
   */
  proactiveMode?: 'consent_ask' | 'persuasion';
  /**
   * Post-quote persuasion: gallery theme of each photo, in send order. The model
   * writes one caption per photo (whatsapp-sales.skill.md §SEGUIMIENTO-PERSUASIVO).
   */
  persuasionPhotoThemes?: string[];
  /** Retry after an invalid persuasion draft; reinforces shape without supplying copy. */
  persuasionRetryInstruction?: boolean;
  /** Retry after an invalid consent draft; reinforces shape without supplying copy. */
  consentAskRetryInstruction?: boolean;
  /**
   * True when this is a consent ask AND the customer previously opted out and
   * has now returned. Signals the model to use a different tone: acknowledge
   * their control, answer their question, and ask only if they want to hear
   * about future updates.
   */
  reaskAfterOptOut?: boolean;
  /**
   * True when this inbound is the customer accepting the follow-up permission.
   * Without this the model can read a bare "si" as a booking confirmation.
   */
  consentAcceptedThisTurn?: boolean;
  /** `now`: the customer asks for a person this turn. `waiting`: they asked and nobody took the chat yet. */
  personRequest?: 'now' | 'waiting' | null;
  /**
   * The customer postponed the decision after a quote and may be asked, once per
   * consent session, for permission to write later (§PERMISO-EN-CHAT).
   */
  inChatConsentAsk?: boolean;
  /** Arrival-night add-on this turn: offer it (with its catalog price) or say it does not apply. */
  arrivalNight?: {
    mode: 'offer' | 'not_available';
    label: string;
    people: number | null;
    amount: number | null;
    couple: number | null;
    extraNightAsked: boolean;
  } | null;
  /** Catalog add-ons the customer accepted: QUOTE LOCK shows them as a separate line. */
  acceptedAddonIds?: string[];
  /** New inbound reopened permission eligibility after a customer opt-out. */
  followupReopenedThisTurn?: boolean;
  /** True when a plan was just selected (wasn't stored before this turn). */
  planSelectedThisTurn?: boolean;
  quotePhotosAvailable?: boolean;
  /** True after any LLM gallery was delivered in this conversation. */
  galleryShown?: boolean;
  galleryRequestThemes?: string[];
  galleryImagesRemaining?: number;
  galleryRetryInstruction?: boolean;
  advanceQuestionRetryInstruction?: boolean;
  /** The first draft wrote a figure the calculator cannot produce; this retry copies QUOTE LOCK. */
  quoteRetryInstruction?: boolean;
  /** Group sizes (and transport) the customer asked to price this turn; quoted fresh even after a quote. */
  quoteScenario?: QuoteScenario | null;
  /** Plan ID for a brochure request, when the customer named a different site. */
  brochurePlanId?: string | null;
  /** Site the customer asked photos for, when different from their stored plan's site. */
  otherSitePhotoRequest?: string | null;
  /** Photos asked with several destinations and none known: ask which one first. */
  photosNeedDestination?: boolean;
  /**
   * The customer says already-sent photos belong to another site. A correction,
   * not a destination switch: the model must not confirm it verified the photos.
   */
  photoSiteCorrection?: boolean;
  priceObjectionThisTurn?: boolean;
  /** The price objection names the transport; set by the engine (isTransportObjectionMessage). */
  transportObjectionThisTurn?: boolean;
  /** Review pause whose shareable summary (price included) is already in history (§T7 "una sola vez"). */
  pauseSummaryAlreadySent?: boolean;
  /** First inbound of an ad lead (campaign marker or ad referral) with the group still unknown. */
  adOpeningTurn?: boolean;
  /** The customer asked the price (this or an earlier inbound) and no price was given yet. */
  pendingPriceQuestion?: boolean;
  /** Plans the pending price question named (2+, at the chosen site): only these are quoted. */
  requestedPlanIds?: string[];
  /** The customer asked the price or chose a plan in this inbound: the turn owes a total. */
  quoteRequestedThisTurn?: boolean;
  /** First reply of a new conversation that ships as the caption of the persona's photo. */
  greetingPhotoTurn?: boolean;
  /** The customer asked for a video this turn (video-links.ts). */
  videoRequested?: boolean;
  /** Approved Instagram links selected for this turn; the only ones the reply may carry. */
  videoLinks?: SelectedVideoLink[];
  /** A returning customer asked the price this turn: answer it (fresh QUOTE LOCK), not the blocker question. */
  returningPriceQuestion?: boolean;
  /** This inbound asks a price. */
  priceAskedThisTurn?: boolean;
  /** Language the reply must be written in (any detected code); defaults to `lang`. */
  replyLanguage?: string;
  /** The customer switched language on this message. */
  languageSwitchedThisTurn?: boolean;
}

// Menu order (2.5.1): the recommended plan first, the day plan last, so the first named option is the
// overnight plan the bot recommends (the catalog listed BASIC first).
function menuOrder<T extends { duration?: string; recommended?: boolean }>(plans: T[]): T[] {
  const rank = (plan: T): number => (plan.recommended === true ? 0 : DAY_PLAN_DURATION.test(plan.duration ?? '') ? 2 : 1);
  return [...plans].sort((a, b) => rank(a) - rank(b));
}

// Asked for one day or a lower budget: only then the day plan is named first (2.5.1).
const SECURITY_QUESTION = /segur|peligr|armad|guerrill|militar|ej[eé]rcito|orden p[uú]blico|riesgo|safe|danger|armed|military|troops/i;
const SHORT_TRIP_QUESTION = /\b(?:cerca de|un par de horas|pocas horas|tour corto|visita corta|near the city|close to|short tour|(?:couple of|few) hours)\b/i;
// A bare "día" is not a day-trip request: "¿qué día salen?" is a date question (handoff 2026-11-18).
const DAY_PLAN_ASKED = /\b(pasad[ií]as?|sin noche|sin dormir|sin hospedaje|(?:un|1) solo d[ií]a|de un d[ií]a|d[ií]a de ida y (?:vuelta|regreso)|ida y (?:vuelta|regreso) el mismo d[ií]a|mismo d[ií]a|b[aá]sic[oa]?|presupuesto|barat[oa]|econ[oó]mic[oa]|caro|cara|no me alcanza|menos plata|one[- ]day|day[- ]?trip|single day|same day|budget|cheap|cheaper|expensive|afford|no overnight|no night)\b/i;
export function dayPlanRequested(message: string | null | undefined): boolean {
  return typeof message === 'string' && DAY_PLAN_ASKED.test(message);
}

// The customer asked to see every option: the day plan is part of the answer.
const FULL_MENU_ASKED = /\b(todos los planes|todas las opciones|todas las alternativas|qu[eé] planes|cu[aá]les (?:son los )?planes|qu[eé] opciones|cu[aá]ntos planes|compar\w* (?:los|todos los) planes|all (?:the |your )?(?:plans|options)|what (?:plans|options)|which plans|compare (?:the |all )?plans)\b/i;

/**
 * Plans named on an options or duration turn (handoff 2026-11-18): the overnight plans.
 * The day plan joins only when the customer asked for one day, a lower budget or every
 * option, or when the site sells nothing else. A recommendation never selects a plan.
 */
function displayedPlans<T extends { duration?: string }>(plans: T[], message: string | null | undefined): T[] {
  if (dayPlanRequested(message) || (typeof message === 'string' && FULL_MENU_ASKED.test(message))) return plans;
  return quotablePlans(plans);
}

/**
 * Plans quoted for a price asked before any plan is chosen: the overnight plans. A day
 * plan ("1D/0N") is offered only when the customer asks for a day trip (owner plan
 * 2026-11-07); a site with only day plans keeps them.
 */
function quotablePlans<T extends { duration?: string }>(plans: T[]): T[] {
  const overnight = plans.filter(plan => !DAY_PLAN_DURATION.test(plan.duration ?? ''));
  return overnight.length > 0 ? overnight : plans;
}


/**
 * Reply size the cue asks for, per turn. Export 2026-11-11: quotes of 400+ characters got
 * a reply 37% of the time vs 47-52% under 350; plan menus dropped from 66% (200-249) to
 * 56% at 250+. Guidance only: no guard trims the model's text (invariant 8).
 */
// Do not lower priceNoPlan for ES: at 330 the reply dropped the totals (live 2026-12-29).
// quoteCaption 300 -> 285: the cap is 300 and live ES 2026-12-29 wrote 304.
// priceNoPlan 420 -> 380 (live EN 2026-11-18: 404-char solo quote repeated the inclusions per plan; scenario caps are 390).
// priceNoPlan 380 -> 350 for ES only, the slack EN already had (live ES 2026-11-29: couple quote ran
// 335-387 against the 380 cue and hit 401 in CI); EN keeps 350/320 because its -30 offset is gone.
export const REPLY_CHAR_LIMIT = { planOptions: 280, quote: 340, quoteCaption: 285, priceNoPlan: 350, siteQuestion: 320, siteQuestionWithAnswer: 380 } as const;

type CatalogPlan = ReturnType<typeof getPlans>[number];

/** Catalog facts every plan-explaining turn shares: start point, recommended and day plans. */
function planGuidance(exp: ActiveExperience, sitePlans: CatalogPlan[], siteId: string | null | undefined) {
  return {
    meetingPoint: (siteId ? exp.sites?.[siteId]?.meetingPoint : undefined) ?? exp.meetingPoint,
    // Catalog decision (invariant 1): only a plan flagged `recommended` is named as such.
    recommendedName: shortPlanName(sitePlans.find(plan => plan.recommended === true)?.name),
    dayPlanNames: sitePlans.filter(plan => DAY_PLAN_DURATION.test(plan.duration ?? '')).map(plan => shortPlanName(plan.name) ?? plan.name),
  };
}

/**
 * Catalog names carry the duration ("CORE — 2 Dias / 1 Noche"). Repeated inside an
 * instruction the model copies them verbatim; live 2026-11-11 that put "2 Días / 1 Noche"
 * on the options turn (ad-info-then-group-asks-plan no-plan-offer-turn2 0/4).
 */
function shortPlanName(name: string | undefined): string | undefined {
  return name?.split(' — ')[0];
}

/**
 * 2.5.1 production wording, used only while the catalog does not set `sharedFacts`
 * (owner 2026-11-18: a cue without these lines made the live opener say "planes de un día
 * y de dos días"). Once the CDN feed sets every field, delete this fallback.
 * TODO(2026-11-18): after the next bot deploy, publish `sharedFacts` (dev, then prod with
 * `--bot-deployed`), then delete this constant, the 4x4 replacement in `quoteValueFor` (set
 * Coscuez `quoteValue` in the feed instead) and their `catalog-compat` entries.
 */
const SHARED_FACTS_FALLBACK = {
  tripLength: 'fin de semana (sábado a domingo) con noche allá',
  arrival: 'llega al pueblo por su cuenta y desde ahí lo lleva el equipo',
  dayOption: 'el pasadía existe solo como opción de un día largo',
  highlights: 'mina real de esmeraldas, guías de la región, fin de semana con noche allá',
  siteOnlyTerms: ['hacienda', 'hotel'],
  quoteValue: 'noche allá, comidas, mina con guía, 4x4 del último tramo',
  safetyAnswer: 'región tranquila; el equipo valida las condiciones operativas antes de cada salida; siempre se entra con guía local y equipo de seguridad',
} as const;

type SharedFacts = { [K in keyof typeof SHARED_FACTS_FALLBACK]: K extends 'siteOnlyTerms' ? readonly string[] : string };

function sharedFactsFor(exp: ActiveExperience): SharedFacts {
  return { ...SHARED_FACTS_FALLBACK, ...getSharedFacts(exp) };
}

/**
 * Quote value line for one site: the site's catalog `quoteValue`, else the shared one. The
 * fallback names the last-stretch 4x4 only when every quoted plan at the site lists a 4x4 in
 * its catalog inclusions: Coscuez CORE has none, and its quotes used to promise one.
 */
function quoteValueFor(exp: ActiveExperience, siteId: string | null | undefined, plans: CatalogPlan[], facts: SharedFacts): string {
  const siteValue = siteId ? exp.sites?.[siteId]?.quoteValue : undefined;
  if (siteValue) return siteValue;
  if (getSharedFacts(exp)?.quoteValue) return facts.quoteValue;
  const every4x4 = plans.length > 0 && plans.every(plan => plan.included.some(item => /\b4x4\b/i.test(item)));
  return every4x4 ? facts.quoteValue : facts.quoteValue.replace(/, 4x4 del último tramo$/, ', transporte local desde el pueblo');
}

/** "A o B" / "A, B ni C": catalog lists rendered into a cue. */
function joinList(items: readonly string[], last: string): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`;
}

/** The literal word is copied verbatim, so it follows the conversation language. */
function recommendedWord(lang: string | undefined): string {
  return lang === 'en' ? 'recommended' : 'recomendado';
}

function startPointCue(meetingPoint: string | undefined, ownArrival: boolean): string {
  if (!meetingPoint) return '';
  return `PUNTO DE INICIO: inicia y termina en ${meetingPoint}${ownArrival ? '; llegar es por cuenta del cliente (díselo en segunda persona)' : '; el cliente pidió transporte: no digas que llegar es por su cuenta'}. `;
}

/** Getting there is the customer's, unless they asked for transport from the city (same rule as QUOTE LOCK). */
function arrivesOnOwn(transport: unknown): boolean {
  return transport !== 'from_bogota' && transport !== 'yes';
}

/**
 * Meta opt-in names the business; the ask also covers plan photos (measured by
 * `offersPlanPhotos` in measure:consent). The brand is catalog data; the wording stays the model's.
 */
function photoPermissionCue(skills: Skills): string {
  return `MARCA: ${skills.andeanScapes.business.name}. La pregunta de permiso nombra la marca y pide enviarle más adelante novedades y fotos de los planes por este WhatsApp, en el idioma de la conversación.`;
}

export function assembleSystemPrompt(input: AssembleSystemPromptInput): string {
  return assembleReplyPrompt(input).systemPrompt;
}

export function assembleReplyPrompt(input: AssembleSystemPromptInput): {
  systemPrompt: string;
  quotePhoto?: { planId: string; siteId: string; theme: string };
} {
   const { skills, lang, collectedFields, salesPhase, customerContext, selectedExperienceId, entryMarker, priorContext, retargetingWithHistory, entryOpeningTurn, returning, leadPain, priceGiven, latestCustomerMessage, otherQuestionThisTurn, dateSelectedThisTurn, planSelectedThisTurn, closeCtaAcceptedThisTurn, unpublishedDateRequested, reservationRequestedThisTurn, proactiveMode, persuasionPhotoThemes, persuasionRetryInstruction, consentAskRetryInstruction, reaskAfterOptOut, consentAcceptedThisTurn, inChatConsentAsk, arrivalNight, acceptedAddonIds, followupReopenedThisTurn, usedEmojis, galleryShown, galleryRequestThemes, galleryImagesRemaining, galleryRetryInstruction, advanceQuestionRetryInstruction, quoteRetryInstruction, quoteScenario, brochurePlanId, otherSitePhotoRequest, photosNeedDestination, photoSiteCorrection, priceObjectionThisTurn, transportObjectionThisTurn, pauseSummaryAlreadySent, adOpeningTurn, pendingPriceQuestion, requestedPlanIds, greetingPhotoTurn, quoteRequestedThisTurn, videoRequested, videoLinks, replyLanguage, languageSwitchedThisTurn, returningPriceQuestion, priceAskedThisTurn } = input;

  const personality = substituteTokens(readPrompt('seller-personality.skill.md'));
  // entry-strategy must precede cold-info-handler: the first-turn handler reads the
  // segment contract the strategy skill establishes.
  const entryStrategy = substituteTokens(readPrompt('entry-strategy.skill.md'));
  const coldInfoHandler = substituteTokens(readPrompt('cold-info-handler.skill.md'));
  const salesSkill = substituteTokens(readPrompt('whatsapp-sales.skill.md'));
  const catalogProtocol = substituteTokens(readPrompt('andean-scapes.skill.md'));
  const referentStrategies = renderReferentStrategies(entryMarker ? getEntrySalesComposition(entryMarker.temperature) : undefined);
  const contextTemplate = stripDynamicContextHeader(readPrompt('dynamic-context.template.md'));
  const activeExperience = resolveExperience(skills, selectedExperienceId);
  const activePlans = getPlans(activeExperience);
  const sites = getSites(activeExperience);
  const facts = sharedFactsFor(activeExperience);
  // Short site names ("Coscuez — San Pablo de Borbur" → "Coscuez"), as the customer says them.
  const siteShortNames = sites.map(site => shortPlanName(site.name) ?? site.id);
  const collectedPlanId = typeof collectedFields?.plan === 'string' ? collectedFields.plan : null;
  const pausedPlan = isPlanPaused(activeExperience, collectedPlanId);
  const selectedPlanSiteId = collectedPlanId
    ? activePlans.find(plan => plan.id === collectedPlanId)?.siteId
    : undefined;
  const selectedSiteId = selectedPlanSiteId
    ?? sites.find(site => site.id === collectedFields?.site)?.id
    ?? (sites.length === 1 ? sites[0].id : undefined);
  const sitePending = sites.length >= 2 && !selectedSiteId;
  // Group first, destination second: the "¿solo, en pareja o en grupo?" opener is what ad
  // leads answer (export 2026-11-07). While the group is unknown the destination stays
  // pending (no plan, price or site photos) but is not asked: it is asked once the group
  // is known, before any plan or price. Bounded to the opening turn, so a customer who never
  // gives a readable group ("con mi familia") still gets the destination question next turn.
  // Not on a proactive turn: the consent ask owns that message.
  const siteQuestionDeferred = sitePending && !!entryOpeningTurn && !proactiveMode
    && typeof collectedFields?.personas !== 'number';
  // A returning customer is answered from REGRESO alone: the segment copy is written for
  // a first contact, and with it the model pasted the R01 hook word for word instead of
  // the stored plan (live replay 2026-11-09, 3/3).
  // While the destination is open on the opening turn, the ad angle (route, moto, kids) comes
  // from the catalog default destination's segment: without it C02/C03 openers lost the angle
  // (live 2026-11-12, ad-opener-c03-moto 100 -> 89). DESTINO SIN ELEGIR still bans site facts.
  // 2.5.1 (owner 2026-11-16): a non-vehicle code (C01, R01, kids) runs on videos from both regions, so
  // no site's segment is borrowed while the destination is open: Chivor's copy ("noche en hacienda")
  // is wrong for a Coscuez video. Vehicle codes (C02/C03/H02/H03) arrive with the site already set.
  const segmentSiteId = selectedSiteId;
  // The campaign's diagnosis question competes with an outstanding price request
  // once the customer has answered both group and destination.
  const pendingMenuQuote = pendingPriceQuestion && !priceGiven && !returning && !priceObjectionThisTurn
    && !sitePending && !pausedPlan && !proactiveMode && !consentAcceptedThisTurn
    && typeof collectedFields?.personas === 'number' && !collectedPlanId && isPricingAvailable(activeExperience);
  // A return (REGRESO, or a retarget marker with real history) is answered from the history:
  // segment copy is written for a first contact. Live 2026-11-12: the R01 segment now asks a new
  // video viewer what caught their attention, and a returning R01 lead followed it and got quoted.
  const entrySegment = entryMarker && (!sitePending || segmentSiteId) && !pausedPlan && !returning && !retargetingWithHistory && !pendingMenuQuote
    ? getEntrySegment(skills, activeExperience.id, entryMarker.code, segmentSiteId)
    : null;
  const catalog = renderCatalog(skills, lang ?? 'es');
  // Before a plan is chosen, plans the customer did not ask for stay out of the segment copy.
  const segmentSitePlans = activePlans.filter(plan => plan.siteId === segmentSiteId);
  const hiddenPlanTerms = entrySegment && !collectedPlanId && !entryOpeningTurn
    ? segmentSitePlans.filter(plan => !displayedPlans(segmentSitePlans, latestCustomerMessage).includes(plan))
      .flatMap(plan => [shortPlanName(plan.name) ?? plan.name, ...(plan.selectionAliases ?? [])])
    : [];
  const businessData = renderBusinessData(skills, entrySegment ? entryMarker?.code : null, segmentSiteId, hiddenPlanTerms);
  const dynamicContext = contextTemplate
    .replace('{{CATALOG}}', catalog)
    .replace('{{BUSINESS_DATA}}', businessData);

  const runtime: string[] = [];

  if (lang) {
    const replyCode = replyLanguage ?? lang;
    const replyName = languageName(replyCode);
    runtime.push(`Language: ${replyCode}. Reply in ${replyName} on every turn, even when the customer answers with one word in another language ("sí", "En pareja!"): that does not change the reply language. Earlier replies in the history, even in another language, do not decide it: the language is this line's. CATALOGO and DATOS are written in Spanish: translate them when you reply.${replyCode === 'en' ? ' Write amounts with English separators (1,234,000), even where DATOS writes 1.234.000.' : ''}`);
    if (languageSwitchedThisTurn) {
      runtime.push(`IDIOMA CAMBIADO: el cliente pasó a escribir en ${replyName}. Responde en ${replyName} desde este mensaje, sin comentar el cambio ni preguntar en qué idioma seguir. Tus respuestas anteriores en otro idioma no cuentan: sigue en ${replyName} hasta el final de la conversación, salvo que el cliente vuelva a cambiar.`);
    }
  }

  if (selectedExperienceId) {
    runtime.push(`EXPERIENCIA ACTIVA: ${selectedExperienceId}`);
  }

  if (entryMarker) {
    runtime.push(`ENTRADA: ${entryMarker.temperature} (${entryMarker.code}). Es un marcador interno: nunca lo menciones, expliques ni repitas al cliente.`);
    // Only point at the segment when DATOS actually rendered it, otherwise the model
    // would go looking for an ENTRY_SEGMENT block that does not exist.
    if (entrySegment) {
      runtime.push(
        `SEGMENT_DETECTED: ${entryMarker.code}. Usa el bloque ENTRY_SEGMENT ${entryMarker.code} de DATOS (valueHook, diagnosisQuestion, planMatch). Si el comportamiento del cliente contradice el segmento, manda el comportamiento real.`,
      );
    }
    // With the destination pending there is no segment, but the turn still gets the
    // destination question: without this cue it was asked next to a group question.
    if (entrySegment || sitePending) {
      runtime.push(
        'UNA SOLA PREGUNTA: máximo un ¿ y un ? en todo el mensaje. Opciones A/B/C van dentro de esa única pregunta, nunca en una segunda.',
      );
    }
    if (priorContext) runtime.push(`CONTEXTO PREVIO: ${priorContext}`);
    // The method lives in whatsapp-sales.skill.md §T2 Retarget; this only routes to it. Before
    // 2026-11-12 the R01 segment's own question carried the blocker diagnosis.
    if (retargetingWithHistory && !returning) {
      // "Sin precio" alone lost to the CATALOGO about one turn in ten: the model
      // volunteered a total on the diagnosis turn even with QUOTE LOCK already
      // suppressed by `returnWithoutPriceAsk` (live ES CI 2026-11-24,
      // entry-retarget-R01-with-history 53). The explicit token ban is the wording
      // APERTURA DE ANUNCIO has carried in production since 2.5.1.
      // A return that ASKS the price or the dates is answered first (live 2026-12: "¿cuánto
      // vale?" got only the blocker question); the ban holds for whatever was not asked.
      const asks = latestCustomerMessage ?? '';
      const asksPrice = !!priceAskedThisTurn;
      const asksDates = /\b(?:fechas?|cu[aá]ndo|salidas?|disponib\w*|dates?|when|availab\w*)\b/i.test(asks);
      const priceBan = 'Sin precios, sin $, sin COP, sin totales, sin "desde" y sin anticipo, aunque el CATALOGO los traiga';
      const returnRules = asksPrice || asksDates
        ? `El cliente pregunta ${[...(asksPrice ? ['el precio'] : []), ...(asksDates ? ['las fechas'] : [])].join(' y ')}: respóndelo primero con los datos de RUNTIME y CATALOGO${asksPrice ? ' (total solo de QUOTE LOCK; si falta grupo, destino o plan, pide ese dato como única pregunta)' : `. ${priceBan}`}, y cierra con una sola pregunta.`
        : `Una sola pregunta por el freno. ${priceBan}: en este turno solo diagnosticas el freno.`;
      runtime.push(`RETORNO CON HISTORIAL: el cliente ya escribió antes. Aplica §T2 Retarget de whatsapp-sales: retoma solo lo que CONTEXTO PREVIO y el historial muestran (sin datos, no inventes familiaridad). Sin presentación. ${returnRules}`);
      runtime.push('Si el cliente ya expresó interés por una ruta en un vehículo concreto, nombra ese vehículo en la primera frase, aunque no haya elegido plan. No basta con recordar el destino o el grupo. Usa solo sus mensajes, nunca deduzcas el vehículo del marcador.');
    }
  }

  // Export 2026-11-07: ad leads answered a price or plan menu in the first reply far
  // less than a group question (2.3.0: 32% replied). The method lives here, not in a
  // skill file: as skill text the model applied it inconsistently.
  // 2.5.1: a security question gets the catalog wording only. Live 2026-11-16 (EN) the bot
  // invented "military bases" and named the valley; business.md §9 bans both.
  if (typeof latestCustomerMessage === 'string' && SECURITY_QUESTION.test(latestCustomerMessage)) {
    runtime.push(`SEGURIDAD: si pregunta por seguridad, responde solo con esto: ${facts.safetyAnswer}. No menciones bases militares, ejército, grupos armados ni el nombre de la región o del valle. Nunca digas "100% seguro".`);
  }

  if (adOpeningTurn && !returning && (!sitePending || siteQuestionDeferred) && !pausedPlan && !proactiveMode) {
    runtime.push(
      'APERTURA DE ANUNCIO: primer mensaje de un lead de anuncio y aún no conoces el grupo. El anuncio prometió que quien fundó Andean Scapes le cuenta en persona. '
      // 340 characters: live EN 2026-11-18 openers ran 365-401 against the 400 scenario cap.
      // English overshoots by up to 100 (live EN 2026-12-29: 406 and 439), so it gets 300.
      + `En 2 o 3 líneas, máximo ${lang === 'en' ? '50 palabras y 300' : '60 palabras y 340'} caracteres, sin viñetas: (1) preséntate en primera persona con tu identidad de PERSONA; `
      + '(2) una frase de valor: parafrasea el valueHook del ENTRY_SEGMENT conservando el detalle concreto que lo distingue (cómo llega o con quién viaja); si el segmento no trae valueHook, toma ese ángulo de su diagnosisQuestion o planMatch (ruta 4x4, moto, niños); sin segmento, una imagen concreta de la mina con los guías de la región; no hace falta que sepa de esmeraldas; '
      // Facts come from catalog `sharedFacts` (SHARED_FACTS_FALLBACK until the feed sets them).
      // Clarity before price (2.5.1): the first message says what the experience is (a weekend,
      // with a night there) so the lead does not read it as a day trip or a pickup from Bogotá.
      // It never promises the price: the price comes once the lead answers the group question.
      + `(3) obligatoria, una frase de claridad del plan: es un ${facts.tripLength}; solo si no preguntó por transporte, ${facts.arrival}; no escribas esa condición; `
      + '(4) una única pregunta: si viajaría por su cuenta, en pareja o en grupo (forma neutra: nunca "solo" ni "sola", no sabes su género), con el motivo "para recomendarte el plan" dentro de la pregunta: nada después del "?" '
      + '(si el cliente o el ENTRY_SEGMENT hablan de niños: cuántos van y qué edades tienen los niños). '
      + 'Aunque diga que ya consultó antes, sin historial no preguntes qué lo frenó: eso va en el turno siguiente. '
      + 'Sin precios, sin $, sin "desde", sin "valor exacto", sin "te cuento el precio", sin menú de planes (no enumeres los planes ni sus nombres) y sin fechas, aunque el cliente los pida. '
      + (siteQuestionDeferred ? `El destino (${joinList(siteShortNames, 'o')}) se pregunta después, con el grupo. ` : '')
      + 'Si nombró un plan o una duración, reconócelo en media frase sin precio. '
      // Live 2026-11-16: "¿es un día nada más?" got "Sí, hay un plan de pasadía" with no weekend: the confusion the owner sees.
      + `Si pregunta si es de un solo día o ida y vuelta, responde primero que el plan es de ${facts.tripLength}; ${facts.dayOption}. `
      + 'Ruta, vías o ferry solo si los preguntó.',
    );
  }

  // The reply is the caption of the persona's photo: a caption with no name under a face
  // reads as anonymous. Only the opening clause changes; the turn's method is unchanged.
  if (greetingPhotoTurn && !returning) {
    runtime.push(lang === 'en'
      ? 'GREETING PHOTO: this reply goes as the caption of your photo. Add your name in half a sentence at the start ("I\'m <your PERSONA name>, from Andean Scapes"); that is the only change. The rest of the reply is exactly what the other RUNTIME cues ask for this turn: if they ask you to quote, quote in this same message. Never postpone or replace an answer because of the introduction. Do not name anyone else on the team.'
      : 'FOTO DE SALUDO: esta respuesta va como pie de tu foto. Agrega tu nombre en media frase al inicio ("Soy <tu nombre de PERSONA>, de Andean Scapes"); es el único cambio. El resto es exactamente lo que piden las demás líneas de RUNTIME en este turno: si piden cotizar, cotiza en este mismo mensaje. Nunca aplaces ni reemplaces una respuesta por presentarte. No nombres a nadie más del equipo.');
  }

  if (returning) {
    // §REGRESO holds the general rules; the turn-specific how-to lives here because the
    // skill text is in every prompt, and a §REGRESO example ("con cotización entregada:
    // ¿qué te frenó?") leaked into ordinary priced turns and replaced the cupo offer
    // (live two-doubts-then-cupo-offer 0/4).
    const opening = 'Su mensaje puede ser el texto prellenado de un anuncio: no es una consulta nueva ni un primer contacto; no te presentes ni describas la experiencia. '
      + 'Primera oración: su caso con estos datos ("Venías [GRUPO] mirando [PLAN] para [FECHA]."; la fecha solo si no trae "(ya pasó)").';
    // A price question on a return is answered (fresh QUOTE LOCK, invariant 14): the
    // blocker question and the no-price rule would contradict it.
    const close = returningPriceQuestion
      ? ' Luego responde lo que pregunta según QUOTE LOCK, con una sola pregunta al final.'
      : ' Luego una sola pregunta por el freno, con las opciones de `bloqueo=` o de `frenos probables=`. Sin precio.';
    runtime.push(`REGRESO: ${returning}. Aplica §REGRESO de whatsapp-sales. ${opening}${close}`);
  }

  // State only. The plan-sticky rule itself lives in whatsapp-sales.skill.md
  // ("Plan sticky"), per the skills-v2 rule that methodology stays in the MD skills.
  const knownPlan = pausedPlan ? undefined : collectedFields?.plan;
  if (pausedPlan) {
    const site = getUnavailableSites(activeExperience).find(entry => entry.planIds.includes(collectedPlanId ?? ''));
    runtime.push(`DESTINO GUARDADO NO DISPONIBLE: ${site?.siteName}. Aplica la nota del destino pausado de CATALOGO. No cotices ni inicies reserva; no emitas marcadores de fotos. No asumas que el cliente eligio otro destino.`);
  }
  if (typeof knownPlan === 'string' && knownPlan.trim()) {
    runtime.push(`PLAN ACTIVO: ${knownPlan.trim()}`);
  }

  if (collectedFields && Object.keys(collectedFields).length > 0) {
    const fieldLines: string[] = [];
    let populatedCount = 0;
    for (const [k, v] of Object.entries(collectedFields)) {
      if (v != null) {
        fieldLines.push(`  - ${k}: ${v}`);
        populatedCount += 1;
      }
    }
    if (fieldLines.length > 0) {
      runtime.push('LO QUE YA SABEMOS DE ESTE CLIENTE (NO vuelvas a preguntar esto):\n' + fieldLines.join('\n'));
      // Not on the ad opener: language, site and dateStatus are always populated, so the
      // count alone told it "ya avanzada, no te presentes" against APERTURA DE ANUNCIO.
      if (populatedCount >= 2 && !returning && !adOpeningTurn) {
        runtime.push(
          'CONTINUACION: Esta conversacion ya esta avanzada. NO te presentes de nuevo ni empieces desde cero. Sigue desde donde quedaste usando los datos de arriba.',
        );
      }
    }
  }

  if (salesPhase) {
    runtime.push(`SALES PHASE ACTUAL: ${salesPhase}`);
  }
  if (leadPain) {
    runtime.push(`DOLOR CONOCIDO DEL LEAD: ${leadPain}`);
  }
  const knownPeople = collectedFields?.personas;
  if (typeof knownPeople === 'number' && knownPeople > skills.salesStrategy.maxGroupSizePerDate) {
    const quotable = isPricingAvailable(activeExperience)
      && activePlans.some(plan => calculatePriceQuote(activeExperience, { planId: plan.id, people: knownPeople }) != null);
    runtime.push(quotable
      ? `GRUPO GRANDE: ${knownPeople} personas (max regular por fecha ${skills.salesStrategy.maxGroupSizePerDate}). Da el total normal de QUOTE LOCK; el equipo solo debe validar que la fecha tenga cupo para el grupo completo. No confirmes cupo.`
      : `GRUPO GRANDE: ${knownPeople} personas (max regular ${skills.salesStrategy.maxGroupSizePerDate}). El equipo debe validar capacidad y precio exacto. No inventes.`);
  }
  // QUOTE LOCK only when the plan is genuinely settled: either the customer chose
  // it, or the experience has exactly one plan so there is nothing to choose.
  // Never fall back to plans[0] — that would inject an "authoritative" total for a
  // plan the customer never picked and push the model past the price gate.
  if (sites.length >= 2) {
    if (selectedSiteId) {
      const siteName = sites.find(site => site.id === selectedSiteId)?.name ?? selectedSiteId;
      runtime.push(`SITIO ACTIVO: ${selectedSiteId} (${siteName})`);
    } else if (proactiveMode) {
      // The consent ask owns this message; the destination is asked when the customer replies.
    } else if (siteQuestionDeferred) {
      // Named apart from SITIO PENDIENTE on purpose: the skills tell the model to ask the
      // destination whenever that token appears.
      runtime.push(`DESTINO SIN ELEGIR: aún no sabes el grupo. No preguntes por destino o región en este turno: la única pregunta es si viaja por su cuenta, en pareja o en grupo (forma neutra, sin "solo"/"sola"). No nombres planes ni precios. En la frase de valor usa solo lo que SITE_SELECTION dice que comparten los destinos (${facts.highlights}): no nombres ${joinList([...siteShortNames, ...facts.siteOnlyTerms], 'ni')}, ${entryMarker || adOpeningTurn ? `porque el video pudo ser de cualquiera de ${sites.length === 2 ? 'los dos' : 'ellos'}` : 'porque aún no eligió destino'}. Si el cliente pregunta por un destino, responde breve y vuelve a la pregunta de grupo.`);
    } else {
      const siteList = sites.map(site => `${site.id} (${site.name ?? site.id})`)
        .join(' | ');
      const meetingPoints = sites.flatMap(site => {
        const point = activeExperience.sites?.[site.id]?.meetingPoint;
        return point ? [`${site.name ?? site.id}: ${point}`] : [];
      }).join(' | ');
      const priceNote = pendingPriceQuestion ? ' Pidió precio: dile en media frase que depende del destino y lo das apenas elija.' : '';
      // Live 2026-11-12 (release 2.5.0 eval): "is it close?" / "is it safe?" / "can you pick me
      // up?" got the answer plus the full two-region pitch (340-460 chars). The answer comes
      // first and the destination is asked by name only; the regions are explained next turn.
      // Owner 2026-11-18: a generic comparison called Chivor "la más offroad", which can read as
      // "needs an off-road vehicle"; places are compared by place, vehicles only on interest.
      const regionsCue = otherQuestionThisTurn
        ? ' El cliente hizo otra pregunta: respóndela primero en 1 o 2 frases con hechos del CATALOGO (si hablas del punto de inicio, identifica el pueblo y su destino; si aún no eligió, distingue los destinos sin asumir uno; planes y precios esperan al destino); luego pregunta a cuál de las regiones quiere ir, en una sola frase que solo las nombre con su ubicación, sin describirlas.'
        : ' Explica las regiones según SITE_SELECTION, con una diferencia real de cada destino tomada de SITE_SELECTION y CATALOGO; si el cliente o el anuncio ya mostraron un interés, conéctalo con la región que más lo cumple según SITE_SELECTION, sin descartar la otra: elige el cliente. Compara por el lugar: sin un interés en moto, carro, 4x4 o ruta, no describas ningún destino por su vía, el 4x4 o lo offroad. Si el cliente hizo otra pregunta, respóndela en una frase antes.';
      // The answer plus the destination question needs more room than the question alone
      // (live safety answer: 4 required facts + destination = 340-380 chars).
      if (otherQuestionThisTurn && SHORT_TRIP_QUESTION.test(latestCustomerMessage ?? '')) {
        runtime.push(`SITIO PENDIENTE: ${siteList}. Corrige primero la expectativa de cercanía: niega explícitamente que sea una visita corta, da el rango de horas de viaje del CATALOGO y la duración real (${facts.tripLength}). Después una sola pregunta para elegir entre ${joinList(siteShortNames, 'o')}, solo sus nombres. Sin itinerario, puntos de encuentro, planes ni precios. Máximo 240 caracteres en total.`);
      } else {
        const siteLimit = otherQuestionThisTurn ? REPLY_CHAR_LIMIT.siteQuestionWithAnswer : REPLY_CHAR_LIMIT.siteQuestion;
        runtime.push(`SITIO PENDIENTE: ${siteList}. Confirma destino antes de plan o precio; esa es la única pregunta de este turno.${regionsCue}${otherQuestionThisTurn && meetingPoints ? ` Si pregunta dónde inicia o por salida desde otra ciudad, indica los puntos de inicio según el destino: ${meetingPoints}. No digas solo "el pueblo"; explica que llegar es por cuenta del cliente salvo que pida transporte privado.` : ''}${priceNote} Máximo ${siteLimit} caracteres en total.`);
      }
    }
  }

  const lockedPlanId =
    typeof knownPlan === 'string' && knownPlan.trim() ? knownPlan.trim()
    : activePlans.length === 1 ? activePlans[0].id
    : null;
  const knownDate = collectedFields?.date ?? collectedFields?.fecha;
  // Day-level only ("14 de noviembre", "7 de agosto"). Month-only ("noviembre") is
  // still discovery — T3b would skip motive/date choice and jump to payment CTA.
  const hasConcreteDate = isConcreteDayDate(knownDate);
  const informationalCloseTurn = input.requestedAvailabilityDate !== undefined || !!(input.depositQuestion || input.closeAcknowledgment);
  const englishBookingBeforeDay = (replyLanguage ?? lang) === 'en' && priceGiven && lockedPlanId
    && !hasConcreteDate && !pausedPlan && !informationalCloseTurn && !priceObjectionThisTurn
    && !closeCtaAcceptedThisTurn && !proactiveMode && hasPublicPaymentFacts(skills)
    && /\bhow\s+(?:do|can|should)\s+(?:i|we)\s+(?:book|reserve)\b/i.test(latestCustomerMessage ?? '');
  // Date accept without price: must deliver exact total first (T3a).
  // Date accept with price: close CTA + anticipo flow (T3b).
  const priceBeforeCloseTurn = Boolean(
    !informationalCloseTurn && !priceGiven && dateSelectedThisTurn && hasConcreteDate && typeof knownPeople === 'number' && lockedPlanId,
  );
  const t3bCloseTurn = Boolean(
    !input.dateReviewPause && !informationalCloseTurn && !priceObjectionThisTurn && !closeCtaAcceptedThisTurn && priceGiven && hasConcreteDate && typeof knownPeople === 'number' && lockedPlanId,
  );
  // Pushed here, not with the other phase cues, because its wording depends on
  // `t3bCloseTurn`. The generic tail ("Fechas/motivo → solo fechas + 1 pregunta") is right
  // while the customer is still choosing a date, but on a close turn it CONTRADICTS
  // `ESTADO DE TURNO: T3b` — the inbound IS a date, so the model read "only dates + 1
  // question" and answered with a T3a-shaped soft question instead of the anticipo CTA
  // (live `vacation-motive-discovery-baredate`, 1/3 runs). The no-re-quote half must stay
  // in both variants: it is what stops the model re-pricing a DIFFERENT plan on the close.
  if (priceGiven) {
    const transportObjection = priceObjectionThisTurn && transportObjectionThisTurn && !t3bCloseTurn && !closeCtaAcceptedThisTurn;
    if (transportObjection) {
      // The transport is the objection, not the plan: keep the plan and price it
      // WITHOUT transport. Cheaper plans are only listed, also without transport, for
      // a customer who says the plan itself weighs too.
      const planOnly = typeof knownPeople === 'number' && lockedPlanId
        ? calculatePriceQuote(activeExperience, { planId: lockedPlanId, people: knownPeople, transportNeed: 'own' })
        : null;
      const alternatives = planOnly && lockedPlanId && typeof knownPeople === 'number'
        ? listCheaperPlanQuotes(activeExperience, lockedPlanId, knownPeople, 'own') ?? []
        : [];
      const planLine = planOnly
        ? `el plan ${lockedPlanId} para ${planOnly.people} personas queda en ${formatMoney(planOnly.planTotal, planOnly.currency)} ${planOnly.currency} sin transporte; ese total no cambia.`
        : 'el plan elegido no cambia.';
      const alternativesLine = alternatives.length > 0
        ? ` salvo que el cliente diga que el plan tambien le pesa; en ese caso solo puedes cotizar sin transporte: ${alternatives.map(option => `- ${option.planId}: ${formatMoney(option.total, option.currency)} ${option.currency}`).join(' | ')}`
        : '';
      runtime.push(`OBJECION DE TRANSPORTE: el cliente objeta el transporte privado, no el plan. Separa los valores: ${planLine} El transporte privado es opcional y aparte. Explica en 1 frase por que cuesta eso usando solo hechos del CATALOGO de este sitio (CLARIFICACIONES, rules, LOGISTICS / ROUTE), sin dramatizar; si el CATALOGO no lo explica, no inventes razones. Ofrece la alternativa de llegada que el CATALOGO de este sitio indique. No ofrezcas otros planes${alternativesLine}. No inventes descuentos. Una sola pregunta: como prefiere llegar.`);
    } else if (priceObjectionThisTurn && !t3bCloseTurn && !closeCtaAcceptedThisTurn) {
      const alternatives = typeof knownPeople === 'number' && lockedPlanId
        ? listCheaperPlanQuotes(activeExperience, lockedPlanId, knownPeople, typeof collectedFields?.transporte === 'string'
          ? collectedFields.transporte as TransportNeed
          : undefined)
        : null;
      const missingComparisonInput = typeof knownPeople !== 'number'
        ? 'grupo'
        : !lockedPlanId ? 'plan' : 'precio completo o transporte confirmado';
      runtime.push(alternatives == null
        ? `OBJECION DE PRECIO: COMPARACION INCOMPLETA. Falta ${missingComparisonInput}. No afirmes que no existen opciones mas economicas ni compares totales parciales con completos. Pide el dato faltante o explica que el equipo debe validar el precio pendiente; usa CATALOGO para describir diferencias de alcance sin inventar valores.`
        : alternatives.length > 0
        ? `OBJECION DE PRECIO: el cliente cuestiona el valor. Puedes cotizar solo estas alternativas realmente mas economicas para ${knownPeople} personas; cada total es autoritativo: ${alternatives.map(option => `- ${option.planId} (${option.siteName}): ${formatMoney(option.total, option.currency, lang === 'en' ? 'en' : 'es')} ${option.currency}.${typeof knownPeople === 'number' ? perPersonQuoteCue(option.total, knownPeople, option.currency, lang === 'en' ? 'en' : 'es') : ''}`).join(' | ')}. No inventes descuentos. La sede alternativa solo aparece porque su total es menor que la opcion mas economica de la sede activa.`
        : 'OBJECION DE PRECIO: el cliente cuestiona el valor. No hay una alternativa de plan con menor precio en el catalogo para este grupo. No inventes descuentos ni presentes otra sede como mas economica. Explica con brevedad que cambia entre los planes disponibles en CATALOGO y pregunta si quiere comparar su alcance.');
    } else {
      runtime.push(
        t3bCloseTurn
          // 2.5.1: the quote now comes before the plan is chosen; when plan and date arrive together the model
          // re-quoted ("For 2 people, CORE comes to...") in ~half the live EN runs instead of closing.
          ? 'PRECIO YA ENTREGADO: no repitas el total ni $ ni COP, y no cotices otro plan, aunque el cliente elija el plan en este mismo mensaje: el total ya lo vio. No vuelvas a ofrecer fechas. Sigue la variante T3b indicada en ESTADO DE TURNO.'
          : 'PRECIO YA ENTREGADO: no repitas $ ni COP del plan salvo que el cliente pida otra cotización.'
            + (englishBookingBeforeDay || input.dateReviewPause ? '' : ' Fechas/motivo → solo fechas + 1 pregunta.'),
      );
    }
  }
  if (priceBeforeCloseTurn) {
    const quote = calculatePriceQuote(activeExperience, {
      planId: lockedPlanId,
      people: knownPeople,
      transportNeed: typeof collectedFields?.transporte === 'string'
        ? collectedFields.transporte as TransportNeed
        : undefined,
    });
    if (quote) {
      runtime.push(
        'ESTADO DE TURNO: T3a. El cliente eligió una fecha concreta en este inbound y todavía no recibió el precio. Aplica whatsapp-sales.skill.md §T3a usando QUOTE LOCK.',
      );
    }
  }
  // Live EN 2026-11-18 (closing-restates-meeting-point): a Chivor CORE close stated 50%, the
  // Coscuez deposit, read from deposit_by_plan. The close cues carry this plan's own anticipo.
  const planDepositPercent = lockedPlanId ? getPublicPaymentFactsForPlan(skills, activeExperience, lockedPlanId).depositPercent : null;
  const depositCue = planDepositPercent != null
    ? ` ANTICIPO DE ESTE PLAN: ${planDepositPercent}%; si nombras el anticipo, usa solo ese porcentaje.`
    : '';
  const closingIncentive = getActiveClosingIncentive(activeExperience);
  const incentiveCue = closingIncentive
    ? ` INCENTIVO DE CIERRE (solo en este cierre, una frase, una sola vez en la conversación y solo si la fecha elegida cumple la condición): ${closingIncentive}`
    : '';
  const missingOperationalField = collectedFields?.nombre == null
    ? 'nombre'
    : collectedFields?.transporte == null
      ? 'transporte'
      : 'ninguno';
  if (t3bCloseTurn && reservationRequestedThisTurn) {
    runtime.push(
      `ESTADO DE TURNO: T3b RESERVA PEDIDA. Hay fecha concreta, el precio ya fue entregado y el cliente ya pidió reservar en este inbound. Aplica whatsapp-sales.skill.md §T3b (variante reserva pedida): sin preguntar si quiere iniciar la reserva. DATO OPERATIVO FALTANTE: ${missingOperationalField}.${depositCue}${incentiveCue}`,
    );
  } else if (t3bCloseTurn) {
    runtime.push(
      `ESTADO DE TURNO: T3b. Hay fecha concreta y el precio ya fue entregado. Aplica whatsapp-sales.skill.md §T3b.${depositCue}${incentiveCue}`,
    );
  }
  if (unpublishedDateRequested) {
    runtime.push('FECHA NO PUBLICADA: el cliente pidió un día que no está en DATOS y el equipo ya fue avisado en este turno para revisarlo. Dilo así: no está publicada y el equipo la revisa; no la des por disponible, no ofrezcas revisarla (ya está en curso). Puedes nombrar la salida publicada más cercana como alternativa.');
  }
  if (closeCtaAcceptedThisTurn) {
    runtime.push(`ESTADO DE TURNO: POST-CTA. El cliente aceptó iniciar la validación y la alerta al equipo ya está en curso. Aplica whatsapp-sales.skill.md §POST-CTA. DATO OPERATIVO FALTANTE: ${missingOperationalField}.${depositCue}${incentiveCue}`);
  }
  const asksHowToReserve = typeof latestCustomerMessage === 'string'
    && /\b(?:c[oó]mo\s+reservo|como\s+reservo|c[oó]mo\s+pago|como\s+pago|c[oó]mo\s+se\s+reserva|quiero\s+reservar|how\s+(?:do\s+i\s+)?(?:book|reserve|pay)|what(?:'s|\s+is)\s+next\s+to\s+book)\b/i.test(latestCustomerMessage);
  if (!informationalCloseTurn && !priceObjectionThisTurn && !priceBeforeCloseTurn && !closeCtaAcceptedThisTurn && (asksHowToReserve || salesPhase === 'closing')) {
    runtime.push('INTENCION DE RESERVA: el cliente preguntó cómo continuar. Aplica el turno correspondiente de whatsapp-sales.skill.md según los datos conocidos.');
  }
  let compactQuote: string | undefined;
  if (typeof knownPeople === 'number' && !lockedPlanId && activePlans.length > 1) {
    const sitePlans = menuOrder(activePlans.filter(plan => plan.siteId === selectedSiteId));
    // The ad opener defers a price question until the group is known; once it is, the
    // customer gets every plan's total for that group instead of a second question.
    // Named plans ("CORE y PRIME para 2?") are quoted as asked; a missing one quotes nothing.
    const requestedPlans = requestedPlanIds?.length
      ? requestedPlanIds.map(id => sitePlans.find(plan => plan.id === id))
      : null;
    const plansToQuote = requestedPlans
      ? (requestedPlans.every((plan): plan is CatalogPlan => !!plan) ? requestedPlans : [])
      : quotablePlans(sitePlans);
    const pendingQuotes = pendingMenuQuote && sitePlans.length > 1
      ? plansToQuote.map(plan => ({ plan, quote: calculatePriceQuote(activeExperience, { planId: plan.id, people: knownPeople, transportNeed: 'own' }) }))
      : [];
    const priced = pendingQuotes.flatMap(({ plan, quote }) => (quote
      ? [{ name: plan.name, total: quote.planTotal, currency: quote.currency }]
      : []));
    const quotesComplete = pendingQuotes.length > 0 && priced.length === pendingQuotes.length;
    if (quotesComplete) {
      const moneyLang = lang === 'en' ? 'en' : 'es';
      const groupLabel = lang === 'en' ? `${knownPeople} ${knownPeople === 1 ? 'person' : 'people'}` : `${knownPeople} ${knownPeople === 1 ? 'persona' : 'personas'}`;
      // Plan 2026-11-11 (three options): the start point comes first, the core plan is the
      // recommended one, and a day plan is named without its price (its total is not quoted
      // here unless the customer named it in `requestedPlanIds`).
      const guidance = planGuidance(activeExperience, sitePlans, selectedSiteId);
      // Live 2026-11-11: the model wrote 378-407 characters in three paragraphs with the long
      // cue, so the cue states the size limit and asks for one paragraph.
      // Live 2026-11-11 (EN): "Marca/Menciona" was skipped ("I'd go with CORE", no day option),
      // the same miss the options cue had; the obligatory wording fixed it there.
      const recommendedCue = guidance.recommendedName ? `Obligatorio: conserva la etiqueta "${recommendedWord(lang)}" que trae el total de ${guidance.recommendedName}, junto a su cifra; es una de sus cuatro palabras. ` : '';
      // Clarity before number (2.5.1): one line of what the trip includes, in outcomes, before the
      // totals. The day plan is named only when the lead asked for one day or a lower budget.
      // The first sentence carries the start point too (2.4.0 price turns had it): a separate cue was dropped in live runs.
      // Live ES 2026-11-29: the 384-401 char couple quotes opened with an acknowledgment and packed
      // four inclusions into the value sentence; the ban leads now and the sentence takes at most three.
      const valueCue = `Obligatorio: sin acuse inicial ("Perfecto", "Chivor entonces", "buena elección", "Chivor it is"); la respuesta empieza directamente con una frase de valor (lo que incluye, en palabras de cliente: ${quoteValueFor(activeExperience, selectedSiteId, plansToQuote, facts)})${guidance.meetingPoint ? `, que también dice dónde empieza el plan (${guidance.meetingPoint})${arrivesOnOwn(collectedFields?.transporte) ? ' y que llegar es por cuenta del cliente (díselo en segunda persona)' : ''}` : ''}, con a lo sumo tres de esas cosas, sin lista y sin cifras; no empieces con "Para N personas" ni con un precio. Las cifras van después de esa frase. `;
      const dayCue = dayPlanRequested(latestCustomerMessage) && guidance.dayPlanNames.length > 0
        ? `Obligatorio: menciona primero, sin precio: ${guidance.dayPlanNames.join(' | ')}, y di con esas palabras, en el idioma del cliente, que es un solo día sin noche; di también que es un día largo, con ida y regreso el mismo día. `
        : '';
      // Order: the recommended overnight plan first. No deposit % here: the payment guard strips any
      // payment clause until a date is confirmed (reply-guard stripPaymentMoveWithoutDate).
      // The model copies this line verbatim, while a separate "write recomendado" instruction was
      // skipped in 4 of 9 live ES runs (2026-12-14): the catalog's recommended label rides on it.
      const totals = priced.map(entry => {
        const name = shortPlanName(entry.name) ?? entry.name;
        const label = guidance.recommendedName && name === guidance.recommendedName ? ` (${recommendedWord(lang)})` : '';
        return `${name}: ${formatMoney(entry.total, entry.currency, moneyLang)} ${entry.currency}${label}`;
      }).join(' | ');
      const priceNoPlanLimit = REPLY_CHAR_LIMIT.priceNoPlan;
      if (lang === 'en' && !dayCue) {
        const start = guidance.meetingPoint ? ` State that the plan starts at ${guidance.meetingPoint}, naming the town${arrivesOnOwn(collectedFields?.transporte) ? ', and that getting there is on your own' : ''}.` : '';
        const recommendation = guidance.recommendedName && plansToQuote.some(plan => shortPlanName(plan.name) === guidance.recommendedName)
          ? ` Keep the "recommended" label next to ${guidance.recommendedName}'s total; it counts as one of its four words.` : '';
        // The inclusion used to share one clause with the logistics ("one short sentence with
        // logistics and one shared inclusion"), and live EN dropped the inclusion while keeping
        // the logistics, so the figure arrived with no value before it — the 41%-silence shape
        // this turn exists to avoid. It is now its own obligatory sentence with the catalog
        // facts, mirroring the Spanish `valueCue` (live EN 2026-11-24, 87: the reply opened
        // "Chivor it is." and put the inclusions after the amounts).
        compactQuote = `PRECIO PEDIDO SIN PLAN: the customer already asked for a price and supplied their group and destination. Give all these totals now, even if the latest message only names the destination. Do not ask another discovery question. Maximum ${priceNoPlanLimit - 30} characters. First, obligatory: one sentence with no figures that says what the plan includes, in the customer's words (${quoteValueFor(activeExperience, selectedSiteId, plansToQuote, facts)}), and then the logistics.${start} Never open with a greeting, an acknowledgment or a restatement of their choice ("Perfect", "Chivor it is"); the amounts come only after that sentence. Next: exact totals for ${groupLabel}: ${totals}.${recommendation} Use at most four words per plan to distinguish it. No other plans, amounts or deposits. End with one short question that helps them choose by what they want: if they already said what matters to them (number of mines, horseback ride, staying overnight, budget), recommend in half a sentence the quoted plan that fits it and ask whether to check availability for the next published date in DATOS (one date, never a list), never what matters more; otherwise ask which of the differences you just gave matters more to them. Keep that question to at most 12 words, without repeating inclusions or amounts, and keep the whole reply within the character limit. Never end with a generic "which one shall we go with?".`;
      } else {
        compactQuote = `PRECIO PEDIDO SIN PLAN: el cliente pidió el precio y ya sabes el grupo. Un solo párrafo, máximo ${priceNoPlanLimit} caracteres. ${startPointCue(guidance.meetingPoint, arrivesOnOwn(collectedFields?.transporte))}${valueCue}${dayCue}Totales para ${groupLabel}, sin transporte: ${totals}. Tras cada total, a lo sumo cuatro palabras con su diferencia; no repitas lo que ya dijo la frase de valor. Copia esas cifras; no sumes ni inventes otras; no menciones anticipo ni porcentajes de pago todavía. ${recommendedCue}En este turno no hagas la diagnosisQuestion del ENTRY_SEGMENT ni un menú sin precios: el cliente pidió el precio. Una sola pregunta, que lo ayude a elegir por lo que busca: si ya dijo qué le importa (cuántas minas, cabalgata, pasar la noche, presupuesto), recomienda en media frase el plan cotizado que encaja con eso y pregunta si les reviso cupo para la próxima fecha publicada en DATOS (una sola, nunca una lista), nunca qué le importa más; si no, pregunta qué le importa más entre las diferencias que acabas de dar. Esa pregunta va en máximo 8 palabras, sin repetir las diferencias, inclusiones ni cifras, y todo el párrafo sigue dentro del máximo de caracteres. Nunca cierres con un "¿con cuál seguimos?" genérico.`;
        if (knownPeople === 1 && !dayCue) {
          compactQuote += ' El último mensaje completa el destino, no cancela la solicitud de precio. Antes de los totales, una única frase de máximo 24 palabras que reúna inicio, llegada y una inclusión. Omite la introducción al destino. Después solo los totales obligatorios con sus diferencias y la pregunta.';
        }
      }
    } else {
      // With the destination still open, SITIO PENDIENTE owns this turn's question. "Ask the plan"
      // here contradicted it: live 2026-11-18 (R01, 2 runs) asked esencial/completa, no destination.
      const gateQuestion = sitePending && !proactiveMode ? 'la única pregunta de este turno es la de SITIO PENDIENTE (destino), no el plan' : 'pregunta por el plan o la duracion';
      runtime.push(`PRICE GATE ACTIVO: ya conoces el grupo, pero falta elegir plan. No escribas precios ni totales de planes; ${gateQuestion}. Si pregunta solo por transporte, responde su precio del CATALOGO por separado, sin sumarlo a un plan no elegido.`);
    }
    // A campaign segment owns only its opening question. Once answered, a 3+ plan site
    // names every plan: the binary esencial/completa hid the day plan and "básica"
    // then matched it while the customer meant the essential overnight plan.
    if (!quotesComplete && !sitePending && !pausedPlan && !(entrySegment && entryOpeningTurn) && !proactiveMode && !consentAcceptedThisTurn
      && !otherSitePhotoRequest && entryMarker?.temperature !== 'retargeting' && sitePlans.length > 2) {
      // The ad opener deferred the segment's diagnosis to this turn: keep its angle
      // (route, vehicle, kids) when it fits the group, instead of a generic menu. The copy stays in the feed.
      // Live 2026-11-11: an unconditional "nómbralo explícitamente" made C01 ("Familiar
      // Adventure") call a couple a family adventure; a conditional "si encaja" made ES drop the
      // C02 vehicle angle 4/4. Route/vehicle stays mandatory (LESSONS C02/C03 fix); only the
      // kids/family frame depends on the stated group.
      const segmentAngle = entrySegment
        ? 'Obligatorio: nombra explícitamente en esa frase el ángulo de ruta o vehículo del ENTRY_SEGMENT (tomado de su valueHook, diagnosisQuestion o planMatch, sin copiarlas), si lo trae: dilo en la frase del punto de inicio (cómo llegan a ese pueblo en ese vehículo) y haz la pregunta para elegir pensando en esa ruta ("para la ruta en …"); el de niños o familia, solo si el grupo los incluye. Nunca digas "familiar"/"family" si es pareja o viaja solo. '
        : '';
      // Live 2026-11-11 demo: the menu named three plans with no start point, no recommendation
      // and no long-day warning, so the customer chose without knowing what each one implies.
      const guidance = planGuidance(activeExperience, sitePlans, selectedSiteId);
      // Live 2026-11-11 (first run): with plain wording the model dropped the start point and
      // paraphrased the recommendation away, so both are stated as obligatory.
      const recommendedCue = guidance.recommendedName ? ` Obligatorio: escribe la palabra "${recommendedWord(lang)}" junto a ${guidance.recommendedName}, con su beneficio del CATALOGO.` : '';
      // Handoff 2026-11-18: BASIC appeared unasked in 9/27 2.5.1 threads on weekend-ad traffic.
      // The day plan is shown only when asked for (displayedPlans), and then said as a single day.
      const shownPlans = displayedPlans(sitePlans, latestCustomerMessage);
      const shownDayPlans = guidance.dayPlanNames.filter(name => shownPlans.some(plan => (shortPlanName(plan.name) ?? plan.name) === name));
      const dayCue = shownDayPlans.length > 0
        ? ` ${shownDayPlans.join(' | ')}: di que es un solo día, con ida y regreso el mismo día${shownPlans.length > shownDayPlans.length ? '; va al final, no como plan principal' : ''}.`
        : '';
      // Live ES CI 2026-12-14 (ad-info-pareja-core-quote 70): the C01 diagnosisQuestion is itself
      // a three-plan menu naming the day plan, and Spanish copied it verbatim over this cue.
      const hidesPlans = shownPlans.length < sitePlans.length;
      const segmentMenuCue = entrySegment
        ? `Esta lista reemplaza la diagnosisQuestion del ENTRY_SEGMENT: no copies esa pregunta${hidesPlans ? ' ni nombres planes fuera de esta lista' : ''}. `
        : '';
      const ownArrivalOptions = arrivesOnOwn(collectedFields?.transporte);
      const startCue = guidance.meetingPoint
        ? `${startPointCue(guidance.meetingPoint, ownArrivalOptions)}Obligatorio: abre la respuesta con ese punto de inicio${ownArrivalOptions ? ' y que llegar es por su cuenta' : ''}. `
        : '';
      // Short names only: with "CORE — 2 Dias / 1 Noche (2D/1N)" in the cue the model copied the
      // duration into the menu (release 2.5.0 eval, no-plan-offer-turn2 1/2). The day plan's
      // single day is still said through dayCue.
      runtime.push(`OPCIONES DE PLAN ESTE TURNO: ${shownPlans.map(plan => shortPlanName(plan.name) ?? plan.name).join(' | ')}. No escribas duraciones como "2 días / 1 noche"; del plan de un día di solo que es un solo día. ${segmentMenuCue}${startCue}${segmentAngle}Presenta todas estas opciones por nombre y una diferencia breve de CATALOGO, sin precios. No reduzcas la eleccion a esencial/completa.${recommendedCue}${dayCue} Un solo párrafo, máximo ${REPLY_CHAR_LIMIT.planOptions} caracteres. Una sola pregunta para elegir.`);
    }
  }
  // Live 2026-11-01/02: "quiero el plan 2D/1N" was answered "el 2D/1N es CORE" four
  // times, hiding PRIME, which has the same duration. State only: the plans come from
  // the catalog and the model writes the sentence.
  const askedDuration = !lockedPlanId && latestCustomerMessage ? mentionedDuration(latestCustomerMessage) : null;
  const sameDurationPlans = askedDuration && !sitePending && !pausedPlan && selectedSiteId
    ? activePlans.filter(plan => plan.siteId === selectedSiteId
      && plan.duration.toLowerCase().replace(/\s+/g, '') === askedDuration)
    : [];
  if (sameDurationPlans.length > 1 && !proactiveMode && !consentAcceptedThisTurn) {
    // Owner 2026-11-02: also name the site's other plans as an alternative of another
    // duration. Since 2026-11-18 the day plan is one only when the customer asked for it.
    const otherPlans = displayedPlans(activePlans.filter(plan => plan.siteId === selectedSiteId), latestCustomerMessage)
      .filter(plan => !sameDurationPlans.includes(plan));
    const alternative = otherPlans.length > 0
      ? ` Obligatorio en esta misma respuesta: nombra también, en una frase corta, ${otherPlans.map(plan => `${plan.name} (${plan.duration})`).join(' | ')} como alternativa de otra duración.`
      : '';
    runtime.push(`DURACION COMPARTIDA: ${sameDurationPlans.map(plan => shortPlanName(plan.name) ?? plan.name).join(' | ')}. La duración que pidió corresponde a todos estos planes. Esta consulta concreta tiene prioridad sobre la regla de apertura sin menú: en la primera frase escribe TODOS esos nombres con una diferencia breve de cada uno según CATALOGO. Si pidió fechas, da después una salida publicada con día y mes de DATOS. Sin precios si no los pidió.${alternative} Mantén una sola pregunta, la del turno.`);
  }
  // Explicit choice only: a single-plan catalog sets lockedPlanId from "Hola" onward.
  // Close, consent, proactive and other-site turns own their question.
  if (
    collectedPlanId && !pausedPlan && typeof knownPeople !== 'number' && !sitePending
    && !closeCtaAcceptedThisTurn && !consentAcceptedThisTurn && !proactiveMode && !otherSitePhotoRequest
  ) {
    runtime.push('GRUPO DESCONOCIDO: el cliente eligió plan pero no dijo cuántas personas viajan. No escribas totales ni asumas un tamaño de grupo; la pregunta de avance de este turno es cuántas personas viajan.');
  } else if (
    // A bare "Precio" later in the chat, with no plan and no group: 2.7.0 answered with a
    // couple total as if the group were known (export 2026-12).
    !collectedPlanId && quoteRequestedThisTurn && typeof knownPeople !== 'number' && !sitePending
    && !entryOpeningTurn && !adOpeningTurn && !pendingPriceQuestion
    && !closeCtaAcceptedThisTurn && !consentAcceptedThisTurn && !proactiveMode && !otherSitePhotoRequest
  ) {
    runtime.push('PRECIO SIN GRUPO: el cliente pidió precio pero no dijo cuántas personas viajan. No escribas un total de pareja ni de ningún tamaño de grupo como si lo supieras; la pregunta de avance de este turno es cuántas personas viajan.');
  }
  // Gated on `!priceGiven`: QUOTE LOCK must never coexist with the
  // `PRECIO YA ENTREGADO` cue, which forbids repeating the total. Their
  // contradiction made live `buying-signal-payment-facts` re-quote instead of
  // naming anticipo + methods (§T8).
  const galleryImages = getGalleryImages(scopeGalleryToPlan(skills, collectedPlanId), selectedExperienceId ?? activeExperience.id);
  const brochureCheckPlanId = brochurePlanId === undefined ? collectedPlanId : brochurePlanId;
  const hasPlanBrochure = !!findPlanBrochureImage(
    getDynamicPlanImages(skills),
    selectedExperienceId ?? activeExperience.id,
    brochureCheckPlanId,
  );
  const firstGallery = planSelectedThisTurn && !videoRequested && !galleryShown && (galleryImagesRemaining ?? 0) > 0;
  let quotePhoto: { planId: string; siteId: string; theme: string } | undefined;
  let quotePhotoCue = '';
  if (quoteScenario && quoteScenario.people.length > 0 && lockedPlanId && !proactiveMode && !t3bCloseTurn && isPricingAvailable(activeExperience)) {
    runtime.push(scenarioQuoteLock(skills, activeExperience, lockedPlanId, quoteScenario, collectedFields?.transporte, lang === 'en' ? 'en' : 'es'));
  } else if (!t3bCloseTurn && !priceGiven && typeof knownPeople === 'number' && lockedPlanId && isPricingAvailable(activeExperience)) {
    const quote = calculatePriceQuote(activeExperience, {
      planId: lockedPlanId,
      people: knownPeople,
      transportNeed: typeof collectedFields?.transporte === 'string'
        ? collectedFields.transporte as TransportNeed
        : undefined,
    });
    // A return that neither asks the price nor chooses a plan gets no total at all: with the total
    // in the cue the model priced the return turn anyway (live ES 2026-11-18, entry-retarget-R01-with-history 47).
    const returnWithoutPriceAsk = (!!retargetingWithHistory || !!returning) && !quoteRequestedThisTurn && !returningPriceQuestion;
    if (quote && !returnWithoutPriceAsk) {
      const amount = quote.total ?? quote.planTotal;
      const transportNote = quote.requiresTransportConfirmation
        ? ' Transporte adicional pendiente de confirmacion; no inventes ese valor.'
        : '';
      // Live 2026-10-28: "total + ¿Tienen alguna fecha en mente?" left two quoted leads
      // with nothing concrete to answer. Without a chosen day the close names dates.
      // A retarget or return turn diagnoses the blocker first (referent.h): pushing a
      // quote close there made the model price the opener (live R01-with-history 0/2).
      // `returning` is the REGRESO cue (returning-lead feature); without it only the marker gates.
      // A new R01 lead from the culture videos has nothing to diagnose (owner brief 2026-11-12).
      const diagnosisTurn = !!retargetingWithHistory || !!returning;
      const offerDates = hasConcreteDate || diagnosisTurn ? [] : datesToOfferAfterQuote(skills, activeExperience, lockedPlanId, knownDate, lang ?? 'es');
      // Plan 2026-11-11: a chosen day plan is a long day; say so with the same total, no figures here.
      const lockedPlan = activePlans.find(plan => plan.id === lockedPlanId);
      const dayTripCue = DAY_PLAN_DURATION.test(lockedPlan?.duration ?? '')
        ? ' Plan de un solo día: obligatorio en esta misma respuesta, di que es un día largo, con ida y regreso el mismo día, usando hechos del CATALOGO.'
        : '';
      // Live 2026-11-11 demo: the quote called CORE "la experiencia esencial" on a three-plan
      // site and gave no start point, so "includes transport" stayed an open assumption.
      const lockedSitePlans = activePlans.filter(plan => plan.siteId === lockedPlan?.siteId);
      const lockedGuidance = planGuidance(activeExperience, lockedSitePlans, lockedPlan?.siteId);
      // Export 2026-11-11: leads with one question before the price replied 65% vs 49%; the top
      // questions were how to get there and how long it takes, i.e. the size of the trip. The
      // quote opens with it once, honestly (anti-marketing, not pressure). Live: as separate
      // clauses the model kept one idea and dropped another, so it is one ordered checklist.
      // A quote that carries (or awaits) private transport must not say getting there is theirs.
      const ownArrival = quote.transportTotal == null && !quote.requiresTransportConfirmation;
      const overnight = !!lockedPlan && !DAY_PLAN_DURATION.test(lockedPlan.duration ?? '');
      // Facts only: the opening's wording (anti-marketing, value reason) lives in
      // whatsapp-sales.skill.md §FASE 3 "Apertura de cotización" (invariants 1 and 9).
      // Inclusions come from the plan's own catalog `includes`: Coscuez has a rural hotel and
      // conventional local transport, so no fixed list is stated here.
      // Live 2026-11-11: four equal ideas in ~340 characters lost the anti-marketing line about
      // half the time, so the two that size the trip are marked obligatory.
      const arrivalFact = ownArrival && lockedGuidance.meetingPoint
        ? `INICIO=${lockedGuidance.meetingPoint}; LLEGADA=por cuenta del cliente` : 'LLEGADA=no la menciones';
      const openingFacts = [
        `PLAN_CON_NOCHE=${overnight ? 'si' : 'no'}`,
        overnight ? 'IDEAS_OBLIGATORIAS=1,2' : null,
        lockedPlan ? `DURACION=${lockedPlan.duration}` : null,
        arrivalFact,
      ].filter((fact): fact is string => fact !== null);
      // T3a (date just chosen, price not yet given) owns its own structure; live the opening
      // displaced its close (date-pick-price-then-close-T3b 100 → 87).
      let openingCue = '';
      if (!diagnosisTurn && !priceBeforeCloseTurn && lockedPlan) {
        const theme = quotePhotoTheme(lockedPlan);
        if (firstGallery && !informationalCloseTurn && input.quotePhotosAvailable && hasPlanBrochure && brochureCheckPlanId === lockedPlan.id
          && !galleryRequestThemes?.length && !otherSitePhotoRequest && !priceObjectionThisTurn
          && !sitePending && !pausedPlan && theme && lockedPlan.siteId && selectedSiteId === lockedPlan.siteId
          && galleryImages.some(image => image.siteId === lockedPlan.siteId && image.type === theme)) {
          quotePhoto = { planId: lockedPlan.id, siteId: lockedPlan.siteId, theme };
          // Live 2.9.0 (plan-selection-gallery): "The CORE plan" got a praise line as a third
          // paragraph, which the split folded into the card caption (355 > 300).
          quotePhotoCue = `COTIZACION EN DOS FOTOS: aplica §GALERIA en vez de FASE 3. Nada antes del párrafo 1: ni acuse, ni título, ni frase que elogie o justifique el plan elegido; el párrafo 1 empieza con su obligatorio. `
            + `Dos párrafos de unas 220 letras cada uno. Máximo ${REPLY_CHAR_LIMIT.quoteCaption} caracteres por párrafo.\n`
            // The day-plan fact rides in this last-read structure too: in the QUOTE LOCK line
            // alone, the paragraph plan displaced it (live basic-chosen-long-day-deposit, 2.9.0).
            + `1) ${overnight ? 'Contraste obligatorio con una tarde + ' : 'Obligatorio: día largo, con ida y regreso el mismo día + '}duración en palabras (${lockedPlan.duration}, horas de short) y actividades en UNA frase breve. Total y equivalente de QUOTE LOCK. Salto doble justo después del precio.\n`
            + `2) SOLO AQUÍ: tipo y horas acumuladas del transporte local si constan en includes, número de comidas, almuerzo y una comodidad explícita si hay noche. ${arrivalFact}. LLEGADA en una cláusula breve, sin repetir el punto de encuentro. Pregunta final.\n`
            + `Última línea: [[FOTOS:${theme}]].`;
        } else {
          openingCue = ` APERTURA DE COTIZACION obligatoria antes del total: aplica whatsapp-sales.skill.md §FASE 3 "Apertura de cotización" con ${openingFacts.join('; ')}.${ownArrival ? ' Nunca digas que incluye transporte desde su ciudad.' : ''}`;
        }
      }
      const planNameCue = lockedPlan && lockedSitePlans.length > 2
        ? ` Nombra el plan como ${shortPlanName(lockedPlan.name) ?? lockedPlan.name}; con ${lockedSitePlans.length} opciones no lo llames esencial ni completa.`
        : '';
      // Export 2026-11-11: "total + three dates + ¿cuál les sirve?" was the most common last
      // message before silence (~136 leads). One recommended date gives a single easy answer.
      const noDayClose = offerDates.length > 0
        ? ` Sin dia elegido: recomienda solo esta fecha publicada (${offerDates[0]}) y cierra con una pregunta suave para revisar cupo en ella. No listes varias fechas. Prohibido cerrar con "alguna fecha en mente", "que mes", "te suena" u ofrecer otro plan que no pidio.`
        : !hasConcreteDate && !diagnosisTurn
          ? ' Sin fecha publicada que recomendar: di que el equipo verifica la disponibilidad; no prometas ni apartes cupo.'
          : '';
      // English runs longer than the cue asks (live EN 2026-12-29: 399 chars, cap 390), the same
      // reason priceNoPlan gives it 30 less.
      const quoteLimit = lang === 'en' ? REPLY_CHAR_LIMIT.quote - 30 : REPLY_CHAR_LIMIT.quote;
      const sizeCue = diagnosisTurn || quotePhoto ? '' : ` Máximo ${quoteLimit} caracteres.`;
      // The quoted sentence is copied verbatim, so it must be in the customer's
      // language: a Spanish-only sentence made English leads get Spanish quotes.
      // The sentence is copied verbatim, so its number format follows the language too: an
      // English quote with "$740.000" was copied as written (live 2026-11-12).
      const quoteSentence = lang === 'en'
        ? `For ${quote.people} ${quote.people === 1 ? 'person' : 'people'}, the plan comes to ${formatMoney(amount, quote.currency, 'en')} ${quote.currency}`
        : `Para ${quote.people} ${quote.people === 1 ? 'persona' : 'personas'}, el plan queda en ${formatMoney(amount, quote.currency)} ${quote.currency}`;
      runtime.push(
        `QUOTE LOCK: escribe "${quoteSentence}". Copia esas personas y ese total; no recalcules ni redondees otra cifra.${transportBreakdown(activeExperience, lockedPlanId, quote, lang === 'en' ? 'en' : 'es')}${quote.requiresTransportConfirmation ? '' : perPersonQuoteCue(amount, quote.people, quote.currency, lang === 'en' ? 'en' : 'es')}${transportNote}${diagnosisTurn && !(retargetingWithHistory && priceAskedThisTurn) ? ' Turno de retorno: diagnostica el freno primero; usa este total solo si el cliente pide el precio.' : ' Este turno entrega ese total; no lo pospongas para despues de preguntar fecha o mes.'}${openingCue}${planNameCue}${dayTripCue}${noDayClose}${sizeCue}`,
      );
    }
  }
  if (collectedFields?.mascota === 'yes') {
    runtime.push('PET: usa petPolicy del CATALOGO para confirmar que la mascota es bienvenida.');
  }

  const customerContextLines = [
    customerContext?.name ? `Name: ${customerContext.name}` : null,
    customerContext?.people != null ? `People: ${customerContext.people}` : null,
    customerContext?.date ? `Date mentioned: ${customerContext.date}` : null,
    customerContext?.transport ? `Transport mentioned: ${customerContext.transport}` : null,
    customerContext?.childAges?.length ? `Child ages mentioned: ${customerContext.childAges.join(', ')}` : null,
    customerContext?.groupRelationship ? `Group relationship: ${customerContext.groupRelationship}` : null,
    customerContext?.lodgingNeeded ? 'Lodging mentioned: yes' : null,
    customerContext?.pet ? 'Pet mentioned: yes' : null,
  ].filter((line): line is string => line !== null);
  if (customerContextLines.length > 0) {
    runtime.push(
      `EXPLICIT CONTEXT FROM THE LATEST CUSTOMER MESSAGE:\n${customerContextLines.map(line => `  - ${line}`).join('\n')}`,
    );
  }

  // Style state, not copy: the model still decides which glyph fits, or none.
  if (usedEmojis && usedEmojis.length > 0) {
    runtime.push(
      `${USED_EMOJIS_RUNTIME_LABEL}: ${usedEmojis.join(' ')} — no repitas ninguno de estos. Si te sirve un emoji en este turno, elegí otro del allowlist que calce con el tema; si los que calzan ya salieron, escribe sin emoji.`,
    );
  }

  // GALERIA: list available themes so LLM can emit valid markers. Plan-only photos
  // (gallery[].planIds) are advertised only to that plan's customers.
  const sitesByTheme = new Map<string, Set<string>>();
  for (const image of galleryImages) {
    if (!image.type) continue;
    const sites = sitesByTheme.get(image.type) ?? new Set<string>();
    sites.add(image.siteId ?? '');
    sitesByTheme.set(image.type, sites);
  }
  const galleryThemes = !sitePending && !pausedPlan
    ? [...sitesByTheme.entries()]
      .filter(([, themeSites]) => selectedSiteId ? themeSites.has(selectedSiteId) : themeSites.size === 1)
      .map(([theme]) => theme)
    : [];
  const advertisedThemes = hasPlanBrochure ? [...galleryThemes, PLAN_BROCHURE_THEME] : galleryThemes;
  if (advertisedThemes.length > 0) {
    runtime.push(`TEMAS DE GALERIA DISPONIBLES: ${advertisedThemes.join(', ')}.`);
  }
  if (firstGallery && !quotePhoto) {
    const selectedPlan = getPlans(activeExperience).find(plan => plan.id === collectedFields?.plan);
    const planTheme = selectedPlan?.galleryTheme;
    if (planTheme && galleryThemes.includes(planTheme)) {
      runtime.push(
        `ESTADO DE TURNO: PLAN ELEGIDO. Primera elección de plan (§GALERIA): conserva el turno que corresponda${t3bCloseTurn ? ' (T3b: el precio ya se dio; no lo repitas)' : ''} y termina literalmente con [[FOTOS:${planTheme}]] en su propia línea, después de la pregunta. No anuncies el envío.`,
      );
    }
  }
  if (galleryShown) runtime.push('GALERIA_YA_MOSTRADA: true');
  if (galleryRequestThemes && galleryRequestThemes.length > 0) {
    runtime.push(
      `PEDIDO DE FOTOS ESTE TURNO: ${galleryRequestThemes.join(', ')}. `
      + `Pedido explicito (§GALERIA), tambien si repite uno anterior y en cualquier idioma: termina literalmente con [[FOTOS:${galleryRequestThemes.join(',')}]] en su propia linea, despues de la pregunta. No anuncies el envio.`,
    );
  }
  if (otherSitePhotoRequest) {
    runtime.push(`CLIENTE PIDIO FOTOS DE OTRO SITIO: "${otherSitePhotoRequest}". No emitas [[FOTOS:...]] en este turno. Pregunta si quiere revisar los planes y la info de ese sitio primero, y avanza en la conversacion.`);
  }
  if (photosNeedDestination) {
    runtime.push(`FOTOS SIN DESTINO: pidió fotos y aún no eligió destino. No emitas [[FOTOS:...]] ni prometas enviarlas ya: di en media frase que cada destino tiene las suyas y pregunta cuál quiere ver${sites.length > 0 ? ` (${joinList(sites.map(site => site.name ?? site.id), 'o')})` : ''}. Es la única pregunta de este turno.`);
  }
  if (photoSiteCorrection) {
    runtime.push('CLIENTE CUESTIONA EL SITIO DE LAS FOTOS. Su afirmacion no esta verificada: no confirmes la procedencia ni digas que comprobaste las imagenes. El reclamo por si solo no cambia el destino; respeta cualquier eleccion explicita de este turno. Aplica §GALERIA y los temas del pedido; sin destino elegido, pregunta cual quiere.');
  }
  if (galleryImagesRemaining !== undefined) {
    runtime.push(`CUPO_FOTOS_RESTANTE: ${galleryImagesRemaining}.`);
  }
  if (galleryRetryInstruction && galleryRequestThemes && galleryRequestThemes.length > 0) {
    const exactMarker = `[[FOTOS:${galleryRequestThemes.join(',')}]]`;
    runtime.push(`CORRECCION FOTOS: el pedido explicito de fotos quedo sin marcador. Reescribe este mismo turno sin agregar copy del sistema y termina literalmente con ${exactMarker} en su propia linea. Conserva exactamente esos ids; no escribas "tema" ni sustituyas el marcador.`);
  }
  // A child under the catalog minimum age still travels on a full spot: 2.7.0 quoted a
  // couple with a 4-year-old for 2 and wrote "la niña no paga" (2026-12-13).
  const agePolicy = getAgePolicy(activeExperience);
  const childAges = Array.isArray(collectedFields?.edadesNinos)
    ? collectedFields.edadesNinos.filter((age): age is number => typeof age === 'number')
    : [];
  const youngestChild = childAges.length > 0 ? Math.min(...childAges) : null;
  if (agePolicy && youngestChild != null && youngestChild < agePolicy.minimumAge && !proactiveMode) {
    runtime.push(`MENOR DE LA EDAD RECOMENDADA: viaja un niño de ${youngestChild} años. Política del CATALOGO: ${agePolicy.notes} Inclúyelo en el número de personas y en el total que cotizas; nunca digas que no paga ni lo dejes fuera del total. Obligatorio en este mensaje: una frase que diga que el equipo confirma si el niño puede ir antes de reservar.`);
  }
  const money = (amount: number): string => formatMoney(amount, activeExperience.pricing.currency, lang === 'en' ? 'en' : 'es');
  if (arrivalNight?.mode === 'offer' && !proactiveMode) {
    const price = arrivalNight.amount != null && arrivalNight.people != null
      ? `${money(arrivalNight.amount)} ${activeExperience.pricing.currency} ${lang === 'en' ? `for ${arrivalNight.people} ${arrivalNight.people === 1 ? 'person' : 'people'}` : `para ${arrivalNight.people} ${arrivalNight.people === 1 ? 'persona' : 'personas'}`}`
      : arrivalNight.couple != null ? `${money(arrivalNight.couple)} ${activeExperience.pricing.currency} ${lang === 'en' ? 'for 2 people' : 'para 2 personas'} (los otros tamaños están en ADDONS)` : 'según ADDONS';
    runtime.push(`NOCHE DE LLEGADA DISPONIBLE: ${arrivalNight.label}. Precio: ${price}. Obligatorio en este mensaje: ofrécela en una o dos frases como la forma de no madrugar y hacer el tour completo al día siguiente, con ese precio escrito (transparente, como una buena oferta), sin presión y sin sumarla al total del plan. Responde primero lo que preguntó en una frase corta y luego la oferta; la pregunta final puede ser si se la sumas. Es el plan elegido + la noche de llegada: nunca la llames "3D/2N", "plan de 3 días" ni "2 días". Si preguntan la hora, se coordina después de reservar y el punto de llegada es el mismo del plan.${arrivalNight.extraNightAsked ? ' El cliente pidió más noches: no le respondas solo que el plan dura menos; la respuesta es el plan + la noche de llegada, con su precio.' : ''}`);
  } else if (arrivalNight?.mode === 'not_available' && !proactiveMode) {
    runtime.push('NOCHE DE LLEGADA NO APLICA: la noche de llegada solo existe en los planes que la listan en ADDONS del CATALOGO, y el plan de este cliente no la tiene. Si la pidió, dilo en una frase sin precio y sin inventar otro plan o estadía.');
  }
  const acceptedArrival = (acceptedAddonIds ?? []).length > 0 && lockedPlanId && typeof knownPeople === 'number'
    ? calculatePriceQuote(activeExperience, {
      planId: lockedPlanId,
      people: knownPeople,
      transportNeed: typeof collectedFields?.transporte === 'string' ? collectedFields.transporte as TransportNeed : undefined,
      addonIds: acceptedAddonIds,
    })
    : null;
  if (acceptedArrival && !proactiveMode) {
    const lines = acceptedArrival.separateAddons
      .filter(addon => (acceptedAddonIds ?? []).includes(addon.id))
      .map(addon => {
        const label = activeExperience.pricing.items.find(item => item.kind === 'addon' && item.id === addon.id)?.label ?? addon.id;
        return addon.amount != null ? `${label} para ${knownPeople}: ${money(addon.amount)} ${acceptedArrival.currency}` : `${label}: el equipo confirma el valor`;
      });
    const withAddons = acceptedArrival.totalWithAddons != null ? ` Total con lo aceptado: ${money(acceptedArrival.totalWithAddons)} ${acceptedArrival.currency}.` : '';
    runtime.push(`ADICIONALES ACEPTADOS: ${lines.join(' | ')}.${withAddons} Si cotizas, muestra el total del plan, cada adicional en su propia línea y ese total; el anticipo se calcula solo sobre el plan. Copia estas cifras; no sumes otras.`);
  }
  if (quoteRetryInstruction) {
    runtime.push('CORRECCION PRECIO: tu borrador anterior escribió una cifra que no sale del calculador para ese plan y ese número de personas, o dejó a un viajero sin pagar (todo viajero ocupa un cupo). Reescribe este mismo turno completo usando solo las cifras de QUOTE LOCK y RUNTIME, con el número de personas que trae cada una. No uses la tarifa individual por persona para un grupo ni cifras de mensajes anteriores. Si no hay cifra en RUNTIME para lo que pidió, di que el equipo la confirma; no la calcules.');
  }
  if (advanceQuestionRetryInstruction) {
    runtime.push('CORRECCION PREGUNTA: reescribe este mismo turno completo. El texto visible debe terminar con exactamente una pregunta de avance adecuada a la fase actual. No agregues una pregunta generica si corresponde pedir fecha, plan, grupo o cierre. Si hay marcador [[FOTOS:...]], la pregunta va inmediatamente antes y el marcador conserva la ultima linea.');
  }

  // Pushed last so it overrides the sales-turn cues above: this turn is not a
  // reply to an inbound and must not continue the sales script.
  if (proactiveMode === 'consent_ask') {
    runtime.push(
      [
        'ESTADO DE TURNO: PERMISO-SEGUIMIENTO.',
        'Este estado ANULA cualquier pregunta pendiente, CTA, fase de venta o instrucción comercial anterior.',
        `El mensaje actual es la señal interna "${CONSENT_ASK_TURN_EVENT}": NO es texto del cliente, no la respondas y nunca la escribas en tu respuesta.`,
        // The two control tokens carry OPPOSITE instructions, so the difference is
        // stated explicitly. When both were `[[…]]`-shaped the model dropped the
        // mandatory output marker along with the input one.
        `Distinción de control: SYSTEM_EVENT es contexto de ENTRADA y nunca se escribe; ${CONSENT_ASK_MARKER} es SALIDA obligatoria y sí se escribe.`,
        // The post-stop variant is an ADDITION to §PERMISO-SEGUIMIENTO, never a
        // replacement: it only reframes tone. Presenting it as an alternative
        // section let the model drop the mandatory marker.
        reaskAfterOptOut
          ? 'Aplica whatsapp-sales.skill.md §PERMISO-SEGUIMIENTO y ADEMAS la variante §PERMISO-SEGUIMIENTO-POST-PARADA (mismo turno proactivo, tono mas breve, sin mencionar la pausa anterior).'
          : 'Aplica únicamente whatsapp-sales.skill.md §PERMISO-SEGUIMIENTO.',
        'Tu salida debe ser solo el breve mensaje de permiso, con exactamente una pregunta, y terminar literalmente con [[FOLLOWUP_CONSENT]]. Nunca ofrezcas dejar de recibir mensajes.',
        reaskAfterOptOut
          ? 'No nombres motivos de no seguir en este turno.'
          : 'Los motivos de no seguir van como afirmacion sin signos de interrogacion, elegidos segun donde quedo la conversacion: no nombres uno que ya resolvio (si ya dio fecha, no digas "la fecha").',
        'Prohibido preguntar por fecha, plan, precio, personas, reserva o pago en este turno.',
        'No retomes una fecha que ya pasó aunque aparezca en el historial.',
        'No afirmes que una validación, reserva, cupo o gestión del equipo está en curso: nada de eso está corriendo.',
      ].join(' '),
    );
    if (consentAskRetryInstruction) {
      runtime.push('CORRECCION PERMISO: el borrador anterior fue invalido porque no cumplio el formato interno. Reescribe el mensaje completo aplicando §PERMISO-SEGUIMIENTO. No continues la venta ni respondas preguntas pendientes. La ultima linea debe ser exactamente [[FOLLOWUP_CONSENT]].');
    }
  }
  if (proactiveMode === 'persuasion') {
    const themes = persuasionPhotoThemes ?? [];
    runtime.push(
      [
        'ESTADO DE TURNO: SEGUIMIENTO-PERSUASIVO.',
        'Este estado ANULA cualquier pregunta pendiente, CTA, QUOTE LOCK o fase de venta anterior.',
        `El mensaje actual es la señal interna "${PERSUASION_TURN_EVENT}": NO es texto del cliente, no la respondas y nunca la escribas.`,
        'Aplica únicamente whatsapp-sales.skill.md §SEGUIMIENTO-PERSUASIVO, con los hechos del plan guardado en LO QUE YA SABEMOS.',
        `FOTOS EN ORDEN: ${themes.map((theme, index) => `${index + 1}=${theme}`).join(', ')}.`,
        `Escribe exactamente ${themes.length} párrafo${themes.length === 1 ? '' : 's'}, uno por foto y en ese orden, de unas 200 letras cada uno.`,
      ].join(' '),
    );
    if (persuasionRetryInstruction) {
      runtime.push(`CORRECCION FORMATO: el borrador anterior se descartó. Reescríbelo completo: ${themes.length} párrafos separados por una línea en blanco, sin precios ni cifras de dinero, y una sola pregunta al final del último párrafo.`);
    }
  }
  if (consentAcceptedThisTurn) {
    const callbackOffer = getCallbackOffer(activeExperience);
    const callCue = callbackOffer
      ? ` LLAMADA: ofrece que el equipo le puede llamar a este número, en horario ${callbackOffer.teamHours}; fuera de ese horario di cuándo lo llamarían, nunca una llamada inmediata. No pidas su número.`
      : ' Sin LLAMADA: no ofrezcas llamadas.';
    runtime.push(`ESTADO DE TURNO: PERMISO-CONCEDIDO. Aplica whatsapp-sales.skill.md §PERMISO-CONCEDIDO. El cliente aceptó recibir mensajes futuros; NO es una confirmación de reserva, fecha ni pago.${callCue}`);
  }
  if (inChatConsentAsk && !proactiveMode) {
    runtime.push(`ESTADO DE TURNO: PERMISO-EN-CHAT. El cliente pospuso la decisión después de la cotización. Aplica whatsapp-sales.skill.md §PERMISO-EN-CHAT: la única pregunta de este turno es la de permiso para escribirle más adelante por este WhatsApp. ${photoPermissionCue(skills)} Reemplaza la pregunta de apoyo de T7 y cualquier "sin pregunta". No afirmes que una validación, reserva, cupo o gestión del equipo está en curso. Termina con ${CONSENT_ASK_MARKER} en su propia línea.`);
  }
  if (followupReopenedThisTurn) {
    runtime.push(
      'CONVERSACION REACTIVADA POR EL CLIENTE: antes pidió detener mensajes automáticos y ahora inició voluntariamente una nueva conversación. Responde su consulta normalmente. Si es útil, aclara brevemente que su solicitud anterior detuvo los seguimientos; este inbound permite conversar pero NO vuelve a autorizar templates ni mensajes futuros. Solo un nuevo "sí" a una pregunta posterior de permiso puede reactivarlos.',
    );
  }

  // LAST block of the whole prompt, unconditionally. The output contract is the
  // final thing the model reads and ends on the literal marker, so the token it
  // must emit is also the token most recently in context. Any push after this one
  // puts text between the contract and the marker and weakens it.
  if (proactiveMode === 'consent_ask') {
    runtime.push(
      [
        'FORMATO OBLIGATORIO DE ESTE TURNO. Tu respuesta completa tiene exactamente esta forma:',
        'linea 1..N: el mensaje visible (2 a 3 lineas) que termina en UNA sola pregunta de permiso.',
        photoPermissionCue(skills),
        'ultima linea: el marcador, solo y sin nada despues.',
        `Si omites esa ultima linea el mensaje se descarta y el cliente NO recibe seguimiento. La ultima linea de tu respuesta debe ser exactamente:\n${CONSENT_ASK_MARKER}`,
      ].join(' '),
    );
  }
  if (input.dateReviewPause && !proactiveMode) {
    runtime.push('PAUSA DE FECHA: el cliente revisará su agenda y retomará por su cuenta. Reconoce la pausa en una frase breve, sin resumen, precio ni fechas. No menciones cupos, disponibilidad ni reservas, ni siquiera como paso futuro. '
      + (inChatConsentAsk ? 'Solo añade la pregunta de PERMISO-EN-CHAT.' : 'Termina con punto, sin pregunta ni promesa de contacto.'));
  }
  if (inChatConsentAsk && !proactiveMode) {
    runtime.push(`FORMATO DE ESTE TURNO: el mensaje visible termina en UNA sola pregunta, la de permiso. La ultima linea de tu respuesta debe ser exactamente:\n${CONSENT_ASK_MARKER}`);
  }

  const parts = [
    personality.trim(),
    '',
    entryStrategy.trim(),
    '',
    coldInfoHandler.trim(),
    '',
    salesSkill.trim(),
    '',
    catalogProtocol.trim(),
    '',
    referentStrategies.trim(),
    '',
    dynamicContext.trim(),
  ];
  // Every block above is Spanish. A non-Spanish reply language is repeated as the last
  // line, where it is read last: at the top only, a switched English turn was still
  // answered in Spanish (live `language-switch-mid-chat`, 1/3).
  const replyCode = replyLanguage ?? lang;
  if (replyCode && replyCode !== 'es') {
    runtime.push(`IDIOMA DE ESTA RESPUESTA: ${languageName(replyCode)}. Escribe todo el mensaje en ${languageName(replyCode)}, aunque las instrucciones de arriba estén en español.${replyCode === 'en' ? ' Los ejemplos de voz en español no se copian: ni "Dale", ni "Listo", ni "Claro"; en inglés abre con "Sure", "Got it" o directo con la respuesta.' : ''}`);
  }
  if (videoRequested && !proactiveMode) {
    const photoInstruction = galleryRequestThemes?.length ? '' : ' No ofrezcas fotos ni emitas marcadores de galería.';
    runtime.push((videoLinks?.length
      ? `VIDEOS PEDIDOS: explica brevemente el límite de adjuntos y comparte ahora estos enlaces exactos. Pon cada URL debajo de su descripción: ${videoLinks.map(link => `"${link.description}" ${link.url}`).join(' | ')}. Responde también cualquier pregunta del mensaje.`
      : 'VIDEO PEDIDO SIN ENLACE: no hay video aprobado. Dilo brevemente, sin inventar enlaces ni prometer un envío. Responde también cualquier pregunta del mensaje.') + photoInstruction);
  }
  if (t3bCloseTurn && planSelectedThisTurn && !reservationRequestedThisTurn && !proactiveMode) {
    const point = planGuidance(activeExperience, [], selectedSiteId).meetingPoint;
    runtime.push(`CIERRE T3b: acaba de elegir plan y día después de ver el precio. No recotices. Indica fecha, punto de encuentro${point ? ` (${point})` : ''} y hora de inicio del plan según CATALOGO; luego el anticipo${planDepositPercent != null ? ` del ${planDepositPercent}%` : ''} condicionado a confirmar cupo. Cierra con una sola pregunta para iniciar la reserva.`);
  }
  // "ok gracias" after a quote was silence in 71 chats (export 2026-11-16). The
  // rule is turn-specific, so it lives here and not in whatsapp-sales §5b: as
  // always-on skill text it competed with the general "acuse sin nada pendiente"
  // rule, and tightening either side just moved the failure between languages
  // (live 2026-11-24: EN repeated the total, ES dropped the step). §5b keeps
  // owning the ordinary acknowledgment.
  // No `lockedPlanId` requirement on purpose: a price turn that quoted two plans
  // leaves no plan selected, which is exactly this scenario, and gating on it
  // made the cue dead code (live 2026-11-24, ES stayed at the §5b baseline 4/5).
  // All this turn needs is that we quoted and no date is agreed.
  if (priceGiven && !pausedPlan && !hasConcreteDate
    && isBareAcknowledgment(latestCustomerMessage ?? '')
    && !informationalCloseTurn && !priceObjectionThisTurn && !quoteRequestedThisTurn
    && !reservationRequestedThisTurn && !closeCtaAcceptedThisTurn && !consentAcceptedThisTurn
    && !returning && !proactiveMode) {
    // Live ES 2026-11-29 (1/15, CI hard fail): "¿Ya tienen un mes en mente?" — the dead-end
    // close QUOTE LOCK forbids. Name one published date of the quoted site, as DUDAS RESUELTAS does.
    const ackPlanId = lockedPlanId ?? activePlans.find(plan => plan.siteId === selectedSiteId)?.id;
    const [ackDate] = ackPlanId ? datesToOfferAfterQuote(skills, activeExperience, ackPlanId, knownDate, replyCode ?? lang ?? 'es') : [];
    const ackDateCue = ackDate
      ? (lang === 'en'
        ? ` The question offers to check availability for this published date: ${ackDate}. Never ask which month or whether they have a date in mind.`
        : ` La pregunta ofrece revisar el cupo de esta fecha publicada: ${ackDate}. Nunca preguntes qué mes ni si tienen fecha en mente.`)
      : '';
    runtime.push((lang === 'en'
      ? 'ACKNOWLEDGMENT AFTER A QUOTE: they only said thanks and your last question is still unanswered. One short sentence: a soft step toward the date plus a single question. Do NOT repeat the total or any figure — the price is already given and repeating it turns this into a second quote. Never close with bare courtesy.'
      : 'ACUSE TRAS COTIZACION: solo agradeció y tu última pregunta sigue sin respuesta. Una frase corta: un paso suave hacia la fecha y una sola pregunta. NO repitas el total ni ninguna cifra — el precio ya lo diste y repetirlo convierte esto en una segunda cotización. Nunca cierres con una cortesía a secas.') + ackDateCue);
  }
  if (input.postQuoteDoubtFollowup && priceGiven && lockedPlanId && !pausedPlan && !hasConcreteDate
    && !informationalCloseTurn && !priceObjectionThisTurn && !quoteRequestedThisTurn
    && !reservationRequestedThisTurn && !closeCtaAcceptedThisTurn && !returning && !proactiveMode) {
    const [date] = datesToOfferAfterQuote(skills, activeExperience, lockedPlanId, knownDate, replyCode ?? lang ?? 'es');
    if (date) runtime.push(`DUDAS RESUELTAS: responde primero la duda actual con CATALOGO. Luego haz una sola pregunta ofreciendo revisar el cupo para esta fecha publicada: ${date}. Nombra día y mes. Sin recotizar, confirmar cupo ni iniciar reserva.`);
  }
  if (englishBookingBeforeDay) {
    const { depositPercent, methodNames } = getPublicPaymentFactsForPlan(skills, activeExperience, lockedPlanId);
    runtime.push(`T8 BEFORE DATE SELECTION: answer how to book first. Explain that the team checks availability and only then does a ${depositPercent}% deposit apply (method names only: ${methodNames.join(', ')}). Explain the process without asking for payment, sharing credentials, or claiming a booking. Use DATOS to ask which published departure works for this plan and month; if none is listed, ask for the preferred date for the team to check.`);
  }
  if (compactQuote) runtime.push(compactQuote);
  if (quotePhotoCue) runtime.push(quotePhotoCue);
  if (priceGiven && pauseSummaryAlreadySent && !t3bCloseTurn && !priceObjectionThisTurn && !proactiveMode && !informationalCloseTurn) {
    runtime.push('PAUSA CON RESUMEN YA ENVIADO: el cliente ya recibió la cotización y el resumen reenviable. Es la pausa repetida de §T7, no la primera. Reconoce su decisión en una frase sin cifras. No vuelvas a resumir ni a mencionar importes, $ o COP. Solo añade la pregunta de permiso si PERMISO-EN-CHAT está activo.');
  }
  // Last so this inbound-only contract takes precedence over general close/CTA guidance.
  if (!proactiveMode && informationalCloseTurn) {
    if (input.requestedAvailabilityDate) {
      runtime.push(`CONSULTA DE CUPO: fecha solicitada ${input.requestedAvailabilityDate}. No es una fecha elegida ni una reserva. Ignora T3b. En una frase, nombra el día y el mes en el idioma del cliente (no solo el número del día) y aclara que el cupo está por confirmar. Este turno termina con punto. Sin pregunta, anticipo, CTA, ofrecer revisarlo ni afirmar que alguien ya lo está revisando.`);
    } else if (input.requestedAvailabilityDate === null) {
      runtime.push('CONSULTA DE CUPO SIN RESOLVER: no asumas fecha ni digas que ya se revisa. Pide el dato que falte para identificar la salida. No inicies reserva.');
    } else if (input.depositQuestion) {
      runtime.push(lockedPlanId && priceGiven && !pausedPlan && hasPublicPaymentFacts(skills)
        ? `CONSULTA DE ANTICIPO: responde solo con el ${planDepositPercent}% del total y aclara que aplica únicamente si el equipo confirma el cupo. No uses las palabras anticipo, abono, depósito, deposit ni down payment; el cliente ya sabe a qué se refiere el porcentaje. Este turno termina con punto. Sin monto en dinero, métodos, pregunta, ofrecer revisar el cupo ni solicitud de pago.`
        : 'CONSULTA DE ANTICIPO: explica que se paga solo tras confirmar el cupo y pide el dato pendiente. No inventes montos ni porcentajes.');
    } else {
      runtime.push(`ACUSE DE CIERRE: este turno termina con punto. Una sola frase que ${input.availabilityPending ? 'aclare que el cupo sigue pendiente de confirmación por el equipo' : 'aclare el paso pendiente sin afirmar que el equipo ya lo está revisando'}. Quedan anuladas las instrucciones anteriores de formular preguntas o avanzar la venta. Sin pregunta, CTA, anticipo ni reserva.`);
    }
  }
  if (!proactiveMode && input.personRequest === 'now') {
    // Live EN 2026-12-29: with "if they mentioned a bot" left to the model, "Are you a chatbot?
    // I want to talk to a person" got no answer to the question.
    const identityCue = mentionsAssistant(latestCustomerMessage ?? '')
      ? ' Obligatorio, primera frase: reconoce sin rodeos que este WhatsApp lo atiende un asistente (en inglés, "an assistant answers this WhatsApp").'
      : '';
    runtime.push(`PIDE UNA PERSONA: el equipo ya fue avisado en este turno. Este bloque anula las demás instrucciones del turno: máximo dos frases cortas, sin venta, precio, fotos ni pregunta. Dile que claro, que ya le avisaste al equipo y que una persona sigue la conversación por este mismo chat. No des hora ni prometas llamada.${identityCue} Nunca digas que ya es una persona quien escribe.`);
  } else if (!proactiveMode && asksIfBot(latestCustomerMessage ?? '')) {
    runtime.push('PREGUNTA SI ES BOT: primera frase, sin rodeos y sin drama: este WhatsApp lo atiende un asistente de Andean Scapes y, si prefiere una persona del equipo, solo lo diga (en inglés, "an assistant answers this WhatsApp"). Nunca digas que eres humano ni que escribe una persona. Después solo una pregunta corta que retome la conversación. Este bloque anula QUOTE LOCK y las demás instrucciones del turno: sin precio, sin descripción del plan ni fotos.');
  } else if (!proactiveMode && input.personRequest === 'waiting') {
    runtime.push('ESPERA A UNA PERSONA: pidió una persona y el equipo ya fue avisado. Si pregunta algo, respóndelo en una o dos frases con CATALOGO/DATOS. Sin venta y sin pregunta final. No repitas el aviso si ya lo diste.');
  }
  if (runtime.length > 0) {
    parts.push('', '---', 'RUNTIME:', ...runtime);
  }

  return { systemPrompt: parts.join('\n'), quotePhoto };
}
