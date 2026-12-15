import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { getActiveExperience } from '../services/product-registry.js';
import { getSkills } from '../services/skill-loader.js';
import { isCommercialQualifiedLead } from '../services/meta-conversions.js';
import { extractRequestedDayDates } from '../services/date-canonicalizer.js';
import { isCupoOfferAccepted, promisesTeamValidation } from '../services/reply-guard.js';
import { adOpenerSite, resolveSiteContext } from '../services/qualification-engine.js';
import type { LlmClientInput, LlmResult } from '../services/llm/llm-client.js';
import type { LeadAnalysis } from '../services/lead-analyzer.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

const { mockComplete } = vi.hoisted(() => ({
  mockComplete: vi.fn<(input: LlmClientInput) => Promise<LlmResult | null>>(),
}));
const { mockAnalyzeLead } = vi.hoisted(() => ({
  mockAnalyzeLead: vi.fn<() => Promise<LeadAnalysis | null>>(() => Promise.resolve(null)),
}));

vi.mock('../services/llm/deepseek-llm-client.js', () => ({
  DeepSeekLlmClient: vi.fn().mockImplementation(function () {
    return { complete: mockComplete };
  }),
}));
vi.mock('../services/budget-guard.js', () => ({ checkBudget: vi.fn(() => ({ aiAllowed: true })) }));
vi.mock('../services/time-window-policy.js', () => ({ checkTimeWindow: vi.fn(() => ({ isLimited: false })) }));
vi.mock('../services/lead-analyzer.js', () => ({ analyzeLead: mockAnalyzeLead }));

import { processMessage } from '../services/response-engine.js';

const PHONE = '573000000777';
const YEAR = new Date().getUTCFullYear() + 1;
const PUBLISHED = `${YEAR}-01-09`;

beforeAll(() => useAllSitesActive());

afterEach(() => {
  mockComplete.mockReset();
  mockAnalyzeLead.mockReset();
  mockAnalyzeLead.mockResolvedValue(null);
});

function llmResult(reply: string): LlmResult {
  return {
    turn: {
      reply,
      sales_phase: 'discovery',
      action: 'qualify',
      collected_fields: { name: null, plan: null, people: null, date: null, transport_need: null, pet: null },
      lead: { intent: 'curious', buying_signals: [], blockers: [], score_delta: 0, confidence: 0.5 },
      img: false,
    },
    tokens: { prompt: 1, completion: 1 },
  };
}

/** Every site publishes only `PUBLISHED`, so any other day is unpublished whatever the fixture says. */
function withOnlyPublished(date: string): () => void {
  const skills = getSkills();
  const experience = getActiveExperience(skills);
  const availableDates = [{ date, status: 'limited' as const, slotsApprox: 2 }];
  const original = experience.availability;
  experience.availability = { ...original, availableDates };
  const sites = skills.dynamicData?.experiences[experience.id]?.sites ?? {};
  const originalSites = Object.entries(sites).map(([id, site]) => [id, site.availability] as const);
  for (const site of Object.values(sites)) {
    if (site.availability) site.availability = { ...site.availability, availableDates };
  }
  return () => {
    experience.availability = original;
    for (const [id, availability] of originalSites) sites[id].availability = availability;
  };
}

function setup(): { repos: Repositories; turn: (message: string, reply: string) => ReturnType<typeof processMessage> } {
  const db = new Database(':memory:');
  migrate(db);
  const repos = createRepositories(db);
  const turn = async (message: string, reply: string) => {
    mockComplete.mockResolvedValue(llmResult(reply));
    const result = await processMessage({ repos, customerPhone: PHONE, message });
    if (result.shouldSendReply) {
      repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: result.reply, created_at: new Date().toISOString() });
    }
    return result;
  };
  return { repos, turn };
}

