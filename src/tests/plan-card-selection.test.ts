import { beforeAll, describe, expect, it } from 'vitest';
import { getActiveExperience } from '../services/product-registry.js';
import { getSkills } from '../services/skill-loader.js';
import { detectPlan, detectQuotedPlans, resolvePlanReference } from '../services/qualification-engine.js';
import { selectCardPlans } from '../services/response-engine.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

const CORE = 'core_2d1n_chivor';
const PRIME = 'prime_2d1n_chivor';
const BASE = {
  currentPlanId: null as string | null,
  priceTurn: true,
  planSwitchedAfterQuote: false,
  priceObjection: false,
  objectionPlanId: null as string | null,
  comparedPlanIds: [] as string[],
  askedPlanId: null as string | null,
  replyQuotedPlans: [] as string[],
  customerAskedOrNamedSite: false,
};

beforeAll(() => useAllSitesActive());

// Live 2026-12: price turns with no card, and the stored plan's card under another plan's price.
describe('selectCardPlans: a card shows a plan the reply prices', () => {
  it('stored CORE, reply prices CORE → CORE card', () => {
    expect(selectCardPlans({ ...BASE, currentPlanId: CORE, replyQuotedPlans: [CORE] })).toEqual([CORE]);
  });

  it('stored CORE, customer asked the price and the reply prices only PRIME → PRIME card', () => {
    expect(selectCardPlans({ ...BASE, currentPlanId: CORE, replyQuotedPlans: [PRIME], customerAskedOrNamedSite: true })).toEqual([PRIME]);
  });

  it('stored CORE, bot upsells PRIME unasked → no card (never the CORE card under a PRIME price)', () => {
    expect(selectCardPlans({ ...BASE, currentPlanId: CORE, replyQuotedPlans: [PRIME] })).toEqual([]);
  });

  it('no stored plan, reply prices exactly one plan → that card', () => {
    expect(selectCardPlans({ ...BASE, replyQuotedPlans: [PRIME] })).toEqual([PRIME]);
  });

  it('reply with no plan total (deposit) keeps the stored plan card; with no plan at all, none', () => {
    expect(selectCardPlans({ ...BASE, currentPlanId: CORE })).toEqual([CORE]);
    expect(selectCardPlans({ ...BASE })).toEqual([]);
  });

  it('asked comparison ships every quoted card; objection only the authorised alternative', () => {
    expect(selectCardPlans({ ...BASE, currentPlanId: CORE, comparedPlanIds: [CORE, PRIME] })).toEqual([CORE, PRIME]);
    expect(selectCardPlans({ ...BASE, currentPlanId: PRIME, priceObjection: true, objectionPlanId: CORE, replyQuotedPlans: [CORE, PRIME] })).toEqual([CORE]);
    expect(selectCardPlans({ ...BASE, currentPlanId: PRIME, priceObjection: true, replyQuotedPlans: [PRIME] })).toEqual([]);
  });

  it('a plan switch without a price still shows the new plan; a plain turn shows none', () => {
    expect(selectCardPlans({ ...BASE, priceTurn: false, planSwitchedAfterQuote: true, currentPlanId: PRIME })).toEqual([PRIME]);
    expect(selectCardPlans({ ...BASE, priceTurn: false, currentPlanId: PRIME })).toEqual([]);
  });
});

describe('quoted plans of the other site', () => {
  it.each([
    'El transporte privado desde Bogotá cuesta $1.700.000 por vehículo.',
    'Private transportation costs $1,700,000.',
    'La noche adicional vale $1.700.000.',
  ])('does not match an extra to a plan: %s', reply => {
    expect(detectQuotedPlans(reply, getActiveExperience(getSkills()), 2, 'chivor')).toEqual([]);
  });

  it('keeps the plan total when the same reply quotes a vehicle', () => {
    const reply = 'CORE $950.000 y transporte $1.700.000 por vehículo.';
    expect(detectQuotedPlans(reply, getActiveExperience(getSkills()), 2, 'chivor')).toEqual([CORE]);
  });

  it('a Coscuez comparison is invisible to a Chivor-scoped lookup and found by the reply site', () => {
    const exp = getActiveExperience(getSkills());
    const reply = 'En Coscuez, para 2 personas: CORE queda en *$1.004.000* y PRIME en *$2.270.000*.';
    expect(detectQuotedPlans(reply, exp, 2, 'chivor')).toEqual([]);
    expect(detectQuotedPlans(reply, exp, 2, 'coscuez')).toEqual(['core_2d1n_coscuez', 'prime_2d1n_coscuez']);
  });
});

describe('choosing a plan the way leads answer', () => {
  it.each([
    ['Completa', PRIME],
    ['El recomendado que precio tiene', CORE],
    ['Cabalgata', PRIME],
  ])('"%s" → %s', (message, expected) => {
    expect(detectPlan(message, getActiveExperience(getSkills()), 'chivor')).toBe(expected);
  });

  it('an ordinal picks by the order our own message listed the plans', () => {
    const exp = getActiveExperience(getSkills());
    const offer = 'En Chivor hay dos formas de vivirlo: la esencial, con una mina y caminata al mirador, o la más completa, con dos minas y cabalgata. ¿Cuál les llama más?';
    expect(resolvePlanReference('La segunda', null, offer, exp, 'chivor')).toBe(PRIME);
    expect(resolvePlanReference('la primera', null, offer, exp, 'chivor')).toBe(CORE);
    expect(resolvePlanReference('no, la segunda no', null, offer, exp, 'chivor')).toBeNull();
    expect(resolvePlanReference('La segunda', null, '¿Les sirve el 9 o el 16 de enero?', exp, 'chivor')).toBeNull();
    expect(resolvePlanReference('La segunda', CORE, 'CORE y PRIME tienen salidas el 9 y el 16. ¿Cuál fecha les sirve?', exp, 'chivor')).toBeNull();
    expect(resolvePlanReference('La segunda', CORE, 'CORE y PRIME tienen salidas el 9 y el 16. ¿Cuál prefieren?', exp, 'chivor')).toBeNull();
    expect(resolvePlanReference('La segunda', CORE, 'CORE y PRIME. ¿Qué transporte prefieren?', exp, 'chivor')).toBeNull();
  });
});
