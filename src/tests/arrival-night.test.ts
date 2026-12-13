import { afterEach, describe, expect, it } from 'vitest';
import { calculatePriceQuote } from '../services/pricing-calculator.js';
import { getActiveExperience, getAddonAliases, getPlanAddon } from '../services/product-registry.js';
import { ADDON_ID_ARRIVAL_NIGHT } from '../services/dynamic-data-service.js';
import { findQuoteMismatches } from '../services/quote-guard.js';
import { addonDecision, isArrivalFriction, isExtraNightRequest } from '../services/reply-guard.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

// Owner rules 2026-12: "noche de llegada" for every Chivor plan, none in Coscuez.
// 1 person 110.000, 2 people 180.000, each extra person +110.000. Deposit on the plan only.
const CHIVOR = ['basic_1d_chivor', 'core_2d1n_chivor', 'prime_2d1n_chivor'];
const COSCUEZ = ['basic_1d_coscuez', 'core_2d1n_coscuez', 'prime_2d1n_coscuez'];

const experience = () => getActiveExperience(useAllSitesActive());

describe('arrival night: catalog and calculator', () => {
  afterEach(() => {
    useAllSitesActive();
  });

  it.each(CHIVOR)('%s offers it at the owner prices', planId => {
    const offer = getPlanAddon(experience(), planId, ADDON_ID_ARRIVAL_NIGHT);
    expect(offer).not.toBeNull();
    expect([1, 2, 3, 4].map(people => offer?.amountFor(people))).toEqual([110000, 180000, 290000, 400000]);
    expect(offer?.depositApplies).toBe(false);
  });

  it.each(COSCUEZ)('%s does not offer it', planId => {
    expect(getPlanAddon(experience(), planId, ADDON_ID_ARRIVAL_NIGHT)).toBeNull();
  });

  it('accepted on CORE for 2: separate line and total with the night; the plan total (deposit base) is unchanged', () => {
    const quote = calculatePriceQuote(experience(), { planId: 'core_2d1n_chivor', people: 2, transportNeed: 'own', addonIds: [ADDON_ID_ARRIVAL_NIGHT] });
    expect(quote?.total).toBe(950000);
    expect(quote?.separateAddons).toEqual([{ id: ADDON_ID_ARRIVAL_NIGHT, amount: 180000, requiresConfirmation: false }]);
    expect(quote?.totalWithAddons).toBe(1130000);
  });

  it('aliases are catalog data', () => {
    expect(getAddonAliases(experience(), ADDON_ID_ARRIVAL_NIGHT)).toContain('noche de llegada');
  });
});

describe('arrival night: quote guard', () => {
  const ctx = (addonIds: string[]) => {
    const exp = experience();
    return { exp, ctx: { planIds: exp.plans.map(plan => plan.id), preferredSiteId: 'chivor', peopleCounts: [2], depositPercentFor: () => 25, addonIds } };
  };

  it('the night price is always quotable; the total with the night only once accepted', () => {
    const before = ctx([]);
    expect(findQuoteMismatches('Para 2 personas, la noche de llegada queda en $180.000 COP.', before.exp, before.ctx)).toEqual([]);
    expect(findQuoteMismatches('Para 2 personas, CORE con la noche queda en $1.130.000 COP.', before.exp, before.ctx).map(m => m.amount)).toEqual([1130000]);
    const after = ctx([ADDON_ID_ARRIVAL_NIGHT]);
    expect(findQuoteMismatches('Para 2 personas, CORE con la noche queda en $1.130.000 COP.', after.exp, after.ctx)).toEqual([]);
  });

  it('with private transport accepted, plan + transport + night is a valid total', () => {
    const { exp, ctx: guard } = ctx([ADDON_ID_ARRIVAL_NIGHT]);
    const total = calculatePriceQuote(exp, { planId: 'core_2d1n_chivor', people: 2, transportNeed: 'from_bogota', addonIds: [ADDON_ID_ARRIVAL_NIGHT] })?.totalWithAddons;
    expect(total).toBeGreaterThan(1130000);
    expect(findQuoteMismatches(`Para 2 personas, CORE con transporte y la noche queda en $${total?.toLocaleString('es-CO')} COP.`, exp, guard)).toEqual([]);
  });
});

describe('arrival night: matchers', () => {
  const aliases = ['noche de llegada', 'llegar la tarde anterior', 'arrival night'];

  it.each([
    'Nosotras viajamos desde Bogotá en flota, solo hay un bus diario',
    'En bus',
    '¿Hay otra opción para llegar?',
    'a mi hija se le dificulta un poco el horario',
    'we are coming by bus',
  ])('arrival friction: %s', text => {
    expect(isArrivalFriction(text)).toBe(true);
  });

  it.each(['¿Qué incluye el plan?', 'somos 2', 'quiero el 9 de enero'])('no friction: %s', text => {
    expect(isArrivalFriction(text)).toBe(false);
  });

  it('a "3 días 2 noches" question asks for an extra night', () => {
    expect(isExtraNightRequest('Ese plan de 3 días 2 noches como sería?')).toBe(true);
    expect(isExtraNightRequest('What would the 3 days 2 nights plan be like?')).toBe(true);
    expect(isExtraNightRequest('¿Cuánto dura el plan?')).toBe(false);
  });

  it('accepts by naming it with intent, or a bare yes to our question that named it', () => {
    expect(addonDecision('Sí, agreguemos la noche de llegada', aliases, null)).toBe(true);
    expect(addonDecision('sí', aliases, '¿Te sumo la noche de llegada para que no madruguen?')).toBe(true);
    expect(addonDecision('no gracias, sin la noche', aliases, '¿Te sumo la noche de llegada?')).toBe(false);
  });

  it('a yes to another question in the same message never accepts it (it would add money)', () => {
    const offer = 'Para no madrugar está la noche de llegada en la Hacienda con cena por $180.000 para los dos. ';
    expect(addonDecision('sí', aliases, `${offer}¿Les reviso cupo para el 9 de enero?`)).toBeNull();
    expect(addonDecision('sí', aliases, `${offer}¿Te la sumo?`)).toBe(true);
    expect(addonDecision('yes', aliases, `${offer}Shall I add it?`)).toBe(true);
  });

  it('only asking is not accepting, and a yes to another question is not either', () => {
    expect(addonDecision('¿Cuánto vale la noche de llegada?', aliases, null)).toBeNull();
    expect(addonDecision('sí', aliases, '¿Quieres que iniciemos la reserva?')).toBeNull();
  });
});