describe('unpublished date request opens the bridge (live 2026-12-13)', () => {
  it('pages the team on the date turn with no quote, and stores the plan answered after a one-site opener', async () => {
    const restore = withOnlyPublished(PUBLISHED);
    const { repos, turn } = setup();
    try {
      await turn('C01 ¡Hola! Vi el video del madrugón y quiero saber cómo es el fin de semana en la mina de Chivor.', 'Es un fin de semana con noche allá. ¿Sería para ti solo, en pareja o en grupo?');
      await turn('Pareja', 'En Chivor hay dos formas de vivir el fin de semana: CORE o PRIME. ¿Cuál les llama más?');
      await turn('Prime', 'Perfecto, PRIME. ¿Tienen alguna fecha en mente?');
      expect(repos.conversation.getCollectedPlan(PHONE)).toBe('prime_2d1n_chivor');
      expect(repos.conversation.getPriceGivenAt(PHONE)).toBeNull();

      const result = await turn(`26 y 27 de diciembre de ${YEAR}`, 'Esas fechas no están publicadas; el equipo las revisa. ¿Cuántos días se quedarían?');
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('reservation_handoff');
      expect(result.availabilityRequest).toEqual({
        planId: 'prime_2d1n_chivor', siteId: 'chivor', date: `${YEAR}-12-26, ${YEAR}-12-27`, published: false,
      });
      expect(repos.conversation.getMode(PHONE)).toBe('human_pending');
      expect(mockComplete.mock.lastCall?.[0].systemPrompt).toContain('FECHA NO PUBLICADA');
    } finally {
      restore();
    }
  });

  it.each([
    `El 26 de diciembre de ${YEAR} no puedo`,
    `Yes, December 26, ${YEAR} doesn't work`,
    `26 de diciembre de ${YEAR - 2}`,
  ])('does not escalate or report a conversion for "%s"', async message => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const result = await turn(message, '¿Qué otra fecha les sirve?');
    expect(result.availabilityRequest).toBeUndefined();
    expect(repos.conversation.getMode(PHONE)).toBe('bot');
    expect(isCommercialQualifiedLead(result.ownerAlertType, result.leadScore)).toBe(false);
  });

  it('a published day, a month alone or an unrelated mention does not count', async () => {
    const restore = withOnlyPublished(PUBLISHED);
    try {
      for (const message of [`el 9 de enero de ${YEAR}`, 'diciembre', 'Mi hermana cumple años el 3 de marzo y queremos celebrarlo con un paseo bonito en familia este año']) {
        const { repos, turn } = setup();
        repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
        const result = await turn(message, 'Perfecto. ¿Cuántos son en total?');
        expect(result.availabilityRequest).toBeUndefined();
        expect(repos.conversation.getMode(PHONE)).toBe('bot');
      }
    } finally {
      restore();
    }
  });
});

describe('a reply promising team validation opens the bridge', () => {
  it('puts a bot lead in human_pending and raises a handoff alert, reply untouched', async () => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const reply = 'Listo, quedo validando el cupo del 20 de febrero con el equipo.';
    const result = await turn('Listones gracias', reply);
    expect(result.reply).toBe(reply);
    expect(result.teamValidationPromised).toBe(true);
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');
    expect(repos.conversation.getMode(PHONE)).toBe('human_pending');
  });

  it('a process line or an offer is not a promise', async () => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const result = await turn('¿qué fechas tienen?', 'Tenemos salidas publicadas en enero. El equipo valida el cupo de la que elijan. ¿Les reviso el cupo de alguna?');
    expect(result.teamValidationPromised).toBeUndefined();
    expect(repos.conversation.getMode(PHONE)).toBe('bot');
  });

  it('leaves a lead a human already holds alone', async () => {
    const { repos, turn } = setup();
    repos.conversation.setMode(PHONE, 'bridge_active');
    const result = await turn('hola', 'Quedo validando el cupo del 20 de febrero con el equipo.');
    expect(result.teamValidationPromised).toBeUndefined();
    expect(repos.conversation.getMode(PHONE)).toBe('bridge_active');
  });
});

describe('promisesTeamValidation', () => {
  it.each([
    'Quedo validando el 26 y 27 de diciembre con el equipo.',
    'Lo voy a validar con el equipo.',
    'Voy a revisar la disponibilidad con el equipo.',
    'Quedo con la validación del 26 y 27 de diciembre en curso.',
    'Juan, quedó en curso la validación del 26 y 27 de diciembre para PRIME.',
    'El 12 de diciembre no aparece en las salidas publicadas, pero el equipo puede validar esa fecha.',
    'Quedo atenta a la confirmación del equipo y te escribo por acá apenas tenga el cupo del 26.',
    'Primero confirmo el cupo de esa fecha con el equipo.',
    'Para junio, el equipo debe validar las fechas y disponibilidad reales antes de confirmar cualquier cupo.',
    "I'll check availability with the team for the 26th.",
    'As soon as the team confirms, I will send you the next step.',
    'Apenas el equipo confirme el cupo, te comparto el detalle del anticipo.',
    'Diciembre no lo tengo publicado. El 26 lo confirma el equipo, no te lo puedo asegurar.',
    'El 26 y el 27 de diciembre los revisa el equipo.',
  ])('"%s" is a promise', reply => {
    expect(promisesTeamValidation(reply)).toBe(true);
  });

  it.each([
    'En enero tenemos salidas publicadas el 9, 16, 23 y 30. El equipo valida el cupo de la que elijan.',
    'La edad mínima es 5 años, y con niños menores el equipo valida antes.',
    'La hora exacta te la confirma el equipo al validar la fecha.',
    'Es una región tranquila, y el equipo valida las condiciones operativas antes de cada salida.',
    '¿Quieres que les revise esas fechas?',
    'Si quieres, lo voy a validar con el equipo.',
    'No voy a revisar la disponibilidad con el equipo.',
    'Ahora mismo no puedo darte una respuesta tan precisa como tu caso merece. Déjame revisarlo con calma y te escribo en cuanto lo tenga.',
    'Published dates are January 9 and 16; the team confirms the spot for the one you pick.',
    'It is 25% of the total once the team confirms availability.',
    'El anticipo se paga cuando el equipo confirme el cupo.',
    'El 9 queda listo para ti; la hora la confirma el equipo.',
  ])('"%s" is not', reply => {
    expect(promisesTeamValidation(reply)).toBe(false);
  });
});

describe('date-check offers', () => {
  it.each([
    ['Sería ese fin de semana', '¿Quieres que les revise esas fechas?'],
    ['sí', '¿Quieres que la revise?'],
    ['dale', '¿Quieres que el equipo valide disponibilidad para después del 27 de mayo?'],
  ])('%s to "%s" accepts the check', (message, question) => {
    expect(isCupoOfferAccepted(message, question)).toBe(true);
  });

  it.each([
    ['No gracias', '¿Quieres que la revise?'],
    ['Esas fechas no nos sirven', '¿Quieres que les revise esas fechas?'],
    ['esa fecha no puedo', '¿Quieres que les revise esas fechas?'],
    ['Sí, esa fecha no puedo', '¿Quieres que les revise esas fechas?'],
    ["Yes, that weekend won't work", 'Should I check availability for January 9th?'],
    ["that weekend doesn't work", 'Should I check availability for January 9th?'],
  ])('%s to "%s" does not', (message, question) => {
    expect(isCupoOfferAccepted(message, question)).toBe(false);
  });
});

describe('extractRequestedDayDates', () => {
  const now = new Date(Date.UTC(2026, 11, 14, 15));

  it.each([
    ['26 y 27 de diciembre', ['2026-12-26', '2026-12-27']],
    ['26 de diciembre de 2025', []],
    ['December 13, 2026', []],
    ['No, el siguiente es 12 de diciembre', ['2027-12-12']],
    ['el 9 de enero de 2027', ['2027-01-09']],
    ['January 9th and 16th', ['2027-01-09', '2027-01-16']],
    ['Los fines de semana son solo por diciembre  26 dic laboran?', ['2026-12-26']],
    ['el 9 ene. y el 16 ene', ['2027-01-09', '2027-01-16']],
    ['Jan 16', ['2027-01-16']],
    ['vamos 2 a mar del plata', []],
    ['diciembre', []],
    ['el 28', []],
    ['31 de febrero', []],
  ])('%s → %j', (text, expected) => {
    expect(extractRequestedDayDates(text, now)).toEqual(expected);
  });
});

describe('plan card on the quote turn (live 2026-12-14)', () => {
  it('a transport-only quote cannot send the stored card or a card with the same total', async () => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const result = await turn('¿Cuánto cuesta el transporte?', 'El transporte privado desde Bogotá cuesta $1.700.000 por vehículo. ¿Les sirve?');
    expect(result.priceJustGiven).toBe(true);
    expect(result.cardPlanIds).toEqual([]);
  });

  it('uses the reply site for a comparison even when both sites have equal totals', async () => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const exp = getActiveExperience(getSkills());
    const original = exp.pricing.items;
    exp.pricing.items = original.map(item => {
      if (item.kind !== 'plan' || !item.planId?.endsWith('_coscuez') || !item.couplePrice) return item;
      const counterpart = original.find(other => other.planId === item.planId?.replace('_coscuez', '_chivor') && other.couplePrice);
      return counterpart ? { ...item, couplePrice: counterpart.couplePrice } : item;
    });
    try {
      const result = await turn('¿Cuánto valen los dos planes?', 'En Coscuez, para dos, CORE $950.000 y PRIME $1.700.000. ¿Cuál prefieren?');
      expect(result.cardPlanIds).toEqual(['core_2d1n_coscuez', 'prime_2d1n_coscuez']);
      expect(repos.conversation.getCollectedPlan(PHONE)).toBe('core_2d1n_chivor');
    } finally {
      exp.pricing.items = original;
    }
  });

  it('"Completa" after the tier offer stores PRIME and the quote turn carries the PRIME card', async () => {
    const { repos, turn } = setup();
    await turn('C01 ¡Hola! Vi el video del madrugón y quiero saber cómo es el fin de semana en la mina de Chivor.', '¿Viajas por tu cuenta, en pareja o en grupo?');
    await turn('Pareja', 'En Chivor hay dos formas: la esencial, con una mina, o la más completa, con dos minas y cabalgata. ¿Cuál les llama más?');
    const result = await turn('Completa', 'PRIME es la más completa. Para 2 personas queda en *$1.700.000 COP*. ¿Les reviso cupo para el 9 de enero?');
    expect(repos.conversation.getCollectedPlan(PHONE)).toBe('prime_2d1n_chivor');
    expect(result.priceJustGiven).toBe(true);
    expect(result.cardPlanIds).toEqual(['prime_2d1n_chivor']);
  });

  it('stored CORE and an unasked PRIME upsell with its price ships no card', async () => {
    const { repos, turn } = setup();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    const result = await turn('me gusta la mina', 'Si quieren algo más completo, PRIME para 2 queda en *$1.700.000 COP*. ¿Les cuento?');
    expect(result.cardPlanIds ?? []).not.toContain('core_2d1n_chivor');
  });
});

describe('ad opener names the site', () => {
  const opener = 'C01 ¡Hola! Vi el video y quiero saber cómo es el fin de semana en la mina de Chivor.';

  it('resolves plan detection only, never the conversation site (group first, destination second)', () => {
    const exp = getActiveExperience(getSkills());
    expect(adOpenerSite(exp, ['Prime', opener])).toBe('chivor');
    expect(resolveSiteContext(exp, null, ['Prime', opener])).toBeUndefined();
    expect(adOpenerSite(exp, ['C01 ¡Hola! Vi el video de las minas.'])).toBeUndefined();
    expect(adOpenerSite(exp, ['C01 Hola, ¿qué diferencia hay entre Chivor y Coscuez'])).toBeUndefined();
    expect(adOpenerSite(exp, ['hola, me interesa la mina de Chivor'])).toBeUndefined();
  });

  it('a site named only by the bot does not store a plan', async () => {
    const { repos, turn } = setup();
    await turn('C01 ¡Hola! Vi el video de las minas.', '¿Sería para ti solo, en pareja o en grupo?');
    await turn('Pareja', 'En Coscuez no hay cabalgata; en Chivor sí. ¿Cuál les llama más, CORE o PRIME?');
    await turn('Prime', '¿Prefieren Chivor o Coscuez?');
    expect(repos.conversation.getCollectedPlan(PHONE)).toBeNull();
  });
});
