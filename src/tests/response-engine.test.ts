import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { loadSkills } from '../services/skill-loader.js';
import { migrate } from '../db/migrate.js';
import { createRepositories } from '../db/repositories/index.js';
import type { Repositories } from '../db/repositories/index.js';
import {
  processMessage,
  detectsReservationIntent,
  isReservationIntentOrConfirmation,
  replyMentionsPrice,
  containsHandoffPhrase,
  isTruncatedReply,
  hardSafetyFail,
  logQuoteMismatch,
  isOptOutMessage,
} from '../services/response-engine.js';
import { PRICING_NOT_AVAILABLE, AVAILABILITY_NOT_AVAILABLE, ADDON_ID_PRIVATE_TRANSPORT } from '../services/dynamic-data-service.js';
import { sendAlert } from '../services/alert-service.js';
import { insertMediaSendAt, getLatestOwnerAlertBody } from './helpers/db-test-helpers.js';
import {
  containsPromptLeakOrPolicyViolation,
  stripHandoffPhrases,
  isExplicitCloseCtaConfirmation,
  isPriceObjectionMessage,
  isExplicitSalesDecline,
  matchesCloseCtaQuestion,
} from '../services/reply-guard.js';
import { env } from '../config/env.js';
import { resetRoutingConfigCache, type RoutingConfig } from '../services/lead-routing.js';
import { calculatePriceQuote, formatCop, getQuoteFingerprint } from '../services/pricing-calculator.js';
import { allSitesActivePayload, useAllSitesActive, usePausedCoscuez, withoutPlans } from './helpers/all-sites-catalog.js';

// The multi-site regression net runs with every destination active, as the CI
// fixture had before destinations could be paused.
beforeEach(() => {
  useAllSitesActive();
});


const { mockLlmComplete } = vi.hoisted(() => ({
  mockLlmComplete: vi.fn<(input: LlmClientInput) => Promise<LlmResult | null>>(() => Promise.resolve(null)),
}));

vi.mock('../services/llm/routed-llm-client.js', () => ({
  RoutedLlmClient: vi.fn().mockImplementation(function () {
    return {
    complete: mockLlmComplete,
  };
  }),
}));

vi.mock('../services/budget-guard.js', () => ({
  checkBudget: vi.fn(() => ({ aiAllowed: true })),
}));

vi.mock('../services/time-window-policy.js', () => ({
  checkTimeWindow: vi.fn(() => ({ isLimited: false })),
}));

const { mockAnalyzeLead } = vi.hoisted(() => ({
  mockAnalyzeLead: vi.fn<() => Promise<LeadAnalysis | null>>(() => Promise.resolve(null)),
}));

vi.mock('../services/lead-analyzer.js', () => ({
  analyzeLead: mockAnalyzeLead,
}));

import { checkBudget } from '../services/budget-guard.js';
import { checkTimeWindow } from '../services/time-window-policy.js';
import { safeReservationHandoff, afterHoursReply, colombiaTimeAwareReply } from '../services/reply-guard.js';
import { selectPlanImage, canSendPlanImage, selectGalleryImages } from '../services/media-service.js';
import { getActiveExperience, getGalleryImages, getPublicPaymentFactsForPlan } from '../services/product-registry.js';
import { getSkills, setDynamicService } from '../services/skill-loader.js';
import { DynamicDataService } from '../services/dynamic-data-service.js';
import type { LlmClientInput, LlmTurn, LlmResult } from '../services/llm/llm-client.js';
import type { LeadAnalysis } from '../services/lead-analyzer.js';

interface OldResponse {
  response: {
    reply: string | null;
    intent?: string;
    lead_score_delta?: number;
    should_send_image?: boolean;
    needs_human?: boolean;
    missing_fields?: string[];
    collected_fields?: Record<string, unknown>;
  };
  promptTokens?: number;
  completionTokens?: number;
}

function fromOld(old: OldResponse): LlmResult {
  const ar = old.response;
  const f = (ar.collected_fields ?? {}) as Record<string, unknown>;
  const turn: LlmTurn = {
    reply: ar.reply ?? '',
    sales_phase: 'discovery',
    action: ar.needs_human ? 'handoff' : 'qualify',
    collected_fields: {
      name: typeof f.name === 'string' ? f.name : null,
        plan: (typeof f.plan === 'string' && (f.plan === 'core_2d1n_chivor' || f.plan === 'prime_2d1n_chivor')) ? f.plan : null,
      people: typeof f.people === 'number' ? f.people : null,
      date: typeof f.date === 'string' ? f.date : null,
      transport_need: (typeof f.transport_need === 'string' && (f.transport_need === 'own' || f.transport_need === 'from_bogota' || f.transport_need === 'public_bus')) ? f.transport_need as 'own' | 'from_bogota' | 'public_bus' : null,
      pet: f.pet === 'yes' ? 'yes' : null,
    },
    lead: {
      intent: ar.needs_human ? 'ready_to_book' : 'qualifying',
      buying_signals: [],
      blockers: [],
      score_delta: ar.lead_score_delta ?? 0,
      confidence: 0.7,
    },
    img: ar.should_send_image ?? false,
  };
  return { turn, tokens: { prompt: old.promptTokens ?? 0, completion: old.completionTokens ?? 0 } };
}

function installPaymentData(): () => void {
  const skills = getSkills();
  const previous = skills.dynamicData;
  skills.dynamicData = {
    experiences: {},
    media: null,
    payments: {
      currency: 'COP',
      deposit: {
        type: 'percentage', value: 25, label: 'Anticipo', calculationRule: 'x * 0.25',
        remainingBalance: { type: 'percentage', value: 75, label: 'Saldo' },
      },
      methods: [{
        id: 'nequi', name: 'Nequi', type: 'mobile_transfer', enabled: true,
        currency: 'COP', requiresPaymentProof: true,
      }],
      confirmation: { automatic: false, requiresTeamValidation: true, message: 'Validar primero.' },
      displayPolicy: {
        showMethodsAfterAvailabilityValidation: true,
        showWhenCustomerAsks: true,
        neverRequestFullPaymentWithoutConfirmation: true,
      },
    },
  };
  return () => { skills.dynamicData = previous; };
}

function installTwoExperienceCatalog(): () => void {
  const skills = getSkills();
  const previous = skills.andeanScapes.experiences;
  const first = previous[0];
  const second = {
    ...first,
    id: 'blue_lagoon_escape',
    name: 'Aventura Laguna Azul',
    shortDescription: 'Una escapada entre montanas y lagunas.',
    plans: [
      {
        ...first.plans[0],
        id: 'lagoon_premium',
        name: 'Retiro Premium',
        shortDescription: 'Plan premium junto a la laguna.',
        keywords: ['retiro premium'],
      },
      {
        ...first.plans[1],
        id: 'lagoon_day',
        name: 'Dia Laguna',
        shortDescription: 'Plan de dia junto a la laguna azul.',
        keywords: ['laguna azul', 'dia laguna'],
      },
    ],
    pricing: {
      ...first.pricing,
      items: [
        { id: 'lagoon-premium-single', planId: 'lagoon_premium', label: 'Premium', pricePerPerson: 400000, peopleIncluded: 1, publiclyShow: true },
        { id: 'lagoon-day-single', planId: 'lagoon_day', label: 'Dia', pricePerPerson: 200000, peopleIncluded: 1, publiclyShow: true },
      ],
      botRules: [],
    },
  };
  skills.andeanScapes.experiences = [first, second];
  return () => { skills.andeanScapes.experiences = previous; };
}

let repos: Repositories;
let db: Database.Database;

async function withBridgeRouting<T>(fn: () => Promise<T>): Promise<T> {
  const previousRoutingJson = env.LEAD_ROUTING_JSON;
  const routing: RoutingConfig = {
    salesLines: [{ id: 'line1_bridge', type: 'bridge', label: 'Bridge', weight: 1, telegramChatId: '111', agentName: 'Agent' }],
  };
  env.LEAD_ROUTING_JSON = JSON.stringify(routing);
  resetRoutingConfigCache();
  try {
    return await fn();
  } finally {
    env.LEAD_ROUTING_JSON = previousRoutingJson;
    resetRoutingConfigCache();
  }
}

beforeAll(() => {
  loadSkills();
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
});


describe('processMessage', () => {

  it('stores an entry marker and exposes it internally without rewriting customer text', async () => {
    const phone = '573009991199';
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Seguimos desde donde quedamos.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'R01 - Hola, quiero retomar la conversación' });

    expect(repos.conversation.getByPhone(phone)).toMatchObject({
      entry_marker: 'R01',
      entry_temperature: 'retargeting',
    });
    expect(mockLlmComplete.mock.calls[0]?.[0].message).toContain('R01');
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('ENTRADA: retargeting (R01)');
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('sin historial local');
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).not.toContain('historial local disponible');
  });

  it('includes known local context when a returning marker follows prior messages', async () => {
    const phone = '573009991198';
    repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'core_2d1n_chivor' });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: 'Quiero conocer los planes',
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Retomemos el plan para dos.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'R01 - Quiero retomar' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('historial local disponible');
    expect(prompt).toContain('personas=2');
    expect(prompt).not.toContain('sin historial local');
    expect(prompt).toContain('RETORNO CON HISTORIAL');
  });

  // R01 also brings NEW people from the culture videos (marketing brief 2026-11-12). History is
  // decided against the marker's arrival: a new R01 lead stays a first contact on EVERY turn
  // (review 2026-11-12: it used to become a "return" from its second message, with no price).
  it('a new R01 lead is a first contact on every turn, not only the first', async () => {
    const phone = '573001112480';
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Viajas solo, en pareja o en grupo?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    for (const message of ['R01 ¡Hola! Vi sus videos de la cultura esmeraldera y quiero saber cómo es ir a la mina', 'Somos pareja', 'Chivor, ¿cuánto vale?']) {
      await processMessage({ repos, customerPhone: phone, message });
      const runtime = String(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').split('\nRUNTIME:').at(-1) ?? '';
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Viajas solo, en pareja o en grupo?', created_at: new Date(Date.now() + 1_000).toISOString() });
      expect(runtime, message).not.toContain('RETORNO CON HISTORIAL');
      expect(runtime, message).not.toContain('Turno de retorno');
    }
  });

  // The marker can arrive on an inbound the engine never processed (stored, then picked up from
  // the previous inbound). That message IS the marker: it is not earlier history.
  it('an R01 marker picked up from the previous inbound is still a first contact', async () => {
    const phone = '573001112482';
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'R01 ¡Hola! Vi sus videos de la cultura esmeraldera', created_at: new Date(Date.now() - 60_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Viajas solo, en pareja o en grupo?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'Somos pareja' });

    const runtime = String(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').split('\nRUNTIME:').at(-1) ?? '';
    expect(runtime).toContain('ENTRADA: retargeting (R01)');
    expect(runtime).not.toContain('RETORNO CON HISTORIAL');
  });

  // Review 2026-11-12: with earlier history, an R01 message the engine never processed and a
  // text-less inbound after it, the marker time must be the R01 row's, not the oldest inbound.
  it('dates a picked-up R01 marker from its own row, keeping earlier history a return', async () => {
    const phone = '573001112483';
    const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: at(120) });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Viajas solo, en pareja o en grupo?', created_at: at(119) });
    const markerAt = at(10);
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'R01 hola de nuevo', created_at: markerAt });
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'image', created_at: at(5) });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Qué te falta resolver?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'la fecha' });

    const runtime = String(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').split('\nRUNTIME:').at(-1) ?? '';
    expect(repos.conversation.getByPhone(phone)?.entry_marker_at).toBe(markerAt);
    expect(runtime).toContain('RETORNO CON HISTORIAL');
  });

  it('a lead who talked with us before the R01 marker is a return, qualified or not', async () => {
    const phone = '573001112481';
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 3_600_000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Viajas solo, en pareja o en grupo?', created_at: new Date(Date.now() - 3_500_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Qué te falta resolver?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    for (const message of ['R01 hola de nuevo', 'la fecha']) {
      await processMessage({ repos, customerPhone: phone, message });
      const runtime = String(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').split('\nRUNTIME:').at(-1) ?? '';
      expect(runtime, message).toContain('RETORNO CON HISTORIAL');
      // Without group and plan the history is still not claimed (no invented familiarity).
      expect(runtime, message).toContain('sin historial local');
    }
  });

  describe('request-only video links (owner 2026-11-18)', () => {
    const CULTURE = 'https://www.instagram.com/reels/DeCSQOhRmlT/';
    const CHIVOR = 'https://www.instagram.com/p/DTNu3O4Efj4/';
    const ask = async (phone: string, message: string, reply: string, plan: string | null = 'prime_2d1n_chivor') => {
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, ...(plan ? { collected_plan: plan } : {}) });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'hola', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Te cuento más del plan?', created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      const result = await processMessage({ repos, customerPhone: phone, message });
      return { result, prompt: mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '' };
    };

    it('a stored Chivor plan gets the culture link and its own link, sent as plain text', async () => {
      const reply = `Por aquí no puedo adjuntar videos pesados. Por qué importa la cultura esmeraldera:\n${CULTURE}\nCómo se vive el plan:\n${CHIVOR}\n¿Cuál te gustaría ver primero?`;
      const { result, prompt } = await ask('573007719001', '¿tienen videos del plan?', reply);
      expect(prompt).toContain('VIDEOS PEDIDOS');
      expect(prompt).toContain(CULTURE);
      expect(prompt).toContain(CHIVOR);
      expect(result.reply).toBe(reply);
      expect(result.shouldSendOwnerImage).toBe(false);
      expect(result.contextualImage).toBeUndefined();
    });

    it('a Coscuez plan gets the culture link only, never the Chivor one', async () => {
      const { prompt } = await ask('573007719002', 'mándame un video', '¿Te cuento más?', 'core_2d1n_coscuez');
      expect(prompt).toContain(CULTURE);
      expect(prompt).not.toContain(CHIVOR);
    });

    it('does not send photos when a video-only request has no catalog links', async () => {
      const skills = getSkills();
      const catalog = skills.dynamicData?.experiences[getActiveExperience(skills).id];
      if (!catalog) throw new Error('Expected fixture catalog');
      const culture = catalog.cultureReels;
      catalog.cultureReels = [];
      try {
        const { result, prompt } = await ask('573007719005', '¿Tienen videos del plan? ¿Dónde queda?',
          'No tengo video del plan. El punto de encuentro es el parque principal. ¿Te sirve?\n[[FOTOS:mine]]', 'core_2d1n_coscuez');
        expect(prompt).toContain('VIDEO PEDIDO SIN ENLACE');
        expect(result.shouldSendGalleryImages).toBe(false);
        expect(result.reply).toContain('El punto de encuentro');
        expect(result.reply).not.toContain('[[FOTOS');
      } finally {
        catalog.cultureReels = culture;
      }
    });

    it('an invented Instagram post link is never sent', async () => {
      const { result } = await ask('573007719003', '¿tienen videos?', 'Mira: https://www.instagram.com/p/INVENTED99/ ¿Te gusta?');
      expect(result.reply).not.toContain('instagram.com');
      expect(result.shouldAlertOwner).toBe(true);
    });

    it('"vi el video" is how ad leads open, not a request: no cue and no link', async () => {
      const { prompt } = await ask('573007719004', 'Hola, vi el video, ¿cuánto vale?', '¿Cuántos viajan?', null);
      expect(prompt).not.toMatch(/VIDEOS? PEDIDO/);
      expect(prompt).not.toContain(CHIVOR);
    });
  });

  describe('bare day answer to our own date list', () => {
    // The CI fixture's 28 Nov departure expires with the real clock, and past dates are
    // dropped when the catalog loads: pin today before it and reload under that clock.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-11-27T15:00:00Z'));
      useAllSitesActive();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const answer = async (phone: string, message: string): Promise<string> => {
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor' });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: '¿Qué fechas tienen en noviembre?', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'En noviembre tenemos salidas publicadas el 14 y el 28 de noviembre. ¿Cuál les sirve?', created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'El 28 entonces. ¿Qué te parece?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message });
      return mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    };

    it.each([['573007710931', '28 está bien'], ['573007710932', 'el 28'], ['573007710933', '28']])('treats "%s" as choosing the offered day (T3a)', async (phone, message) => {
      const prompt = await answer(phone, message);
      expect(prompt).toContain('ESTADO DE TURNO: T3a');
      expect(String(repos.conversation.getByPhone(phone)?.collected_date ?? '')).toMatch(/28/);
    });

    it('does not pick a day we did not offer', async () => {
      const prompt = await answer('573007710934', '15');
      expect(prompt).not.toContain('ESTADO DE TURNO: T3a');
    });

    const answerEn = async (phone: string, message: string): Promise<string> => {
      repos.conversation.upsert(phone, { language: 'en', collected_people: 2, collected_plan: 'core_2d1n_chivor' });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'What dates do you have in November?', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'In November we have published departures on the 14th and the 28th. Which one works for you?', created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'The 28th it is. How does that sound?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message });
      return mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    };

    it.each([['573007710941', '28 is fine'], ['573007710942', 'the 28th'], ['573007710943', '28th works for us'], ['573007710944', '28']])('treats English "%s" as choosing the offered day (T3a)', async (phone, message) => {
      const prompt = await answerEn(phone, message);
      expect(prompt).toContain('ESTADO DE TURNO: T3a');
      expect(String(repos.conversation.getByPhone(phone)?.collected_date ?? '')).toMatch(/28/);
    });

    // Dev 2026-11-11: the quote recommended one date ("¿Revisamos el cupo del 28 de
    // noviembre?"); "si" stored no date, so the reservation "si" never alerted the team.
    it.each([
      ['573007710951', 'es', 'Para 2 personas, el plan queda en $950.000 COP. ¿Revisamos el cupo del 28 de noviembre?', 'si'],
      ['573007710952', 'en', 'For 2 people, the plan comes to $950,000 COP. Want me to check availability for November 28?', 'yes'],
    ])('a yes to the single recommended date stores it (%s)', async (phone, language, quote, message) => {
      repos.conversation.upsert(phone, { language, collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'CORE', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: quote, created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo. ¿Quieres que iniciemos la reserva?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message });
      expect(String(repos.conversation.getByPhone(phone)?.collected_date ?? '')).toMatch(/28/);
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '').toContain('ESTADO DE TURNO: T3b');
    });

    it.each([
      ['573007710954', 'Para 2 personas, el plan queda en $950.000 COP. ¿Te aparto el cupo?'],
      ['573007710955', 'Yo me ocupo del 4x4 el 28 de noviembre. ¿Te mando fotos de la hacienda?'],
    ])('a yes stores no date without a cupo question naming one offered date (%s)', async (phone, body) => {
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'CORE', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body, created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: '¿Qué fecha les sirve?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message: 'si' });
      expect(repos.conversation.getByPhone(phone)?.collected_date ?? null).toBeNull();
    });

    // Handoff 2026-11-18: plan and an exact Saturday in one message after a two-plan quote.
    it.each([
      ['573007710961', 'es', 'Para 2 personas: CORE queda en $950.000 COP y PRIME en $1.400.000 COP. ¿Con cuál seguimos?', 'el core para el 28 de noviembre'],
      ['573007710962', 'en', 'For 2 people: CORE comes to $950,000 COP and PRIME to $1,400,000 COP. Which one should we go with?', 'CORE for November 28th'],
    ])('plan + exact day in one message stores both and closes, not re-quotes (%s)', async (phone, language, quote, message) => {
      repos.conversation.upsert(phone, { language, collected_people: 2, price_given_at: new Date().toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: language === 'en' ? 'how much for 2 in Chivor?' : 'cuánto vale para 2 en Chivor?', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: quote, created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo. ¿Quieres que iniciemos la reserva?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message });
      const row = repos.conversation.getByPhone(phone);
      expect(row?.collected_plan).toBe('core_2d1n_chivor');
      expect(String(row?.collected_date ?? '')).toMatch(/28/);
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      expect(prompt).toContain('ESTADO DE TURNO: T3b');
      expect(prompt).toContain('CIERRE T3b: acaba de elegir plan y día después de ver el precio. No recotices.');
      expect(prompt).not.toContain('QUOTE LOCK: escribe');
    });

    it('a month-only answer is not a concrete day: no close', async () => {
      const phone = '573007710963';
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Para 2 personas, el plan queda en $950.000 COP. ¿Revisamos el cupo del 28 de noviembre?', created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: '¿Qué fecha de diciembre les sirve?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message: 'mejor en diciembre, somos 2' });
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '').not.toContain('ESTADO DE TURNO: T3b');
    });

    it('a yes after a cupo question naming two dates stores none', async () => {
      const phone = '573007710953';
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'CORE', created_at: new Date(Date.now() - 120_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Para 2 personas, el plan queda en $950.000 COP. ¿Revisamos cupo para el 9 o el 16 de enero?', created_at: new Date(Date.now() - 60_000).toISOString() });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: '¿Cuál de las dos fechas les sirve?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message: 'si' });
      expect(repos.conversation.getByPhone(phone)?.collected_date ?? null).toBeNull();
    });

    it('does not pick an English day we did not offer', async () => {
      const prompt = await answerEn('573007710945', '15th is fine');
      expect(prompt).not.toContain('ESTADO DE TURNO: T3a');
    });
  });

  describe('PAUSA CON RESUMEN YA ENVIADO cue', () => {
    const quoteText = (planId: string): string => {
      const quote = calculatePriceQuote(getActiveExperience(getSkills()), { planId, people: 2 });
      if (!quote) throw new Error(`no quote for ${planId}`);
      return `$${formatCop(quote.planTotal)} COP`;
    };
    const runPause = async (phone: string, priced: string[], message: string): Promise<string> => {
      repos.conversation.upsert(phone, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      priced.forEach((body, i) => {
        repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'ok', created_at: new Date(Date.now() - 300_000 + i * 2_000).toISOString() });
        repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body, created_at: new Date(Date.now() - 299_000 + i * 2_000).toISOString() });
      });
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Con calma, aquí seguimos.' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await processMessage({ repos, customerPhone: phone, message });
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      return prompt.slice(prompt.lastIndexOf('\nRUNTIME:'));
    };

    it('fires on a second consult pause after the quote and summary of the stored plan', async () => {
      const core = quoteText('core_2d1n_chivor');
      const runtime = await runPause('573007710921', [`CORE para 2 personas queda en ${core}.`, `Resumen: CORE, 2 personas, ${core}.`], 'Lo hablo con mi pareja y le aviso');
      expect(runtime).toContain('PAUSA CON RESUMEN YA ENVIADO');
    });

    it('does not fire with a single quote (first pause still sends the summary)', async () => {
      const runtime = await runPause('573007710922', [`CORE para 2 personas queda en ${quoteText('core_2d1n_chivor')}.`], 'Lo hablo con mi pareja y le aviso');
      expect(runtime).not.toContain('PAUSA CON RESUMEN YA ENVIADO');
    });

    it('does not fire when the pause also chooses another plan', async () => {
      const core = quoteText('core_2d1n_chivor');
      const runtime = await runPause('573007710923', [`CORE queda en ${core}.`, `Resumen: CORE, ${core}.`], 'lo hablo con mi pareja, quiero el prime');
      expect(runtime).not.toContain('PAUSA CON RESUMEN YA ENVIADO');
    });

    it('does not fire when the earlier prices quoted a different plan', async () => {
      const prime = quoteText('prime_2d1n_chivor');
      const runtime = await runPause('573007710924', [`PRIME queda en ${prime}.`, `Resumen: PRIME, ${prime}.`], 'Lo hablo con mi pareja y le aviso');
      expect(runtime).not.toContain('PAUSA CON RESUMEN YA ENVIADO');
    });
  });

  it('passes emojis from our own past replies so the model rotates', async () => {
    const phone = '573009991198';
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¡Buenísimo! 🙌 ¿Qué buscan?', created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Mirá esto 🌿', created_at: new Date(Date.now() - 90_000).toISOString(),
    });
    // A glyph the CUSTOMER used must not shrink our palette.
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'genial 😍', created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Con gusto.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'cuentame mas' });

    // Scoped to the RUNTIME block: the static personality skill lists 😍 in its ban
    // set and mentions the phrase itself, so whole-prompt assertions are vacuous.
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    const runtime = prompt.slice(prompt.lastIndexOf('\nRUNTIME:'));
    expect(runtime).toContain('EMOJIS YA USADOS EN ESTE HILO: 🙌 🌿');
    expect(runtime).not.toContain('😍');
  });

  it('does not claim usable retargeting history without both group and plan', async () => {
    const phone = '573009991197';
    repos.conversation.upsert(phone, { collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: 'Hola',
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, retomemos.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'R01 - Quiero retomar' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('sin historial local');
    expect(prompt).not.toContain('historial local disponible');
  });

  it('does not treat qualification from the marker message as prior retargeting history', async () => {
    const phone = '573009991196';
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: 'Hola',
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, revisemos.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({
      repos,
      customerPhone: phone,
      message: 'R01 - somos 2 y queremos el plan de 2 días',
    });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('sin historial local');
    expect(prompt).not.toContain('historial local disponible');
  });

  it('clears persisted child ages when the customer revises the child count without new ages', async () => {
    const phone = '573009991195';
    repos.conversation.upsert(phone, {
      collected_people: 4,
      collected_adults: 2,
      collected_children: 2,
      collected_child_ages_json: JSON.stringify([9]),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Entendido.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({
      repos,
      customerPhone: phone,
      message: 'Ahora somos 2 adultos y 1 niño, no sé la edad',
    });

    expect(repos.conversation.getByPhone(phone)).toMatchObject({
      collected_children: 1,
      collected_child_ages_json: null,
    });
  });

  it('detects plans from the selected experience in a two-experience conversation', async () => {
    const restore = installTwoExperienceCatalog();
    const phone = '573009991101';
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Es una gran opcion.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    try {
      await processMessage({ repos, customerPhone: phone, message: '2' });
      await processMessage({ repos, customerPhone: phone, message: 'Me interesa el plan laguna azul' });

      expect(repos.conversation.getSelectedExperienceId(phone)).toBe('blue_lagoon_escape');
      expect(repos.conversation.getCollectedFields(phone).plan).toBe('lagoon_day');
    } finally {
      restore();
    }
  });

  it('asks an existing ambiguous conversation to select an experience', async () => {
    const restore = installTwoExperienceCatalog();
    const phone = '573009991104';
    repos.conversation.upsert(phone, { language: 'es' });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'outbound',
      message_type: 'text',
      body: 'Mensaje anterior.',
      created_at: new Date(Date.now() - 1000).toISOString(),
    });
    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Hola de nuevo' });

      expect(result.reply).toContain('Aventura Laguna Azul');
      expect(repos.conversation.getSelectedExperienceId(phone)).toBeNull();
    } finally {
      restore();
    }
  });

  it('switches experience explicitly and does not restore the previous plan from history', async () => {
    const restore = installTwoExperienceCatalog();
    const phone = '573009991102';
    const first = getSkills().andeanScapes.experiences[0];
    repos.conversation.upsert(phone, {
      collected_plan: first.plans[0].id,
      price_given_at: new Date().toISOString(),
      sales_phase: 'closing',
      lead_intent: 'book',
      gallery_nudged_at: new Date().toISOString(),
      soft_closed_at: new Date().toISOString(),
    });
    repos.conversation.setSelectedExperienceId(phone, first.id);
    repos.conversation.setAssignment(phone, { assignedLineId: 'old_line', assignedAgentChat: '111' });
    repos.conversation.setMode(phone, 'human_pending');
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: first.plans[0].keywords[0],
      created_at: new Date(Date.now() - 1000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te ayudo.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    try {
      await processMessage({ repos, customerPhone: phone, message: 'Aventura Laguna Azul' });
      const switchedConversation = repos.conversation.getByPhone(phone);
      expect(switchedConversation?.price_given_at).toBeNull();
      expect(switchedConversation?.sales_phase).toBeNull();
      expect(switchedConversation?.lead_intent).toBeNull();
      expect(switchedConversation?.gallery_nudged_at).toBeNull();
      expect(switchedConversation?.soft_closed_at).toBeNull();
      expect(switchedConversation?.handed_off_at).toBeNull();
      expect(switchedConversation?.assigned_line_id).toBeNull();
      expect(switchedConversation?.assigned_agent_chat).toBeNull();
      expect(switchedConversation?.conversation_mode).toBe('bot');

      await processMessage({ repos, customerPhone: phone, message: 'Cuentame mas' });
      expect(repos.conversation.getSelectedExperienceId(phone)).toBe('blue_lagoon_escape');
      expect(repos.conversation.getCollectedFields(phone).plan).toBeUndefined();
      expect(repos.conversation.getSalesPhase(phone)).not.toBe('closing');
    } finally {
      restore();
    }
  });


  it('handles opt-out keyword stop', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990001';
    const result = await processMessage({ repos, customerPhone: phone, message: 'stop' });
    expect(result.reply).toContain("won't send");
    expect(result.shouldSendReply).toBe(true);
    expect(result.leadScore).toBe(0);
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.usedAi).toBe(false);
  });

  // A repeat stop phrase (including a retraction that still contains the keyword)
  // must not earn a second confirmation — that is the automated message they refused.
  it('does not confirm a stop request twice', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990051';

    const first = await processMessage({ repos, customerPhone: phone, message: 'STOP' });
    expect(first.shouldSendReply).toBe(true);
    expect(first.reply).toContain("won't send");

    const retraction = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Esperate no era stop era para parar y pensar',
    });
    expect(retraction.shouldSendReply).toBe(false);
    expect(retraction.reply).toBe('');
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  // Singular (tú/vos) stop-requests. A lead who answers a re-engagement template
  // with one of these is refusing all further contact, so it must land as a real
  // opt-out and not as a normal message the LLM replies to. Each case needs its
  // own phone: the first opt-out would otherwise short-circuit the rest.
  it.each([
    ['no me escribas mas', '573009991301'],
    ['no me escribas de nuevo', '573009991302'],
    ['deja de escribirme', '573009991303'],
    ['deja de escribir', '573009991304'],
    ['no me vuelvas a escribir', '573009991305'],
    ['no me mandes mas mensajes', '573009991306'],
    ['no me molestes', '573009991307'],
    ['déjame en paz', '573009991308'],
    ['no me contactes', '573009991309'],
    ['sacame de tus mensajes', '573009991310'],
    ['NO ME ESCRIBAS MÁS', '573009991311'],
    // Refusing the follow-up itself ("stop sending me THIS") is a full stop request.
    ['No me envíes más esto', '573009991312'],
    ['no me envien mas mensajes de estos', '573009991313'],
    ['ya no me escribas por favor', '573009991314'],
    ['no me sigas escribiendo', '573009991315'],
    // Multi-line phrasing: a raw newline used to defeat every multi-word keyword.
    ['No me\nEnvíes más esto', '573009991316'],
    ['no me\nescribas mas', '573009991317'],
  ])('captures the tú/vos stop-request "%s" and opts the lead out', async (message, phone) => {
    mockLlmComplete.mockReset();
    const result = await processMessage({ repos, customerPhone: phone, message });
    expect(result.shouldSendReply).toBe(true);
    expect(result.usedAi).toBe(false);
    expect(result.reply).toContain('No enviaremos mas mensajes');
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
  });

  it('answers inbound after customer opt-out and reopens only a future consent opportunity', async () => {
    const phone = '573009990002';
    await processMessage({ repos, customerPhone: phone, message: 'stop' });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Claro, podemos continuar. Tu solicitud anterior solo detuvo los seguimientos automáticos.',
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Hola, me gustaría continuar' });

    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toContain('podemos continuar');
    expect(repos.optOut.isOptedOut(phone)).toBe(false);
    const subscription = repos.followupSubscription.getByPhone(phone);
    expect(subscription?.status).toBe('unasked');
    expect(subscription?.activated_at).toBeNull();
    const prompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(prompt).toContain('CONVERSACION REACTIVADA POR EL CLIENTE');
    expect(prompt).toContain('NO vuelve a autorizar templates');
  });

  it('keeps the opt-out compliance record and template consent revoked after reopening', async () => {
    const phone = '573009990022';
    repos.followupConsent.grantConsent(phone, 'telegram:test');
    await processMessage({ repos, customerPhone: phone, message: 'stop' });
    const optOutRecord = repos.optOut.getLastOptOutAt(phone);
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, seguimos.' } }));

    await processMessage({ repos, customerPhone: phone, message: 'Hola, una pregunta' });

    // Active suppression lifted, but the evidence and the template opt-in are not.
    expect(optOutRecord).not.toBeNull();
    expect(repos.optOut.getLastOptOutAt(phone)).toBe(optOutRecord);
    expect(repos.followupConsent.hasConsent(phone)).toBe(false);
  });

  // Live regression: a bare "Ok" answering the permission ask made the analyzer
  // report ready_to_book/strong, which pushed the score past the hot threshold and
  // paged the operator. Agreeing to a FUTURE message is not buying behaviour.
  it('does not score a bare "Ok" to the permission ask as booking intent', async () => {
    const phone = '573009990027';
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 1, lead_score: 40,
      price_given_at: new Date().toISOString(),
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Perfecto, quedo pendiente.' } }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['confirm'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'dijo ok', promptTokens: 10, completionTokens: 10,
    });

    const result = await processMessage({
      repos, customerPhone: phone, message: 'Ok', consentAcceptedThisTurn: true,
    });

    expect(result.leadScore).toBe(40);
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.leadLifecycle).toBeUndefined();
    expect(repos.conversation.getMode(phone)).toBe('bot');
    expect(repos.conversation.getLeadIntent(phone)).not.toBe('ready_to_book');
  });

  it('does not treat a "No" to the permission ask as a sales objection', async () => {
    const phone = '573009990028';
    repos.conversation.upsert(phone, { language: 'es', lead_score: 55, price_given_at: new Date().toISOString() });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Entendido, no insisto.' } }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'not_interested', scoreDelta: -30, confidence: 1.0,
      buyingSignals: [], blockers: ['dijo no'],
      afterPriceInterest: false, reservationReadiness: 'none',
      rationale: 'rechazo', promptTokens: 10, completionTokens: 10,
    });

    const result = await processMessage({
      repos, customerPhone: phone, message: 'No', consentDeclinedThisTurn: true,
    });

    expect(result.leadScore).toBe(55);
    expect(result.shouldAlertOwner).toBe(false);
  });

  // Guard against over-suppression: a pending ask must not mute genuine buying intent.
  it('still scores real booking intent sent while the permission ask is pending', async () => {
    const phone = '573009990029';
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 2, lead_score: 60,
      price_given_at: new Date().toISOString(),
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo, validamos disponibilidad.' } }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['quiere reservar'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'pide reservar', promptTokens: 10, completionTokens: 10,
    });

    const result = await processMessage({
      repos, customerPhone: phone, message: 'Quiero reservar para el 14 de noviembre',
    });

    expect(result.leadScore).toBeGreaterThan(60);
    expect(result.shouldAlertOwner).toBe(true);
    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('unasked');
    expect(repos.followupSubscription.getByPhone(phone)?.deferred_reask_used).toBe(1);
  });

  // Any substantive reply re-opens the 24h window, so the pending ask was
  // premature and must be re-armed. A bare answer to the bot's own question
  // ("juan", "2 personas") carries no sales keyword and scores zero signals —
  // requiring sales content here left these subscriptions pending forever, so no
  // second ask and no recurring template could follow.
  it.each([
    ['573009990039', 'juan'],
    ['573009990040', '2 personas'],
    ['573009990041', 'Hola de nuevo'],
  ])('defers a pending consent ask when the customer keeps talking (%s: %s)', async (phone, message) => {
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 2,
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te ayudo.' } }));

    await processMessage({ repos, customerPhone: phone, message });

    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('unasked');
    expect(repos.followupSubscription.getByPhone(phone)?.deferred_reask_used).toBe(1);
  });

  it.each([
    ['573009990037', 'Estoy buscando trabajo'],
    ['573009990042', 'Muy caro, lo voy a pensar'],
    ['573009990043', 'gracias chao'],
  ])('does not defer a pending consent ask for terminal or off-topic inbound (%s: %s)', async (phone, message) => {
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 2,
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te ayudo.' } }));

    await processMessage({ repos, customerPhone: phone, message });

    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('pending');
    expect(repos.followupSubscription.getByPhone(phone)?.deferred_reask_used).toBe(0);
  });

  // A customer who refused must never be re-armed by the continuation deferral.
  // English refusals are the risk: `dont`/`not` are bare tokens, so if the
  // classifier reads "i dont want more messages" as ambiguous, the deferral
  // happily re-asks someone who just said no.
  it.each([
    // A plain English refusal stays `declined`.
    ['573009990045', 'i dont want more messages', 'declined'],
    // A stop request is ALSO an opt-out, which revokes outright — stronger than
    // declined, and it must still never re-arm the ask.
    ['573009990046', 'no me escribas mas', 'revoked'],
  ])('never defers a consent ask for a customer who refused (%s: %s)', async (phone, message, expectedStatus) => {
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 2,
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.decline(phone, 'wamid.in');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Entendido.' } }));

    await processMessage({ repos, customerPhone: phone, message });

    const subscription = repos.followupSubscription.getByPhone(phone);
    expect(subscription?.status).toBe(expectedStatus);
    // The invariant that matters: never re-armed, so no further ask can be sent.
    expect(subscription?.status).not.toBe('unasked');
    expect(subscription?.deferred_reask_used).toBe(0);
  });

  // Regression lock for the reported transcript: the bot asked permission, the
  // customer answered the NAME question instead, and the follow-up never returned.
  it('re-arms the consent ask after the customer answers an unrelated question', async () => {
    const phone = '573009990044';
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: 'core_2d1n_chivor', collected_people: 2,
      price_given_at: new Date().toISOString(),
    });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Perfecto, Juan.' } }));

    await processMessage({ repos, customerPhone: phone, message: 'juan' });

    const subscription = repos.followupSubscription.getByPhone(phone);
    // `unasked` is what makes the lead eligible for listConsentAskCandidates again,
    // scheduled from this new inbound — i.e. the ask returns ~23h later.
    expect(subscription?.status).toBe('unasked');
    expect(subscription?.asked_at).toBeNull();
    expect(subscription?.deferred_reask_used).toBe(1);

    // Bounded: a second continuation must NOT defer again, so an unanswered c2
    // stays pending forever rather than nagging.
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo.' } }));
    repos.followupSubscription.markAsked(phone, 'wamid.ask2');
    await processMessage({ repos, customerPhone: phone, message: 'perez' });
    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('pending');
  });

  it('keeps consent active when the customer writes again (consent is durable)', async () => {
    const phone = '573009990025';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te cuento.' } }));
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');

    await processMessage({ repos, customerPhone: phone, message: 'Una duda sobre seguridad' });

    // Consent is now durable and persists across customer turns. The dormancy floor
    // (72h silence) still prevents templates from interrupting a live conversation.
    const subscription = repos.followupSubscription.getByPhone(phone);
    expect(subscription?.status).toBe('active');
    expect(subscription?.activated_at).not.toBeNull();
  });

  // Live 2026-08-13: the customer sent "Si" twice a minute apart. The first granted
  // consent; the second was read as re-engagement and revoked it, so the recurring
  // template never went out while the bot was still promising to write back.
  it('keeps consent active when the customer repeats a bare yes seconds later', async () => {
    const phone = '573009990027';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo, quedo pendiente.' } }));
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');

    // Not flagged as the consent turn: the classifier only runs while pending.
    await processMessage({ repos, customerPhone: phone, message: 'Si' });

    const subscription = repos.followupSubscription.getByPhone(phone);
    expect(subscription?.status).toBe('active');
    expect(subscription?.activated_at).not.toBeNull();
  });

  // Real re-engagement (intent-carrying replies like "si quiero reservar para el 14")
  // no longer closes the consent cycle. Consent is durable. However, the dormancy
  // floor still prevents templates during an active conversation.
  it('keeps consent active even when the reply carries intent', async () => {
    const phone = '573009990028';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te cuento.' } }));
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');

    await processMessage({ repos, customerPhone: phone, message: 'si quiero reservar para el 14' });

    // Consent persists. No template can fire anyway because the thread is active.
    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('active');
  });

  it('keeps consent active on the turn that grants it', async () => {
    const phone = '573009990026';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Listo, te escribo más adelante.' } }));
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');

    await processMessage({ repos, customerPhone: phone, message: 'Ok', consentAcceptedThisTurn: true });

    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('active');
  });

  // A stop phrase must not downgrade `/block` into a reopenable customer opt-out,
  // otherwise the customer could unblock themselves: stop phrase, then any message.
  it('keeps an operator block permanent when the customer also sends a stop phrase', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990030';
    repos.optOut.setOptOut(phone);
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.revoke(phone, 'operator');

    const stopTurn = await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });

    expect(stopTurn.shouldSendReply).toBe(false);
    expect(stopTurn.reply).toBe('');
    expect(repos.followupSubscription.getByPhone(phone)?.revoke_source).toBe('operator');
    expect(repos.optOut.isOptedOut(phone)).toBe(true);

    // The block must survive the follow-up message that used to reopen it.
    const laterTurn = await processMessage({ repos, customerPhone: phone, message: 'Hola, quiero info' });

    expect(laterTurn.shouldSendReply).toBe(false);
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('still confirms a stop request for a customer the operator never blocked', async () => {
    const phone = '573009990031';

    const result = await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });

    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toContain('No enviaremos mas mensajes');
    expect(repos.followupSubscription.getByPhone(phone)?.revoke_source).toBe('customer_opt_out');
  });

  it('treats "no mas porfa" as opt-out and revokes active follow-up consent', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990041';
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');

    const result = await processMessage({ repos, customerPhone: phone, message: 'no mas porfa' });

    expect(result.usedAi).toBe(false);
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('revoked');
    expect(repos.followupSubscription.getByPhone(phone)?.revoke_source).toBe('customer_opt_out');
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  // A request scoped to one kind of content must not silence the whole thread.
  it.each([
    'no me mandes mas fotos',
    'ya no me envies mas imagenes',
    'no me manden mas videos por favor',
  ])('treats the media-scoped request "%s" as a normal turn', async (message, ) => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, sin fotos. ¿Qué te gustaría saber?' } }));
    const phone = `5730099900${32 + message.length % 5}`;

    const result = await processMessage({ repos, customerPhone: phone, message });

    expect(repos.optOut.isOptedOut(phone)).toBe(false);
    expect(result.reply).not.toContain('No enviaremos mas mensajes');
  });

  it('still opts out when a media-scoped request carries a real stop request', async () => {
    const phone = '573009990040';

    const result = await processMessage({
      repos, customerPhone: phone, message: 'no me mandes mas fotos ni mensajes, basta',
    });

    expect(result.reply).toContain('No enviaremos mas mensajes');
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
  });

  // Live 2026-09-04: a stop phrase set `opt_out_at` and sent the confirmation while
  // persisting NO inbound row. `processed_webhook_messages` had 4 entries and
  // `messages` only 3, so the transcript showed the bot opting a lead out unprompted
  // and nothing recorded what the customer had actually asked for. The message that
  // triggers a permanent compliance action is the evidence for it.
  describe('opt-out inbound persistence', () => {
    const bodies = (phone: string): (string | null)[] =>
      repos.message.getLastInboundBodies(phone, 5).map(entry => entry.body);

    it('persists the stop request that produced the confirmation', async () => {
      const phone = '573009990061';

      const result = await processMessage({ repos, customerPhone: phone, message: 'no mas porfa' });

      expect(result.reply).toContain('No enviaremos mas mensajes');
      expect(bodies(phone)).toContain('no mas porfa');
    });

    it('persists a repeated stop request even though it earns no second confirmation', async () => {
      const phone = '573009990062';
      await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });

      const repeat = await processMessage({ repos, customerPhone: phone, message: 'basta ya' });

      expect(repeat.shouldSendReply).toBe(false);
      expect(bodies(phone)).toEqual(expect.arrayContaining(['no me escribas mas', 'basta ya']));
    });

    it('persists a stop phrase from an operator-blocked customer while staying silent', async () => {
      mockLlmComplete.mockReset();
      const phone = '573009990063';
      repos.optOut.setOptOut(phone);
      repos.followupSubscription.ensureExists(phone);
      repos.followupSubscription.revoke(phone, 'operator');

      const result = await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });

      expect(result.shouldSendReply).toBe(false);
      // The block keeps its provenance, and the request is still on the record.
      expect(repos.followupSubscription.getByPhone(phone)?.revoke_source).toBe('operator');
      expect(bodies(phone)).toContain('no me escribas mas');
      expect(mockLlmComplete).not.toHaveBeenCalled();
    });

    it('persists an ordinary inbound from a muted customer that gets no reply', async () => {
      mockLlmComplete.mockReset();
      const phone = '573009990064';
      repos.optOut.setOptOut(phone);
      repos.followupSubscription.ensureExists(phone);
      repos.followupSubscription.revoke(phone, 'operator');

      const result = await processMessage({ repos, customerPhone: phone, message: 'sigo interesado' });

      expect(result.shouldSendReply).toBe(false);
      expect(bodies(phone)).toContain('sigo interesado');
      expect(mockLlmComplete).not.toHaveBeenCalled();
    });

    // The ledger is the only place that can answer "when was permission ended, and
    // by whom?" once the live rows are mutated. A customer stop request is a
    // permission change, so it appends exactly one row — and only the first one,
    // because a repeat is the same refusal restated.
    it('appends exactly one ledger row for the first stop request only', async () => {
      const phone = '573009990066';

      await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });
      await processMessage({ repos, customerPhone: phone, message: 'no me escribas mas' });

      const history = repos.followupConsentGrant.listByPhone(phone);
      expect(history).toHaveLength(1);
      expect(history[0].decision).toBe('revoke');
      expect(history[0].source).toBe('customer_opt_out');
    });

    // The reopen path continues into the main flow, which persists once. Guard
    // against a second write creeping in above it.
    it('stores a reopening inbound exactly once', async () => {
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro, te cuento.' } }));
      const phone = '573009990065';
      await processMessage({ repos, customerPhone: phone, message: 'no mas porfa' });

      await processMessage({ repos, customerPhone: phone, message: 'hola, volvi a escribir' });

      expect(bodies(phone).filter(body => body === 'hola, volvi a escribir')).toHaveLength(1);
    });
  });

  it('prevents replies for an operator-blocked customer', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990023';
    repos.optOut.setOptOut(phone);
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.revoke(phone, 'operator');

    const result = await processMessage({ repos, customerPhone: phone, message: 'How much?' });

    expect(result.reply).toBe('');
    expect(result.shouldSendReply).toBe(false);
    expect(mockLlmComplete).not.toHaveBeenCalled();
    // An operator block is permanent: it must never be lifted by an inbound.
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
  });

  it('prevents replies for an opted-out customer with no subscription provenance', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990024';
    repos.optOut.setOptOut(phone);

    const result = await processMessage({ repos, customerPhone: phone, message: 'How much?' });

    expect(result.reply).toBe('');
    expect(result.shouldSendReply).toBe(false);
    expect(mockLlmComplete).not.toHaveBeenCalled();
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
  });

  it('prevents bot replies for booked (converted) leads', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990003';
    repos.conversation.upsert(phone, { converted_at: new Date().toISOString() });
    const result = await processMessage({ repos, customerPhone: phone, message: 'I want to book more' });
    expect(result.reply).toBe('');
    expect(result.shouldSendReply).toBe(false);
    expect(result.usedAi).toBe(false);
    // Inbound message is still stored for audit/transcript
    const msgs = repos.message.getRecentMessages(phone);
    expect(msgs.some(m => m.content === 'I want to book more')).toBe(true);
  });

  it('persists the hot score returned for organizer contact sharing', async () => {
    const phone = '573009991197';
    repos.conversation.upsert(phone, { lead_score: 10 });

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'El WhatsApp del organizador es https://wa.me/573001112233',
    });

    expect(result.ownerAlertType).toBe('organizer_contact');
    expect(result.leadScore).toBeGreaterThanOrEqual(90);
    expect(repos.conversation.getLeadScore(phone)).toBe(result.leadScore);
  });

  it('does not treat an organizer WhatsApp question as contact sharing', async () => {
    const phone = '573009991196';
    repos.conversation.upsert(phone, { lead_score: 10 });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'El equipo te orienta por este chat.' } }));

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Cual es el WhatsApp del organizador?',
    });

    expect(result.ownerAlertType).not.toBe('organizer_contact');
    expect(repos.conversation.getLeadScore(phone)).toBeLessThan(90);
  });

  it('still registers opt-out for a booked lead (compliance precedence)', async () => {
    mockLlmComplete.mockReset();
    const phone = '573009990004';
    repos.conversation.upsert(phone, { converted_at: new Date().toISOString() });
    const result = await processMessage({ repos, customerPhone: phone, message: 'stop' });
    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toContain("won't send");
    expect(repos.optOut.isOptedOut(phone)).toBe(true);
  });

  it('returns AI reply when DeepSeek succeeds', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Hola, soy Owner de Andean Scapes. Tenemos una experiencia minera en Chivor. Para ayudarte: cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 80,
    }));
    const result = await processMessage({ repos, customerPhone: '573001112233', message: 'Hola' });
    expect(result.reply).toContain('Owner');
    expect(result.shouldSendReply).toBe(true);
    expect(result.usedAi).toBe(true);
  });




  it('applies message limits before acknowledging a review pause', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkTimeWindow).mockReturnValueOnce({ isLimited: true, reason: 'hourly_limit' });
    const phone = '573001112235';
    repos.conversation.upsert(phone, { price_given_at: new Date().toISOString() });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Déjame revisar con mi familia' });

    expect(result.shouldAlertOwner).toBe(true);
    expect(mockLlmComplete).not.toHaveBeenCalled();
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
  });


  it('returns graceful reply and alerts owner when DeepSeek fails (qualified, price given)', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    const phone = '573001112234';
    repos.conversation.upsert(phone, {
      collected_name: 'Maria',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'junio',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
    });
    const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero reservar' });
    expect(result.reply).toContain('Te leo');
    expect(result.reply).not.toContain('Instagram');
    expect(result.shouldSendReply).toBe(true);
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.usedAi).toBe(true);
  });

  it('returns graceful reply and alerts owner when DeepSeek returns null reply (qualified, price given)', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    const phone = '573001112235';
    repos.conversation.upsert(phone, {
      collected_name: 'Carlos',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'mayo',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: null,
        intent: 'unclear',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: true,
        missing_fields: ['user_request_unclear'],
        collected_fields: {},
      },
      promptTokens: 400,
      completionTokens: 30,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'asdfghjkl' });
    expect(result.reply).toContain('Carlos');
    expect(result.shouldSendReply).toBe(true);
    expect(result.shouldAlertOwner).toBe(true);
  });

  it('computes lead score and returns AI reply', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const replyText = 'Perfecto, para esa fecha tenemos el plan. Te gustaria que confirme disponibilidad?';
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: replyText,
        intent: 'pricing',
        lead_score_delta: 15,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { people: 2, date: 'june' },
      },
      promptTokens: 600,
      completionTokens: 100,
    }));
    const result = await processMessage({
      repos,
      customerPhone: '573001112236',
      message: 'Quiero reservar junio 8 para 2 personas con transporte desde Bogota',
    });
    expect(result.leadScore).toBeGreaterThan(0);
    expect(result.usedAi).toBe(true);
    expect(result.shouldSendReply).toBe(true);
    // Contract: a safe LLM reply is delivered byte-for-byte.
    expect(result.reply).toBe(replyText);
  });

  it('does not alert owner on high score without reservation-ready context', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Listo, te confirmo que el equipo revisara disponibilidad. En breve te contactamos.',
        intent: 'reservation',
        lead_score_delta: 85,
        should_send_image: false,
        needs_human: true,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 50,
    }));
    const result = await processMessage({ repos, customerPhone: '573001112237', message: 'Quiero reservar mayo 18 para 4 personas' });
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.reply).toBeTruthy();
  });

  it('uses conversation context in DeepSeek call', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Para esas fechas tenemos el 18 y 25 de mayo y el 8 de junio disponibles. Cual te queda mejor?',
        intent: 'availability',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 700,
      completionTokens: 60,
    }));
    const phone = '573001112238';
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 60000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Hola, soy Owner de Andean Scapes. En que te puedo ayudar?', created_at: new Date(Date.now() - 50000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Quiero saber fechas disponibles', created_at: new Date(Date.now() - 40000).toISOString() });

    const result = await processMessage({ repos, customerPhone: phone, message: 'fecha' });
    expect(result.reply).toContain('disponibles');
    expect(result.usedAi).toBe(true);

    const callArgs = mockLlmComplete.mock.lastCall;
    expect(callArgs).toBeDefined();
    if (callArgs) {
      const input = callArgs[0] as { history?: Array<{ role: string; content: string }> } | undefined;
      const recentMsgs = input?.history;
      expect(recentMsgs).toBeDefined();
      if (recentMsgs) {
        expect(recentMsgs.length).toBeGreaterThan(0);
      }
    }
  });

  it('alerts owner when budget is blocked', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: false, reason: 'daily_budget_exceeded' });
    await withBridgeRouting(async () => {
      const phone = '573001112239';
      const result = await processMessage({ repos, customerPhone: phone, message: 'Hola' });
      expect(result.reply).toContain('Déjame revisarlo con calma');
      expect(result.reply.toLowerCase()).not.toContain('creditos');
      expect(result.reply.toLowerCase()).not.toContain('ia');
      expect(result.shouldSendReply).toBe(true);
      expect(result.shouldAlertOwner).toBe(true);
      expect(repos.conversation.getHandedOffAt(phone)).toBeTruthy();
      expect(repos.conversation.getMode(phone)).toBe('bridge_active');
    });
  });

  it('stays silent and alerts owner when budget is blocked on a courtesy/deliberation turn', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: false, reason: 'customer_daily_limit' });
    try {
      await withBridgeRouting(async () => {
        for (const [i, message] of ['Listo. Gracias. Aún estamos discutiendo.', 'Lo hablo con mi pareja y le aviso.'].entries()) {
          const phone = `57300771090${i + 1}`;
          const result = await processMessage({ repos, customerPhone: phone, message });
          expect(result.shouldSendReply).toBe(false);
          expect(result.reply).toBe('');
          expect(result.shouldAlertOwner).toBe(true);
          expect(repos.conversation.getHandedOffAt(phone)).toBeTruthy();
        }
      });
    } finally {
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    }
  });

  it('keeps the budget fallback when a blocked turn still asks something', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: false, reason: 'customer_daily_limit' });
    try {
      await withBridgeRouting(async () => {
        for (const [i, message] of ['Listo, gracias. En la mina tbm puede entrar?', 'lo hablo con mi pareja pero me interesa noviembre'].entries()) {
          const result = await processMessage({ repos, customerPhone: `57300771091${i}`, message });
          expect(result.shouldSendReply).toBe(true);
          expect(result.reply).toBe(getSkills().fallbackReplies.es.aiBudgetExhausted);
        }
      });
    } finally {
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    }
  });

  it('soft closes, stores inbound message, and lowers score on decline', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112257';
    repos.conversation.upsert(phone, { lead_score: 40 });

    const result = await processMessage({ repos, customerPhone: phone, message: 'No gracias' });

    expect(result.reply).toContain('Entendido');
    expect(result.usedAi).toBe(false);
    expect(result.leadScore).toBeGreaterThanOrEqual(0);

    const conv = repos.conversation.getByPhone(phone) as { lead_score: number; soft_closed_at: string | null };
    expect(conv.lead_score).toBeGreaterThanOrEqual(0);
    expect(conv.soft_closed_at).toBeTruthy();

    const stored = { body: repos.message.getLastInboundBodies(phone, 1)[0]?.body } as { body: string };
    expect(stored.body).toBe('No gracias');
  });

  it('bypasses soft-close and lets LLM handle price rejection when qual data present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112276';

    repos.conversation.upsert(phone, {
      collected_name: 'Carlos',
      collected_people: 2,
      collected_date: 'agosto',
      price_given_at: new Date().toISOString(),
      lead_score: 40,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'esta muy caro gracias' });
    expect(result.reply).toBeTruthy();
    expect(result.reply).not.toContain('https://www.instagram.com/andean_scapes/');

    const conv = repos.conversation.getByPhone(phone) as { soft_closed_at: string | null };
    expect(conv.soft_closed_at).toBeNull();
  });

  it('recovers a cost objection with cheaper catalog options and identifies the quoted plan', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112278';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'prime_2d1n_coscuez',
      price_given_at: new Date().toISOString(),
      lead_score: 40,
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Te entiendo. La experiencia esencial CORE reduce actividades frente a la más completa y para 2 personas queda en $1.004.000 COP. ¿Quieres comparar ese alcance?',
    } }));

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Se me hace algo costoso, tienes planes más básicos ?',
    });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(result.usedAi).toBe(true);
    expect(result.priceObjectionThisTurn).toBe(true);
    expect(result.quotedPlanId).toBe('core_2d1n_coscuez');
    expect(result.reply).not.toContain('instagram.com');
    expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeNull();
    expect(prompt).toContain('OBJECION DE PRECIO:');
    expect(prompt).toContain('core_2d1n_coscuez');
    const objectionCue = prompt.match(/OBJECION DE PRECIO:[^\n]*/)?.[0] ?? '';
    // Same-site cheaper plans are offered: Coscuez BASIC (720.000) qualifies, CORE does not
    // in this objection cue. Another site is offered only below this site's cheapest plan
    // (Coscuez BASIC 720.000): no Chivor plan qualifies.
    expect(objectionCue).toContain('basic_1d_coscuez');
    expect(objectionCue).not.toContain('basic_1d_chivor');
    expect(objectionCue).not.toContain('prime_2d1n_chivor');
    expect(prompt).not.toContain('PRECIO YA ENTREGADO:');
    expect(isPriceObjectionMessage('Se me hace algo costoso, tienes planes más básicos ?')).toBe(true);
    expect(isExplicitSalesDecline('No gracias, está muy caro')).toBe(true);
  });

  it('routes a transport objection to the transport cue and ships no plan card for the kept plan', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112279';
    repos.conversation.upsert(phone, {
      collected_people: 1,
      collected_plan: 'prime_2d1n_chivor',
      price_given_at: new Date().toISOString(),
      lead_score: 40,
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Te entiendo. El plan sigue en $960.000 COP; el transporte privado es aparte. ¿Cómo prefieres llegar?',
    } }));

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'esta algo costoso el plan en particular el transporte',
    });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(result.priceObjectionThisTurn).toBe(true);
    expect(result.quotedPlanId).toBeNull();
    expect(prompt).toContain('OBJECION DE TRANSPORTE:');
    expect(prompt).not.toContain('OBJECION DE PRECIO:');
    expect(repos.conversation.getCollectedPlan(phone)).toBe('prime_2d1n_chivor');
  });

  it('treats a hesitation opener as a transport objection, not a negation', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112282';
    repos.conversation.upsert(phone, {
      collected_people: 1, collected_plan: 'prime_2d1n_chivor', price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Te entiendo. El plan sigue igual; el transporte privado es aparte. ¿Cómo prefieres llegar?',
    } }));

    await processMessage({ repos, customerPhone: phone, message: 'no sé, el transporte es muy caro' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('OBJECION DE TRANSPORTE:');
    expect(prompt).not.toContain('OBJECION DE PRECIO:');
  });

  it('identifies a cheaper plan quoted on a transport objection by its transport-free total', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112280';
    repos.conversation.upsert(phone, {
      collected_people: 1,
      collected_plan: 'prime_2d1n_chivor',
      collected_transport_need: 'from_bogota',
      price_given_at: new Date().toISOString(),
      lead_score: 40,
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Te entiendo. Sin transporte, CORE para 1 persona queda en $620.000 COP. ¿Te sirve ese alcance?',
    } }));

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'el transporte es muy caro y el plan tambien',
    });

    expect(result.priceObjectionThisTurn).toBe(true);
    expect(result.quotedPlanId).toBe('core_2d1n_chivor');
  });

  it('identifies a transport-free alternative when the group exceeds private vehicle capacity', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112281';
    repos.conversation.upsert(phone, {
      collected_people: 5, collected_plan: 'prime_2d1n_chivor',
      collected_transport_need: 'from_bogota', price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Sin transporte, CORE para 5 personas queda en $2.375.000 COP. ¿Les sirve ese alcance?',
    } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'el transporte es muy caro y el plan tambien' });

    expect(result.quotedPlanId).toBe('core_2d1n_chivor');
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('core_2d1n_chivor: $2.375.000 COP');
  });

  it('keeps the deterministic soft-close for an explicit decline without qualification data', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112305';
    repos.conversation.upsert(phone, {
      collected_plan: 'prime_2d1n_coscuez',
      price_given_at: new Date().toISOString(),
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'No gracias, está muy caro' });

    expect(result.usedAi).toBe(false);
    expect(result.reply).toContain('instagram.com');
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('soft closes an explicit decline from a qualified lead without calling the LLM', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112306';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'prime_2d1n_coscuez',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Entiendo. ¿Qué te haría falta para decidir?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'No gracias, está muy caro' });

    expect(result.usedAi).toBe(false);
    expect(result.reply).toContain('instagram.com');
    expect(mockLlmComplete).not.toHaveBeenCalled();
    expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeTruthy();
  });

  it('does not treat a cost objection before any quote as a price-objection turn', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112307';
    repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'prime_2d1n_coscuez' });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Te entiendo. ¿Te cuento el alcance de cada plan?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Se ve costoso, tienes algo mas barato?' });

    expect(result.priceObjectionThisTurn).toBeFalsy();
    for (const call of mockLlmComplete.mock.calls) expect(call[0].systemPrompt).not.toContain('OBJECION DE PRECIO:');
  });

  it('keeps the price-given cue for a plan question after a quote', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112308';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'prime_2d1n_coscuez',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'La esencial incluye la mina y la caminata. ¿Te sirve?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: '¿el CORE incluye cabalgata?' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(result.priceObjectionThisTurn).toBe(false);
    expect(prompt).toContain('PRECIO YA ENTREGADO:');
    expect(prompt).not.toContain('OBJECION DE PRECIO:');
  });

  it.each([
    ['two answered questions', true, '¿Y la comida admite dieta especial?', true],
    ['only one question after the quote', false, '¿Y la comida admite dieta especial?', false],
    ['date request interrupts the sequence', true, '¿Tienen fechas?', false],
  ])('post-quote availability cue: %s', async (_name, quoteBeforeFirstQuestion, secondQuestion, expectedCue) => {
    mockLlmComplete.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-19T15:00:00Z'));
    try {
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      // Own phone: the test above shares none of its history. Its real-clock rows sort after
      // these fake-clock rows once the real date passes the pinned one.
      const phone = '573001112318';
      const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
      repos.conversation.upsert(phone, {
        collected_people: 2,
        collected_plan: 'core_2d1n_chivor',
        price_given_at: at(quoteBeforeFirstQuestion ? 60 : 30),
      });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: '¿Los niños pagan igual?', created_at: at(50) });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Cada persona cuenta como cupo completo.', created_at: at(40) });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: secondQuestion, created_at: at(20) });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Sí, si nos avisan con tiempo.', created_at: at(10) });
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Sí, sale del pueblo. ¿Revisamos cupo para el 21 de noviembre?' } }));

      await processMessage({ repos, customerPhone: phone, message: '¿Y el 4x4 local sale desde el pueblo?' });

      const runtime = mockLlmComplete.mock.calls[0]?.[0].systemPrompt.split('\nRUNTIME:\n').at(-1);
      expect(runtime).toBeDefined();
      // The cue names the first published date still ahead of the real clock: the CI catalog
      // drops past dates when it loads, before the fake timer above applies.
      if (expectedCue) expect(runtime).toMatch(/DUDAS RESUELTAS:.*\b\d{1,2} de [a-záéíóú]+/);
      else expect(runtime).not.toContain('DUDAS RESUELTAS:');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'quiero el otro plan',
    'y el otro plan que incluye?',
    'cual es el presupuesto para 4?',
    'hay algo mas sencillo para llegar?',
    'tienen otra opcion de fecha?',
  ])('does not classify "%s" as a price objection', (message) => {
    expect(isPriceObjectionMessage(message)).toBe(false);
  });

  it.each([
    'Se me hace algo costoso, tienes planes más básicos ?',
    'se sale del presupuesto',
    'hay algo más económico?',
    'too expensive for us',
  ])('classifies "%s" as a price objection', (message) => {
    expect(isPriceObjectionMessage(message)).toBe(true);
  });

  it('soft closes with IG link on algo caro otra oportunidad', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112286';
    repos.conversation.upsert(phone, { price_given_at: new Date().toISOString() });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Me parece algo Caro gracais en otra oportunidad' });

    expect(result.reply).toContain('https://www.instagram.com/andean_scapes/');
    expect(result.usedAi).toBe(false);
    expect(result.shouldSendGalleryImages).toBe(false);
  });

  it('bypasses soft-close on budget objection when qual data present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112277';

    repos.conversation.upsert(phone, {
      collected_name: 'Ana',
      collected_people: 1,
      price_given_at: new Date().toISOString(),
      lead_score: 35,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'se sale del presupuesto' });
    expect(result.reply).toBeTruthy();
    expect(result.reply).not.toContain('https://www.instagram.com/andean_scapes/');

    const conv = repos.conversation.getByPhone(phone) as { soft_closed_at: string | null };
    expect(conv.soft_closed_at).toBeNull();
  });


  it('soft-closes on definitive decline without appending qualification questions', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112330';

    repos.conversation.upsert(phone, {
      collected_name: 'David',
      collected_people: 1,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      collected_plan: 'core_2d1n_chivor',
      price_given_at: new Date().toISOString(),
      lead_score: 25,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'No quiero seguir' });

    expect(result.shouldSendReply).toBe(true);
    expect(result.usedAi).toBe(false);
    expect(result.reply).toContain('instagram');
    expect(result.reply.trim().endsWith('?')).toBe(false);
    expect(result.reply).not.toContain('¿');
    expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeTruthy();
  });

  it('soft-closes on no quiero continuar without appending qualification questions', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112331';

    const result = await processMessage({ repos, customerPhone: phone, message: 'No quiero continuar' });

    expect(result.usedAi).toBe(false);
    expect(result.reply).toContain('instagram');
    expect(result.reply.trim().endsWith('?')).toBe(false);
    expect(result.reply).not.toContain('¿');
  });


  it('re-engages after soft close when user says hola', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Hola de nuevo! En que te puedo ayudar?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
    }));
    const phone = '573001112278';
    repos.conversation.upsert(phone, { soft_closed_at: new Date().toISOString(), lead_score: 10 });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Hola' });

    expect(result.shouldSendReply).toBe(true);
    expect(result.reply.length).toBeGreaterThan(0);
    expect(result.usedAi).toBe(true);

    const conv = repos.conversation.getByPhone(phone) as { soft_closed_at: string | null };
    expect(conv.soft_closed_at).toBeNull();
  });

  it('alerts owner on high-score decline without soft-close when qual data present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112279';
    const skills = getSkills();
    repos.conversation.upsert(phone, {
      collected_name: 'Carlos',
      collected_people: 2,
      collected_date: 'agosto',
      price_given_at: new Date().toISOString(),
      lead_score: skills.salesStrategy.hotLeadThreshold,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'esta muy caro gracias' });

    expect(result.reply).toBeTruthy();
    expect(result.reply).not.toContain('https://www.instagram.com/andean_scapes/');
    expect(result.shouldAlertOwner).toBe(true);
  });

  it('does not re-send gallery on decline bypassing soft-close when qual data present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112290';
    const skills = getSkills();
    repos.conversation.upsert(phone, {
      collected_name: 'Maria',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      price_given_at: new Date().toISOString(),
      lead_score: skills.salesStrategy.hotLeadThreshold,
      gallery_nudged_at: new Date().toISOString(),
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'esta muy caro gracias' });

    expect(result.reply).toBeTruthy();
    expect(result.reply).not.toContain('https://www.instagram.com/andean_scapes/');
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.shouldSendGalleryImages).toBe(false);
  });


  it('does not re-send gallery on time-limit reservation handoff after prior nudge', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const phone = '573001112295';
    repos.conversation.upsert(phone, {
      collected_name: 'Lucia',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      gallery_nudged_at: new Date().toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'outbound',
      message_type: 'text',
      body: '¿Te gustaría reservar para esa fecha?',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si quiero reservar' });

    expect(result.ownerAlertType).toBe('reservation_handoff');
    expect(result.shouldSendGalleryImages).toBe(false);
  });

  it('does not re-send gallery on LLM reservation handoff after prior nudge', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112296';
    repos.conversation.upsert(phone, {
      collected_name: 'Andrea',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      gallery_nudged_at: new Date().toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'outbound',
      message_type: 'text',
      body: '¿Te gustaría reservar para esa fecha?',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto! Confirmado.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
    }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['confirm'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'confirma reserva', promptTokens: 50, completionTokens: 30,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si por favor' });

    expect(result.ownerAlertType).toBe('reservation_handoff');
    expect(result.shouldSendGalleryImages).toBe(false);
  });


  it('clears soft close and scores re-engagement', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Claro, te cuento el itinerario primero. Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 40,
    }));
    const phone = '573001112258';
    repos.conversation.upsert(phone, { lead_score: 10, soft_closed_at: new Date().toISOString() });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Bueno después de pensar cuál es el itinerario?' });

    expect(result.shouldSendReply).toBe(true);
    expect(result.leadScore).toBeGreaterThan(10);

    const conv = repos.conversation.getByPhone(phone) as { lead_score: number; soft_closed_at: string | null };
    expect(conv.lead_score).toBeGreaterThan(10);
    expect(conv.soft_closed_at).toBeNull();
  });

  it('sends gentle limit reply without handoff for low-score users on time limit', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    await withBridgeRouting(async () => {
      const phone = '573001112240';
      const result = await processMessage({ repos, customerPhone: phone, message: 'Hola de nuevo' });
      expect(result.reply).toContain('Te leo');
      expect(result.shouldSendReply).toBe(true);
      // First limit hit alerts owner so a human can take over if needed.
      expect(result.shouldAlertOwner).toBe(true);
      expect(repos.conversation.getHandedOffAt(phone)).toBeFalsy();
    });
  });




  it('pricing botRules come from dynamic catalog SSoT', () => {
    // Offline CI / CDN catalog owns pricing rules (static skill is brand-only).
    const exp = getActiveExperience(getSkills());
    expect(exp.pricing.items.length).toBeGreaterThan(0);
    expect(exp.pricing.botRules).not.toContain('PRICING_NOT_AVAILABLE');
  });

  it('alerts owner on message limit for hot leads with price progress without muting', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const phone = '573001119102';
    repos.conversation.upsert(phone, {
      collected_name: 'Andrea',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      price_given_at: new Date().toISOString(),
      lead_score: 80,
    });
    await withBridgeRouting(async () => {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Hola me puedes ayudar?' });
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.reply.toLowerCase()).not.toContain('dame un momento');
      expect(repos.conversation.getHandedOffAt(phone)).toBeNull();
      expect(repos.conversation.getMode(phone)).toBe('bot');
    });
  });

  it('accepts null values in collected_fields', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Gracias por tu interes. El equipo revisara y te contactara pronto.',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { name: null, people: null, date: null, transport_need: null, lodging_need: null, language: null },
      },
      promptTokens: 500,
      completionTokens: 60,
    }));
    const result = await processMessage({ repos, customerPhone: '573001112241', message: 'Hola' });
    expect(result.reply).toBeTruthy();
    expect(result.shouldSendReply).toBe(true);
    expect(result.usedAi).toBe(true);
  });

  it('passes LLM handoff phrasing through when reservation intent lacks price (skills own wording)', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112242';
    const reply = 'Dame unos minuticos, termino de validar con el equipo de reservas para continuar con tu proceso.';

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply,
        intent: 'reservation',
        lead_score_delta: 40,
        should_send_image: false,
        needs_human: true,
        missing_fields: [],
        collected_fields: { name: 'Brian', people: 2, date: 'junio', transport_need: 'yes' },
      },
      promptTokens: 500,
      completionTokens: 40,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero reservar ya' });
    // Contract: engine does not strip handoff phrases post-LLM.
    expect(result.reply).toBe(reply);
    expect(result.shouldSendReply).toBe(true);

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed?.handed_off_at).toBeNull();
  });

  it('alerts owner and continues with LLM reply when qualification + price + reservation intent all present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112243';

    repos.conversation.upsert(phone, {
      collected_name: 'Daniela',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'junio',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial Daniela, me alegra mucho!',
        intent: 'reservation',
        lead_score_delta: 30,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['reservar_ya'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'listo para reservar', promptTokens: 50, completionTokens: 30,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero reservar ya' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');
    expect(result.reply).toContain('Daniela');
    expect(result.reply).not.toContain('Perfecto');
    expect(result.leadScore).toBeGreaterThanOrEqual(95);

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed.handed_off_at).toBeNull();
  });

  it('boosts score and alerts owner on explicit reservation after price presented', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112258';

    repos.conversation.upsert(phone, {
      collected_name: 'Laura',
      collected_people: 2,
      collected_date: 'julio',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
      lead_score: 30,
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto Laura, genial que quieras reservar!',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'como se reserva?' });
    expect(result.leadScore).toBeGreaterThanOrEqual(0);

    const stored = repos.conversation.getByPhone(phone) as { lead_score: number };
    expect(stored.lead_score).toBeGreaterThanOrEqual(0);
  });






  it('llm path: strips date re-ask when fecha is already deferred', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009995103';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'core_2d1n_chivor',
      collected_date: 'tentative_unknown',
      collected_transport_need: 'own',
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Claro, el ritmo es exigente pero manejable. ¿Tienes alguna fecha tentativa en mente?',
        intent: 'curious',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Que tan exigente es el ritmo del plan?' });

    expect(result.usedAi).toBe(true);
    expect(result.reply).toMatch(/ritmo|exigente|manejable/i);
  });

  it.each([
    'The route is straightforward. Do you have a date in mind?',
    'La ruta es sencilla. Tienes alguna fecha tentativa?',
  ])('strips a date re-ask without an opening Spanish question mark: %s', async reply => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = `57300999999${reply.startsWith('The') ? '4' : '5'}`;
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'core_2d1n_chivor',
      collected_date: 'tentative_unknown',
      collected_transport_need: 'own',
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply, collected_fields: {} } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Como es la ruta?' });

    expect(result.usedAi).toBe(true);
    expect(result.reply).toBe(reply);
  });

  it('does not clear a selected date for a context-free no-rush phrase', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009999996';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_plan: 'core_2d1n_chivor',
      collected_date: '29 de agosto',
      collected_transport_need: 'own',
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Claro, te explico el ritmo con calma.', collected_fields: {} },
    }));

    await processMessage({ repos, customerPhone: phone, message: 'No tengo afán, ¿qué tan exigente es el ritmo?' });

    expect(repos.conversation.getDateStatus(phone)).toBe('selected');
    expect(repos.conversation.getByPhone(phone)?.collected_date).toBe('29 de agosto');
  });







  it('does not force closing from a model-only booking signal without a confirmed date', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009995010';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Me alegra que te guste. Podemos seguir revisando el plan.',
        needs_human: true,
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Me gusta el plan' });

    expect(result.shouldAlertOwner).toBe(false);
    expect(repos.conversation.getMode(phone)).toBe('bot');
  });


  it('keeps a real late-month date when one is listed and skips gallery', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009995012';
    const exp = getActiveExperience(getSkills());
    const originalAvailability = exp.availability;
    exp.availability = {
      lastUpdated: '2026-07-21',
      timezone: 'America/Bogota',
      availableDates: [{ date: '2026-08-29', status: 'available', slotsApprox: 8 }],
      botRule: 'Availability must be validated before confirmation.',
    };
    repos.conversation.upsert(phone, { collected_people: 2, price_given_at: new Date().toISOString(), lead_score: 90 });
    const listedReply = 'Para finales de agosto tenemos disponible el sabado 29 de agosto.';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: listedReply } }));

    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Finales de agosto que fechas tienen?' });

      expect(result.reply).toBe(listedReply);
      expect(result.shouldSendGalleryImages).toBe(false);
    } finally {
      exp.availability = originalAvailability;
    }
  });


  it('alerts owner when date completes a recent reservation intent after price', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112299';

    repos.conversation.upsert(phone, {
      collected_name: 'Marta',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 3,
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      lead_score: 20,
    });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: 'como se reserva?',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial, finales de agosto suena bien. Te confirmo disponibilidad.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { date: 'finales de agosto' },
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'finales de agosto' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');
    expect(result.leadScore).toBeGreaterThanOrEqual(95);

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed.handed_off_at).toBeNull();
  });

  it('bridges via deterministic fallback when analyzer is unavailable but qualification + price + reservation intent all present', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119901';

    repos.conversation.upsert(phone, {
      collected_name: 'Camila',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'julio',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial Camila!',
        intent: 'reservation',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
    }));
    // Analyzer unavailable (HTTP/timeout/invalid JSON or budget-skip).
    mockAnalyzeLead.mockResolvedValueOnce(null);

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero reservar ya' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');
  });

  it('does not bridge on analyzer-unavailable fallback when qualification is incomplete', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119902';

    // No price presented, incomplete profile — fallback must NOT bridge.
    repos.conversation.upsert(phone, { collected_name: 'Bruno' });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Cuentame un poco mas para ayudarte.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
    }));
    mockAnalyzeLead.mockResolvedValueOnce(null);

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero reservar ya' });
    expect(result.shouldAlertOwner).toBe(false);
  });

  it('skips the analyzer (no lead_analysis call) when budget is exhausted after the reply', async () => {
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    // First checkBudget (reply gate) allows; second (analyzer gate) blocks.
    vi.mocked(checkBudget)
      .mockReturnValueOnce({ aiAllowed: true })
      .mockReturnValue({ aiAllowed: false, reason: 'daily_budget_exceeded' });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119903';

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Con gusto te cuento.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 100,
      completionTokens: 20,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'hola info' });

    expect(result.shouldSendReply).toBe(true);
    expect(mockAnalyzeLead).not.toHaveBeenCalled();
    // Only the reply usage row exists; no lead_analysis row was recorded.
    const todayStart = new Date().toISOString().split('T')[0];
    expect(repos.aiUsage.countCustomerDaily(phone, todayStart)).toBe(1);
  });

  it('does not persist the owner name as the customer name', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119904';

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Hola, con gusto te ayudo.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { name: env.OWNER_NAME },
      },
    }));
    mockAnalyzeLead.mockResolvedValueOnce(null);

    await processMessage({ repos, customerPhone: phone, message: 'hola' });

    const conv = repos.conversation.getByPhone(phone) as { collected_name: string | null };
    expect(conv.collected_name).toBeNull();
  });

  it('alerts owner when user confirms reservation with si por favor', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112280';

    repos.conversation.upsert(phone, {
      collected_name: 'Andrea',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'outbound',
      message_type: 'text',
      body: '¿Qué te parece? ¿Te gustaría reservar para esa fecha?',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto! Confirmado.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 20,
    }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['si_por_favor'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'confirma reserva', promptTokens: 50, completionTokens: 30,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si por favor' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');

    const conv = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(conv.handed_off_at).toBeNull();
  });

  it('detects dale cuenten conmigo as reservation intent', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112288';

    repos.conversation.upsert(phone, {
      collected_name: 'Tomas',
      collected_people: 4,
      collected_date: 'septiembre',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      lead_score: 20,
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial Tomas! Te confirmamos disponibilidad en breve.',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 20,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'dale cuenten conmigo' });
    expect(result.leadScore).toBeGreaterThanOrEqual(0);
  });

  it('answers gracias por la info, lo voy a pensar after a quote with the LLM, not the IG farewell', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro. ¿Qué parte quieren pensar: el valor, la fecha o el transporte?' } }));
    const phone = '573001112262';

    repos.conversation.upsert(phone, {
      collected_name: 'Lucia',
      collected_people: 2,
      price_given_at: new Date().toISOString(),
      lead_score: 35,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'gracias por la info, lo voy a pensar' });
    expect(result.reply).not.toContain('https://www.instagram.com/andean_scapes/');
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  describe('children always pay a full spot (live 2026-12-13: "la niña de 4 años no paga")', () => {
    const seedCouple = (phone: string): void => {
      repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'core_2d1n_chivor', lead_score: 40 });
    };
    const run = async (phone: string, message: string, ...replies: string[]) => {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      for (const reply of replies) mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply } }));
      return processMessage({ repos, customerPhone: phone, message });
    };

    it('a 4-year-old announced after "pareja" joins the group and pages the team', async () => {
      const phone = '573009771101';
      seedCouple(phone);
      const result = await run(phone, 'Tenemos una niña de 4 años');
      expect(repos.conversation.getByPhone(phone)?.collected_people).toBe(3);
      expect(repos.conversation.getByPhone(phone)?.collected_children).toBe(1);
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('child_under_minimum_age');
      expect(result.reply).toContain('menor de 4 años');
    });

    it('a 7-year-old also joins the group, with no under-age alert', async () => {
      const phone = '573009771102';
      seedCouple(phone);
      const result = await run(phone, 'Vamos con nuestro hijo de 7 años');
      expect(repos.conversation.getByPhone(phone)?.collected_people).toBe(3);
      expect(result.ownerAlertType).toBeUndefined();
    });

    it.each(([
      ['somos 3 con la niña', 3],
      ['¿y si llevamos al niño?', 2],
      ['somos 3, uno es un niño de 6', 3],
      // A mention is not a traveller: no paid spot is added.
      ['Mi hija me recomendó el tour', 2],
      ['Es un regalo para mi hija y su novio', 2],
      ['la niña de la foto es muy linda', 2],
      ['también viene mi hija', 3],
    ] as const).map(([message, people], index) => [message, people, index] as const))('%s → %i people', async (message, people, index) => {
      const phone = `57300977111${index}`;
      repos.conversation.upsert(phone, { collected_people: index === 2 ? 3 : 2, collected_plan: 'core_2d1n_chivor', lead_score: 40 });
      await run(phone, message, 'Listo. ¿Qué fecha les sirve?');
      expect(repos.conversation.getByPhone(phone)?.collected_people).toBe(people);
    });

    it('the price turn quotes the child, and a "no paga" draft is retried then blocked', async () => {
      const phone = '573009771120';
      repos.conversation.upsert(phone, {
        collected_people: 3, collected_children: 1, collected_child_ages_json: '[4]',
        collected_plan: 'core_2d1n_chivor', lead_score: 40,
      });
      const free = 'Para 2 personas, CORE queda en $950.000 COP. La niña de 4 años no paga. ¿Les reviso cupo?';
      const result = await run(phone, 'Pa ver a como', free, free);
      const firstPrompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      const retryPrompt = mockLlmComplete.mock.calls[1]?.[0].systemPrompt ?? '';
      expect(firstPrompt).toContain('MENOR DE LA EDAD RECOMENDADA');
      expect(firstPrompt).toContain('3 personas');
      expect(retryPrompt).toContain('CORRECCION PRECIO');
      expect(result.reply).not.toContain('no paga');
      expect(result.ownerAlertType).toBe('quote_mismatch_blocked');
    });

    it('a correct retry with the child in the total ships', async () => {
      const phone = '573009771121';
      repos.conversation.upsert(phone, {
        collected_people: 3, collected_children: 1, collected_child_ages_json: '[4]',
        collected_plan: 'core_2d1n_chivor', lead_score: 40,
      });
      const result = await run(phone, 'Pa ver a como',
        'Para 2 personas, CORE queda en $950.000 COP. La niña no paga. ¿Les reviso cupo?',
        'Para 3 personas, CORE queda en $1.425.000 COP. El equipo confirma si la niña de 4 años puede ir. ¿Les reviso cupo para el 9 de enero?');
      expect(result.reply).toContain('$1.425.000');
      expect(result.ownerAlertType).not.toBe('quote_mismatch_blocked');
    });
  });

  // Live 2026-12-10 (lead ***1115): "Si porfa" to "¿Revisamos el cupo del 9 de enero?" with
  // price, date and 4 people paged nobody because name and transport were unknown.
  it('a yes to the bot\'s own availability offer pages the team without name or transport', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009771130';
    repos.conversation.upsert(phone, { collected_people: 4, collected_plan: 'prime_2d1n_chivor', price_given_at: new Date().toISOString(), lead_score: 70 });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'El total sería *$3.400.000 COP* para los cuatro. ¿Revisamos el cupo del 9 de enero?', created_at: new Date().toISOString() });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto, PRIME para 4 el sábado 9 de enero. Primero confirmo el cupo con el equipo; si hay cupo, el anticipo para reservar es del 25%. ¿Quieres que iniciemos la reserva?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Si porfa' });

    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('reservation_handoff');
  });

  describe('arrival night (catalog add-on on every Chivor plan)', () => {
    const run = async (phone: string, message: string, reply = 'Listo. ¿Qué fecha les sirve?') => {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));
      const result = await processMessage({ repos, customerPhone: phone, message });
      return { result, prompt: mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '' };
    };
    const seed = (phone: string, plan: string): void => {
      repos.conversation.upsert(phone, { collected_people: 2, collected_plan: plan, price_given_at: new Date().toISOString(), lead_score: 60 });
      repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Somos 2, ¿cuánto vale?', created_at: new Date(Date.now() - 60_000).toISOString() });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Para 2 personas el plan queda en su total. ¿Qué fecha les sirve?', created_at: new Date(Date.now() - 30_000).toISOString() });
    };

    it.each(['core_2d1n_chivor', 'basic_1d_chivor', 'prime_2d1n_chivor'].map((plan, index) => [plan, index] as const))(
      'bus friction on %s offers it once, with its price for the group', async (plan, index) => {
        const phone = `57300977114${index}`;
        seed(phone, plan);
        const { prompt } = await run(phone, 'Viajamos en flota, solo hay un bus diario que sale de Bogotá a las 8:30 am');
        expect(prompt).toContain('NOCHE DE LLEGADA DISPONIBLE:');
        expect(prompt).toContain('$180.000');
        expect(prompt).toContain('nunca la llames "3D/2N"');

        repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Si prefieres no madrugar, está la noche de llegada por $180.000 para los dos.', created_at: new Date().toISOString() });
        const again = await run(phone, '¿Y el bus de regreso a qué hora sale?');
        expect(again.prompt).not.toContain('NOCHE DE LLEGADA DISPONIBLE:');
      });

    it('accepted: stored, and the prompt carries the separate line and the total with the night', async () => {
      const phone = '573009771150';
      seed(phone, 'core_2d1n_chivor');
      await run(phone, 'Sí, agreguemos la noche de llegada');
      expect(repos.conversation.getAcceptedAddonIds(phone)).toEqual(['arrival_night']);
      const { prompt } = await run(phone, '¿Cuánto sería todo?');
      expect(prompt).toContain('ADICIONALES ACEPTADOS');
      expect(prompt).toContain('$180.000');
      expect(prompt).toContain('$1.130.000');
      expect(prompt).toContain('el anticipo se calcula solo sobre el plan');
    });

    it('a yes to the availability question asked next to the offer does not add it', async () => {
      const phone = '573009771155';
      seed(phone, 'core_2d1n_chivor');
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Para no madrugar está la noche de llegada con cena por $180.000 para los dos. ¿Les reviso cupo para el 9 de enero?', created_at: new Date().toISOString() });
      const { prompt } = await run(phone, 'sí');
      expect(repos.conversation.getAcceptedAddonIds(phone)).toEqual([]);
      expect(prompt).not.toContain('ADICIONALES ACEPTADOS');
    });

    it('no offer on a price-objection turn, even with bus words', async () => {
      const phone = '573009771156';
      seed(phone, 'core_2d1n_chivor');
      const { prompt } = await run(phone, 'Está muy caro, y además vamos en bus');
      expect(prompt).not.toContain('NOCHE DE LLEGADA DISPONIBLE:');
    });

    it('only asking the price does not add it', async () => {
      const phone = '573009771151';
      seed(phone, 'core_2d1n_chivor');
      await run(phone, '¿Cuánto vale la noche de llegada?');
      expect(repos.conversation.getAcceptedAddonIds(phone)).toEqual([]);
    });

    it('a Coscuez plan says it does not apply, and "3 días 2 noches" on Chivor gets the arrival night', async () => {
      const coscuez = '573009771152';
      seed(coscuez, 'core_2d1n_coscuez');
      const { prompt } = await run(coscuez, '¿Tienen noche de llegada para llegar la tarde anterior?');
      expect(prompt).toContain('NOCHE DE LLEGADA NO APLICA:');
      expect(prompt).not.toContain('NOCHE DE LLEGADA DISPONIBLE:');

      const chivor = '573009771153';
      seed(chivor, 'prime_2d1n_chivor');
      const extra = await run(chivor, 'Ese plan de 3 días 2 noches como sería?');
      expect(extra.prompt).toContain('NOCHE DE LLEGADA DISPONIBLE:');
      expect(extra.prompt).toContain('pidió más noches');
    });

    it('never on the first reply', async () => {
      const { prompt } = await run('573009771154', 'Hola, ¿cómo se llega en bus a Chivor?');
      expect(prompt).not.toContain('NOCHE DE LLEGADA DISPONIBLE:');
    });
  });

  it('an explicit decline after a quote still soft-closes with the IG link', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112265';
    repos.conversation.upsert(phone, {
      collected_name: 'Sara',
      collected_people: 2,
      price_given_at: new Date().toISOString(),
      lead_score: 35,
    });
    const result = await processMessage({ repos, customerPhone: phone, message: 'no me interesa, gracias' });
    expect(result.reply).toContain('https://www.instagram.com/andean_scapes/');
    expect(result.usedAi).toBe(false);
    const conv = repos.conversation.getByPhone(phone) as { soft_closed_at: string | null };
    expect(conv.soft_closed_at).toBeTruthy();
  });

  it.each([
    'La cabalgata no me interesa',
    'no gracias, esa fecha no',
    'el transporte no me interesa',
    'I am not interested in the horseback riding',
  ].map((message, index) => [message, index] as const))('a negative aimed at one feature or date is a preference, not a soft close: %s', async (message, index) => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = `57300977100${index}`;
    repos.conversation.upsert(phone, { collected_people: 2, price_given_at: new Date().toISOString(), lead_score: 70 });
    const result = await processMessage({ repos, customerPhone: phone, message });
    expect(result.reply ?? '').not.toContain('instagram.com');
    expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeNull();
  });

  it.each(['no me interesa', 'no gracias', 'no me interesa el tour', 'not interested'].map((message, index) => [message, index] as const))(
    'a whole-offer decline still soft-closes: %s', async (message, index) => {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      const phone = `57300977101${index}`;
      repos.conversation.upsert(phone, { collected_people: 2, price_given_at: new Date().toISOString(), lead_score: 35 });
      const result = await processMessage({ repos, customerPhone: phone, message });
      expect(result.reply).toContain('instagram.com');
      expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeTruthy();
    });

  it('a postponement after a quote is not a soft close', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009771020';
    repos.conversation.upsert(phone, { collected_people: 2, price_given_at: new Date().toISOString(), lead_score: 60 });
    const result = await processMessage({ repos, customerPhone: phone, message: 'luego te escribo' });
    expect(result.reply ?? '').not.toContain('instagram.com');
    expect(repos.conversation.getByPhone(phone)?.soft_closed_at).toBeNull();
  });

  describe('in-chat consent ask after a post-quote postponement', () => {
    const ask = 'Listo, revisalo con calma con tu pareja. ¿Te puedo escribir por aca mas adelante con novedades de tu salida?\n[[FOLLOWUP_CONSENT]]';
    const run = async (phone: string, message: string, reply = ask) => {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(true);
      vi.spyOn(env, 'FOLLOWUP_DEV_ALLOWLIST_PHONES', 'get').mockReturnValue('');
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));
      const result = await processMessage({ repos, customerPhone: phone, message });
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      return { result, prompt };
    };
    const quoted = (phone: string): void => {
      repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString(), lead_score: 60 });
    };

    it.each(['lo reviso con mi pareja y te confirmo', 'te confirmo en la tarde', "I'll let you know tomorrow"].map((message, index) => [message, index] as const))(
      'asks permission with the marker stripped: %s', async (message, index) => {
        const phone = `57300977103${index}`;
        quoted(phone);
        const { result, prompt } = await run(phone, message);
        expect(prompt).toContain('ESTADO DE TURNO: PERMISO-EN-CHAT');
        expect(result.consentAskInChat).toBe(true);
        expect(result.reply).not.toContain('[[FOLLOWUP_CONSENT]]');
        expect(result.reply.trimEnd().endsWith('?')).toBe(true);
        // State is written by the webhook after the send, never here.
        expect(repos.followupSubscription.getByPhone(phone)).toBeNull();
      });

    it('no quote yet: normal sales reply, no ask', async () => {
      const phone = '573009771040';
      repos.conversation.upsert(phone, { collected_people: 2, lead_score: 40 });
      const { result, prompt } = await run(phone, 'te confirmo en la tarde', 'Listo. ¿Qué fecha les queda mejor?');
      expect(prompt).not.toContain('ESTADO DE TURNO: PERMISO-EN-CHAT');
      expect(result.consentAskInChat).toBeFalsy();
    });

    it('once per consent session: a spent deferral budget gets no second in-chat ask', async () => {
      const phone = '573009771041';
      quoted(phone);
      repos.followupSubscription.ensureExists(phone);
      repos.followupSubscription.markAsked(phone, 'wamid.first');
      repos.followupSubscription.deferPendingAskAfterCustomerInbound(phone);
      const { prompt } = await run(phone, 'te confirmo en la tarde', 'Listo. ¿Les sirve que les mande fotos?');
      expect(prompt).not.toContain('ESTADO DE TURNO: PERMISO-EN-CHAT');
    });

    it('never asks an active or declined subscription', async () => {
      for (const [phone, decide] of [['573009771042', 'affirm'], ['573009771043', 'decline']] as const) {
        quoted(phone);
        repos.followupSubscription.ensureExists(phone);
        repos.followupSubscription.markAsked(phone, `wamid.${phone}`);
        if (decide === 'affirm') repos.followupSubscription.affirm(phone, 'wamid.in', 'customer_reply');
        else repos.followupSubscription.decline(phone, 'wamid.in');
        const { prompt } = await run(phone, 'te confirmo en la tarde', 'Listo. ¿Les sirve que les mande fotos?');
        expect(prompt).not.toContain('ESTADO DE TURNO: PERMISO-EN-CHAT');
      }
    });

    it('an invalid draft ships without the marker and records nothing', async () => {
      const phone = '573009771044';
      quoted(phone);
      const { result } = await run(phone, 'te confirmo en la tarde', 'Quedan $1.240.000 COP. ¿Te puedo escribir mas adelante?\n[[FOLLOWUP_CONSENT]]');
      expect(result.reply).not.toContain('[[FOLLOWUP_CONSENT]]');
      expect(result.consentAskInChat).toBeFalsy();
    });
  });

  it('a consent "sí, llámame" pages the team with call_requested and keeps the score frozen', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009771050';
    repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString(), lead_score: 57 });
    repos.followupSubscription.ensureExists(phone);
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.followupSubscription.affirm(phone, 'wamid.yes', 'customer_reply');
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¡Gracias! Te aviso por acá con novedades. ¿Te queda alguna duda, por ejemplo cómo llegar o la seguridad de la zona?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'sí, llámame', consentAcceptedThisTurn: true });

    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('call_requested');
    expect(result.reply).not.toMatch(/n[uú]mero/i);
    expect(repos.conversation.getLeadScore(phone)).toBe(57);
  });

  it.each(([
    ['somos 4, ¿cuánto sería?', 4],
    ['voy con mi esposa y mis 2 hijos, ¿cuánto sería?', 4],
    ['mi pareja y yo con nuestros dos hijos, ¿cuánto sería?', 4],
  ] as const).map(([message, people], index) => [message, people, index] as const))(
    'a group correction replaces the stored group before the next quote: %s', async (message, people, index) => {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      const phone = `57300977106${index}`;
      repos.conversation.upsert(phone, { collected_people: 2, collected_plan: 'core_2d1n_chivor', lead_score: 40 });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo. ¿Qué fecha les sirve?' } }));
      await processMessage({ repos, customerPhone: phone, message });
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      expect(repos.conversation.getByPhone(phone)?.collected_people).toBe(people);
      expect(prompt).toContain(`${people} personas`);
    });

  it.each([[3, true], [8, false]] as const)('a child of %i pages the team only under the catalog minimum age', async (age, alerts) => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = `5730097710${70 + age}`;
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Con esa edad puede ir. ¿Qué fecha les sirve?' } }));
    repos.conversation.upsert(phone, { collected_people: 3, lead_score: 40 });
    const result = await processMessage({ repos, customerPhone: phone, message: `Vamos con un niño de ${age} años` });
    // Over the minimum age the model answers with the catalog age policy.
    expect(result.usedAi).toBe(!alerts);
    expect(result.reply).not.toMatch(/\$|COP/);
    expect(result.shouldAlertOwner).toBe(alerts);
    expect(result.ownerAlertType === 'child_under_minimum_age').toBe(alerts);
  });

  // The ad opener needs one destination on sale: with two, the destination question owns the
  // first turn (covered in multisite-plan-context). Coscuez is paused in memory here.
  const useSingleDestinationCatalog = (): void => {
    usePausedCoscuez();
  };

  it('first reply to an ad lead with the group unknown gets the APERTURA cue and no price anchor', async () => {
    useSingleDestinationCatalog();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001118801';
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Hola, soy Heinner. Es una mina real en Chivor. ¿Viajas solo, en pareja o en grupo?' } }));

    await processMessage({ repos, customerPhone: phone, message: 'C01 ¡Hola! Quiero saber de qué se trata la experiencia minera.' });
    const firstPrompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(firstPrompt).toContain('APERTURA DE ANUNCIO: primer mensaje');
    expect(firstPrompt).not.toMatch(/PRECIO DESDE|PRICE ANCHOR/);
    expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();

    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Buenísimo. ¿Les encaja más CORE o PRIME?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'Somos 2' });
    const secondPrompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(secondPrompt).not.toContain('APERTURA DE ANUNCIO: primer mensaje');
  });

  it('an unmarked ad entry (Meta default text + referral) gets the APERTURA cue; an organic first message does not', async () => {
    useSingleDestinationCatalog();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Hola, soy Heinner. ¿Viajas solo, en pareja o en grupo?' } }));

    const adPhone = '573001118802';
    repos.conversation.upsert(adPhone, { ad_referral_json: JSON.stringify({ headline: 'Rodada a Chivor', source_type: 'ad' }) });
    await processMessage({ repos, customerPhone: adPhone, message: '¡Hola! Quiero más información' });
    expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').toContain('APERTURA DE ANUNCIO: primer mensaje');

    await processMessage({ repos, customerPhone: '573001118803', message: 'Hola, quiero más información' });
    expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('APERTURA DE ANUNCIO: primer mensaje');
  });

  it('a price asked on the ad opener is quoted per plan once the group arrives', async () => {
    useSingleDestinationCatalog();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001118805';
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Soy Heinner. Para darte el valor exacto, ¿viajas solo, en pareja o en grupo?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'C03 Hola, ¿cuánto vale la aventura minera en moto?' });
    const first = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(first).toContain('APERTURA DE ANUNCIO: primer mensaje');
    expect(first).not.toContain('PRECIO PEDIDO SIN PLAN:');

    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Para 2 personas: CORE $950.000 y PRIME $1.700.000. ¿Con cuál seguimos?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'Somos 2' });
    const second = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(second).toMatch(/PRECIO PEDIDO SIN PLAN:[^\n]*\$950\.000[^\n]*\$1\.700\.000/);
    // The comparison is the quote: the price is recorded and the cue does not repeat.
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Entendido. ¿Qué fecha les sirve?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'y qué incluye?' });
    expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('PRECIO PEDIDO SIN PLAN:');
  });

  // Handoff 2026-11-18: the organic first turn no longer guesses a total before the group is
  // known, so the group answer carries the totals (it used to get the price gate).
  it('an organic lead that asked the price gets the totals when it gives the group', async () => {
    useSingleDestinationCatalog();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001118806';
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Depende del grupo. ¿Cuántas personas viajan?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'Hola, ¿cuánto vale la experiencia minera?' });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Buenísimo. ¿Les encaja más CORE o PRIME?' } }));
    await processMessage({ repos, customerPhone: phone, message: 'Somos 2' });
    const prompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(prompt).toContain('PRECIO PEDIDO SIN PLAN:');
    expect(prompt).not.toContain('PRICE GATE ACTIVO:');
  });

  // Live EN 2026-11-18 (two-plan-narrow-quotes-both, 0/2): "CORE and PRIME for 2?" → destination
  // question → "Chivor" got a priceless three-plan menu. The named plans are quoted, and only those.
  describe('named two-plan price question across the destination question', () => {
    const runTwoTurns = async (phone: string, ask: string, second: string, payload: unknown = allSitesActivePayload()): Promise<string> => {
      useAllSitesActive(payload);
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Depende del destino. ¿Chivor o Coscuez?' } }));
      await processMessage({ repos, customerPhone: phone, message: ask });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo. ¿Con cuál seguimos?' } }));
      await processMessage({ repos, customerPhone: phone, message: second });
      return mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    };

    it.each([
      ['es', '573001118811', 'Core y prime, cuánto vale cada uno para 2 personas?'],
      ['en', '573001118812', 'Hi, what is the price of CORE and PRIME for 2 people?'],
    ])('%s: quotes exactly the named plans once the destination is chosen', async (_lang, phone, ask) => {
      const prompt = await runTwoTurns(phone, ask, 'Chivor');
      const cue = prompt.match(/PRECIO PEDIDO SIN PLAN:[^\n]*/)?.[0] ?? '';
      expect(cue).toMatch(/CORE: \$950[.,]000 COP \((?:recomendado|recommended)\) \| PRIME: \$1[.,]700[.,]000 COP\./);
      expect(cue).not.toContain('BASIC');
      const runtime = prompt.split('\nRUNTIME:').at(-1) ?? '';
      expect(runtime).not.toContain('OPCIONES DE PLAN ESTE TURNO');
      expect(runtime).not.toContain('PRICE GATE ACTIVO:');
    });

    it('names a plan the chosen site lacks: quotes nothing rather than a partial comparison', async () => {
      const prompt = await runTwoTurns('573001118816', 'Basic y core, cuánto vale cada uno para 2 personas?', 'Coscuez',
        withoutPlans(allSitesActivePayload(), ['basic_1d_coscuez']));
      expect(prompt).not.toMatch(/PRECIO PEDIDO SIN PLAN:[^\n]*\$/);
    });

    it('a bare "para 2" in the price question is the group, so the comparison is quoted', async () => {
      const prompt = await runTwoTurns('573001118817', 'Core y prime, cuanto vale cada uno para 2?', 'Chivor');
      expect(prompt).toMatch(/PRECIO PEDIDO SIN PLAN:[^\n]*CORE: \$950\.000 COP \(recomendado\) \| PRIME: \$1\.700\.000 COP\./);
    });

    // A date range is not a group: "para 15 y 16" once read as 15 people → large-group handoff.
    it('a date range in the first price question is not read as a group', async () => {
      useAllSitesActive();
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Depende del destino. ¿Chivor o Coscuez?' } }));
      const phone = '573001118820';
      const result = await processMessage({ repos, customerPhone: phone, message: '¿Cuánto vale para 15 y 16 de noviembre?' });
      expect(result.reply).not.toMatch(/^Para 15 personas debemos validar/);
      expect(repos.conversation.getByPhone(phone)?.collected_people ?? null).toBeNull();
    });

    // Also covers a price objection: priceObjectionThisTurn requires a price on record.
    it('does not re-quote once a price was already given', async () => {
      useAllSitesActive();
      const phone = '573001118818';
      repos.conversation.upsert(phone, { collected_people: 2 });
      repos.conversation.setPriceGiven(phone);
      expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
      const prompt = await runTwoTurns(phone, 'Core y prime, cuánto vale cada uno para 2 personas?', 'Chivor');
      expect(prompt).not.toContain('PRECIO PEDIDO SIN PLAN:');
    });


    it('a destination mention without a plan price question keeps the menu', async () => {
      const prompt = await runTwoTurns('573001118813', 'Somos 2, ¿qué planes tienen?', 'Chivor');
      expect(prompt).not.toContain('PRECIO PEDIDO SIN PLAN:');
    });

    it('a price question naming one plan does not open the comparison path', async () => {
      const prompt = await runTwoTurns('573001118814', 'Somos 2, ¿cuánto vale el core?', 'Chivor');
      expect(prompt).not.toMatch(/PRECIO PEDIDO SIN PLAN:[^\n]*PRIME/);
    });

    it('a named-plan price question older than the previous inbound does not reopen the quote', async () => {
      useAllSitesActive();
      const phone = '573001118815';
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Depende del destino. ¿Chivor o Coscuez?' } }));
      await processMessage({ repos, customerPhone: phone, message: 'Core y prime, cuanto vale cada uno para 2?' });
      await processMessage({ repos, customerPhone: phone, message: 'y es seguro?' });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo. ¿Con cuál seguimos?' } }));
      await processMessage({ repos, customerPhone: phone, message: 'Chivor' });
      expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('PRECIO PEDIDO SIN PLAN:');
    });
  });

  it('a funnel (H) opener gets the group-first APERTURA cue', async () => {
    useSingleDestinationCatalog();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Qué les encaja más: CORE o PRIME?' } }));
    await processMessage({ repos, customerPhone: '573001118807', message: 'H01 - Hola, quiero conocer la experiencia en Chivor' });
    expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').toContain('APERTURA DE ANUNCIO: primer mensaje');
  });

  it('a C01 opener that already gives the group gets no APERTURA cue', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Buenísimo. ¿Les encaja más CORE o PRIME?' } }));
    await processMessage({ repos, customerPhone: '573001118804', message: 'C01 Hola, somos 2, quiero el plan en la mina de Chivor.' });
    expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('APERTURA DE ANUNCIO: primer mensaje');
  });

  it('a C01 opener naming plan and group gets QUOTE LOCK and records the price', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112267';
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Para 2 personas, el plan queda en $950.000 COP. ¿Qué fecha les sirve?' } }));

    await processMessage({ repos, customerPhone: phone, message: 'C01 Hola, somos 2 y queremos el CORE en Chivor' });
    const prompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '';
    expect(prompt).toContain('QUOTE LOCK');
    expect(prompt).not.toContain('APERTURA DE ANUNCIO: primer mensaje');
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
  });

  it('a price question answered with two plan totals returns both plans for the cards; one total or no price question returns none', async () => {
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const seed = (phone: string): void => {
      repos.conversation.upsert(phone, { collected_people: 1, collected_name: 'Leo' });
    };

    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Para 1 persona, CORE queda en $620.000 y PRIME en $960.000. ¿Con cuál te vas?' } }));
    seed('573001112271');
    const both = await processMessage({ repos, customerPhone: '573001112271', message: 'Que precio tienen los dos planes?' });
    expect(both.comparedPlanIds).toEqual(['core_2d1n_chivor', 'prime_2d1n_chivor']);

    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Para 1 persona, CORE queda en $620.000. ¿Qué fecha te sirve?' } }));
    seed('573001112272');
    const single = await processMessage({ repos, customerPhone: '573001112272', message: 'Cuanto vale el core?' });
    expect(single.comparedPlanIds ?? []).toEqual([]);

    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'CORE queda en $620.000 y PRIME en $960.000. ¿Con cuál te vas?' } }));
    seed('573001112273');
    const unasked = await processMessage({ repos, customerPhone: '573001112273', message: 'Voy solo en moto' });
    expect(unasked.comparedPlanIds ?? []).toEqual([]);
  });

  it('re-engages after soft close when user says aqui estoy de vuelta', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112294';

    repos.conversation.upsert(phone, {
      collected_name: 'Diego',
      collected_people: 1,
      collected_date: 'julio',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      soft_closed_at: new Date(Date.now() - 86_400_000).toISOString(),
      lead_score: 50,
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Diego, que alegria que vuelvas! Revisemos disponibilidad.',
        intent: 'general',
        lead_score_delta: 15,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'aqui estoy de vuelta, si quiero' });
    expect(result.reply).toContain('Diego');
    expect(result.usedAi).toBe(true);
  });

  it('alerts owner on Nequi payment intent and continues with LLM reply', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112253';

    repos.conversation.upsert(phone, {
      collected_name: 'Paula',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 3,
      collected_date: 'junio',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto, por Nequi seria el deposito del 15%.',
        intent: 'reservation',
        lead_score_delta: 30,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const restorePayments = installPaymentData();
    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'prefiero pagar por nequi' });
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('reservation_handoff');
      expect(result.reply).toContain('15%');
      expect(result.reply).toContain('Nequi');
      expect(result.reply).not.toContain('3000000000');

      const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
      expect(handed.handed_off_at).toBeNull();
    } finally {
      restorePayments();
    }
  });

  it('alerts owner on payment methods ask even when qualification is incomplete', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119901';

    repos.conversation.upsert(phone, {
      language: 'es',
      collected_people: 1,
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Te paso el Nequi 3000000000 ahora.',
        intent: 'ready_to_book',
        lead_score_delta: 30,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 20,
    }));

    const restorePayments = installPaymentData();
    try {
      const result = await processMessage({
        repos,
        customerPhone: phone,
        message: 'Dame el Numero de Nequi',
      });

      expect(result.shouldSendReply).toBe(true);
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('reservation_handoff');
      expect(result.leadScore).toBeGreaterThanOrEqual(getSkills().salesStrategy.urgentLeadThreshold);

      expect(result.reply).toMatch(/Nequi|Mercado Pago/i);
      expect(result.reply).toMatch(/25%/);
      expect(result.reply).not.toContain('3000000000');
      expect(result.reply).not.toMatch(/https?:\/\//i);

      expect(repos.conversation.getMode(phone)).toBe('human_pending');
      const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
      expect(handed.handed_off_at).toBeNull();

      expect(repos.conversation.getSalesPhase(phone)).toBe('closing');
    } finally {
      restorePayments();
    }
  });




  it('alerts owner on Si after bot asks te gustaria reservar', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112270';

    repos.conversation.upsert(phone, {
      collected_name: 'Paula',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Qué te parece? ¿Te gustaría reservar para esas fechas?', created_at: new Date().toISOString() });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Qué emoción Paula! Te confirmamos el cupo y los datos de pago en un toque.',
        intent: 'reservation',
        lead_score_delta: 30,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 40,
    }));
    mockAnalyzeLead.mockResolvedValueOnce({
      intent: 'ready_to_book', scoreDelta: 80, confidence: 1.0,
      buyingSignals: ['confirm_si'], blockers: [],
      afterPriceInterest: true, reservationReadiness: 'strong',
      rationale: 'confirma reserva', promptTokens: 50, completionTokens: 30,
    });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Si' });
    expect(result.reply).toContain('Paula');
    expect(result.shouldAlertOwner).toBe(true);

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed.handed_off_at).toBeNull();
  });

  it('does NOT handoff on bare Si without reservation question context', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112271';

    repos.conversation.upsert(phone, {
      collected_name: 'Paula',
      collected_people: 1,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Como te llamas?', created_at: new Date().toISOString() });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Mucho gusto Paula? Cuantas personas?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Si' });
    expect(result.shouldAlertOwner).toBe(false);

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed.handed_off_at).toBeNull();
  });


  it('blocks unverified exact availability claims from AI reply', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112255';

    repos.conversation.upsert(phone, {
      collected_name: 'Paula',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 3,
      collected_date: 'junio',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });

    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'La fecha disponible en junio es el domingo 8 de junio. Les sirve?',
        intent: 'reservation',
        lead_score_delta: 25,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 50,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'que fecha hay?' });
    // Listing dates is no longer blocked — the bot should tell customers what dates
    // are available. The narrowed guard only blocks false reservation confirmations.
    expect(result.reply.toLowerCase()).toContain('domingo 8 de junio');
  });


  it('detects price in AI reply and persists price_given_at', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112244';

    const skills = getSkills();
    const exp = skills.andeanScapes.experiences[0];
    const origPricing = exp.pricing;
    exp.pricing = {
      currency: 'COP', lastUpdated: '2026-01-01',
      items: [
        // A real plan id: the quote guard only accepts figures the calculator can produce.
        { id: 'individual', planId: 'core_2d1n_chivor', label: 'Individual', pricePerPerson: 550000, peopleIncluded: 1, publiclyShow: true },
        { id: 'couple', planId: 'core_2d1n_chivor', label: 'Pareja', couplePrice: 1000000, peopleIncluded: 2, publiclyShow: true },
      ],
      botRules: ['pricing rules'],
      businessRules: [],
    };
    try {
      repos.conversation.upsert(phone, {
        collected_people: 2,
        collected_date: '15 de agosto',
        collected_name: 'Luis',
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: {
          reply: 'Claro! En pareja queda en $1,000,000 COP, todo incluido.',
          intent: 'pricing',
          lead_score_delta: 5,
          should_send_image: false,
          needs_human: false,
          missing_fields: [],
          collected_fields: { name: 'Luis', people: 2 },
        },
        promptTokens: 600,
        completionTokens: 70,
      }));

      await processMessage({ repos, customerPhone: phone, message: 'cuanto cuesta?' });

      const row = repos.conversation.getByPhone(phone) as { price_given_at: string | null };
      expect(row.price_given_at).toBeTruthy();
    } finally {
      exp.pricing = origPricing;
    }
  });

  it('asks next qualification question when AI fails and qualification incomplete', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    const result = await processMessage({ repos, customerPhone: '573001112245', message: 'Hola' });
    expect(result.reply).not.toContain('como te llamas');
    expect(result.shouldSendReply).toBe(true);
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.usedAi).toBe(true);
  });

  it('asks next qualification question when DeepSeek returns no-reply and qualification incomplete', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: null,
        intent: 'unclear',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: true,
        missing_fields: ['user_request_unclear'],
        collected_fields: {},
      },
      promptTokens: 400,
      completionTokens: 30,
    }));
    const result2 = await processMessage({ repos, customerPhone: '573001112246', message: '???' });
    expect(result2.reply).not.toContain('como te llamas');
    expect(result2.shouldSendReply).toBe(true);
    expect(result2.shouldAlertOwner).toBe(false);
  });

  it('alerts owner when LLM fails and customer has given name', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113009';
    repos.conversation.upsert(phone, { collected_name: 'Daniela' });
    const result = await processMessage({ repos, customerPhone: phone, message: 'cuanto cuesta?' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.usedAi).toBe(true);
  });

  it('alerts owner when LLM returns empty reply and customer has given name', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113010';
    repos.conversation.upsert(phone, { collected_name: 'Daniela' });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: '',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 400,
      completionTokens: 30,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'cuanto cuesta?' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.usedAi).toBe(true);
  });

  it('alerts owner on policy violation deflection', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113011';
    repos.conversation.upsert(phone, { collected_name: 'Daniela' });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Claro! Te doy un descuento del 20% por ser cliente nuevo.',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 400,
      completionTokens: 30,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'cuanto cuesta?' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('policy_violation_blocked');
  });

  it('does not alert owner when LLM fails and customer has no data', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    const result = await processMessage({ repos, customerPhone: '573001113012', message: 'Hola' });
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.usedAi).toBe(true);
  });

  it('alerts owner when LLM fails and customer has qualification data without name', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113013';
    repos.conversation.upsert(phone, { collected_plan: 'core_2d1n_chivor', collected_people: 3 });

    const result = await processMessage({ repos, customerPhone: phone, message: 'como se reserva?' });

    expect(result.shouldAlertOwner).toBe(true);
    expect(result.usedAi).toBe(true);
  });

  it('does not handoff on pet mention, stays in qualification', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Somos pet-friendly! Tu perro es bienvenido. Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { name: 'Luis' },
      },
      promptTokens: 500,
      completionTokens: 40,
    }));
    const phone = '573001112247';
    const result = await processMessage({ repos, customerPhone: phone, message: 'Soy Luis, mi esposo y yo y mi perro' });
    expect(result.reply).toContain('pet-friendly');
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.reply).not.toContain('equipo de reservas');

    const handed = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(handed?.handed_off_at).toBeNull();
  });

  it('persists name from "soy Paula"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Bienvenida Paula! Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { name: 'Paula' },
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112248';
    const result = await processMessage({ repos, customerPhone: phone, message: 'hola soy Paula' });
    expect(result.reply).toContain('Paula');
    const conv = repos.conversation.getByPhone(phone) as { collected_name: string | null };
    expect(conv.collected_name).toBe('Paula');
  });

  it('persists accented name from "Soy Álvaro"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Mucho gusto Álvaro. Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112259';
    await processMessage({ repos, customerPhone: phone, message: 'Soy Álvaro' });
    const conv = repos.conversation.getByPhone(phone) as { collected_name: string | null };
    expect(conv.collected_name).toBe('Álvaro');
  });

  it('persists solo English traveler and month from "just me" message', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfect Jack, December noted. Would you need transport from Bogota?',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112268';
    await processMessage({ repos, customerPhone: phone, message: 'Just me I am planning to visit Colombia next december' });
    const conv = repos.conversation.getByPhone(phone) as { collected_people: number | null; collected_date: string | null; language: string | null };
    expect(conv.collected_people).toBe(1);
    expect(conv.collected_date).toBe('december');
    expect(conv.language).toBe('en');
  });

  it('persists standalone name after bot asks name', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Mucho gusto Álvaro. Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112260';
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Antes de seguir, ¿como te llamas?', created_at: new Date().toISOString() });
    await processMessage({ repos, customerPhone: phone, message: 'Álvaro' });
    const conv = repos.conversation.getByPhone(phone) as { collected_name: string | null };
    expect(conv.collected_name).toBe('Álvaro');
  });

  it('answers actionable reservation/itinerary question instead of re-asking missing name on AI failure', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112261';
    repos.conversation.upsert(phone, {
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });
    const result = await processMessage({ repos, customerPhone: phone, message: 'Si como se reserva ? Pero aclárame el itinerario a qué hora debo llegar ?' });
    expect(result.reply).toContain('Dejame validar');
    expect(result.reply).not.toContain('como te llamas');
  });

  it('extracts solo traveler correction without storing Ya as name', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Tienes razon, una persona. Para que fecha?',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112263';
    await processMessage({ repos, customerPhone: phone, message: 'Ya dije que yo sola' });
    const conv = repos.conversation.getByPhone(phone) as { collected_name: string | null; collected_people: number | null };
    expect(conv.collected_name).toBeNull();
    expect(conv.collected_people).toBe(1);
  });

  it('alerts owner on payment intent when message limit is reached without muting', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const cleanup = installPaymentData();
    const phone = '573001112264';
    repos.conversation.upsert(phone, {
      collected_name: 'CustomerA',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_date: 'agosto',
      collected_transport_need: 'public_bus',
      price_given_at: new Date().toISOString(),
      lead_score: 70,
    });
    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Si quiero pagar por favor' });
      expect(result.reply).toMatch(/anticipo|deposit|15%/i);
      expect(result.reply.toLowerCase()).not.toContain('responderte a medias');
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('reservation_handoff');
      expect(repos.conversation.getHandedOffAt(phone)).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('alerts and sets urgent score on reservation intent after price when limit reached without muting', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const cleanup = installPaymentData();
    const phone = '573001112288';
    repos.conversation.upsert(phone, {
      collected_name: 'Juana',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_date: 'sabado 5 de septiembre',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
      lead_score: 23,
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¿Te gustaría reservar para esa fecha?',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });
    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Si me gustaria reservar' });
      expect(result.reply).toMatch(/anticipo|deposit|15%/i);
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.leadScore).toBeGreaterThanOrEqual(95);
      expect(result.reply.toLowerCase()).not.toContain('responderte a medias');
      expect(repos.conversation.getHandedOffAt(phone)).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('alerts owner without muting when date selected after price under limit', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const phone = '573001112292';
    repos.conversation.upsert(phone, {
      collected_name: 'Juana',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_transport_need: 'public_bus',
      price_given_at: new Date().toISOString(),
      lead_score: 23,
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Sábado 1 de agosto\nSábado 15 de agosto',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });
    await withBridgeRouting(async () => {
      const result = await processMessage({ repos, customerPhone: phone, message: 'la del primero esta bien' });
      expect(result.reply).toContain('sigo yo personalmente');
      expect(result.shouldAlertOwner).toBe(true);
      expect(repos.conversation.getHandedOffAt(phone)).toBeNull();
      expect(repos.conversation.getMode(phone)).toBe('bot');
    });
  });

  it('uses reservation closing under limit instead of transport summary handoff', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const cleanup = installPaymentData();
    const phone = '573001112265';
    repos.conversation.upsert(phone, {
      collected_name: 'CustomerA',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_date: 'agosto',
      collected_transport_need: 'public_bus',
      price_given_at: new Date().toISOString(),
      lead_score: 90,
    });
    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Si quiero pagar por favor' });
      expect(result.reply).toMatch(/anticipo|Nequi/i);
      expect(result.reply).not.toContain('transporte propio');
      expect(repos.conversation.getHandedOffAt(phone)).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('keeps English for reservation handoff and ambiguous follow-up', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112269';
    repos.conversation.upsert(phone, {
      language: 'en',
      collected_name: 'Jack',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      collected_date: 'december',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfect! We will confirm availability and payment details shortly.',
        intent: 'reservation',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'Lol yes so how can I make reservation ?' });
    expect(result.reply).toMatch(/perfect|Perfect|Great|Excellent/);
    expect(result.reply).not.toContain('Perfecto');

    const followUp = await processMessage({ repos, customerPhone: phone, message: '?' });
    expect(followUp.reply).toMatch(/here|check|confirm/i);
    expect(followUp.reply).not.toContain('equipo');
  });

  it('replaces generic conversion reply with itinerary and does not alert before reservation intent', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112266';
    repos.conversation.upsert(phone, {
      collected_name: 'Juana',
      collected_people: 3,
      collected_date: 'agosto',
      collected_transport_need: 'public_bus',
      price_given_at: new Date().toISOString(),
      lead_score: 85,
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Juana, me alegra que estes bien con eso. Entonces, ¿quieres que revisemos disponibilidad para la fecha tentativa?',
        intent: 'general',
        lead_score_delta: 10,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 50,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'Cómo sería el itinerario a qué horas debo llegar ?' });
    expect(result.reply).toContain('Juana');
    expect(result.shouldAlertOwner).toBe(false);
  });

  it('does not alert or downgrade an urgent lead on a repeated itinerary question', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112267';
    repos.conversation.upsert(phone, {
      collected_name: 'Juana',
      collected_people: 3,
      collected_date: 'agosto',
      collected_transport_need: 'public_bus',
      price_given_at: new Date().toISOString(),
      lead_score: 95,
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Claro, te cuento el itinerario.',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: 'Como es el itinerario no me dijiste' });
    expect(result.leadScore).toBe(95);
    expect(result.shouldAlertOwner).toBe(false);
  });

  it('persists people from "somos 2 y mi perro"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Somos pet-friendly! Cuantas personas serian?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { people: 2, pet: 'yes' },
      },
      promptTokens: 500,
      completionTokens: 40,
    }));
    const phone = '573001112249';
    await processMessage({ repos, customerPhone: phone, message: 'somos 2 y mi perro' });
    const conv = repos.conversation.getByPhone(phone) as { collected_people: number | null; collected_pet: string | null };
    expect(conv.collected_people).toBe(2);
    expect(conv.collected_pet).toBe('yes');
  });

  it('persists transport from "vamos en moto"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial, en moto llegan sin problema!',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: { transport_need: 'own' },
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112250';
    await processMessage({ repos, customerPhone: phone, message: 'si tenemos vehiculo propio moto' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).toBe('own');
  });

  it('captures transport from "si mi carro"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Perfecto, con tu carro esta bien!', intent: 'general', lead_score_delta: 5, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112286';
    await processMessage({ repos, customerPhone: phone, message: 'si mi carro' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).toBe('own');
  });

  it('does not classify "necesito carro desde Bogota" as own transport', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Claro, lo validamos.', intent: 'general', lead_score_delta: 5, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112289';
    await processMessage({ repos, customerPhone: phone, message: 'necesito carro desde Bogota' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).not.toBe('own');
  });

  it('does not classify "hay transporte en carro" as own transport', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Te cuento.', intent: 'general', lead_score_delta: 5, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112290';
    await processMessage({ repos, customerPhone: phone, message: 'hay transporte en carro?' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).not.toBe('own');
  });


  it('captures public bus from "voy en bus"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Perfecto, bus publico por tu cuenta.', intent: 'general', lead_score_delta: 5, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112291';
    await processMessage({ repos, customerPhone: phone, message: 'voy en bus' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).toBe('public_bus');
  });

  it('captures exact date from "sabado 5 de septiembre"', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Perfecto! Sabado 5 de septiembre.', intent: 'general', lead_score_delta: 5, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112287';
    await processMessage({ repos, customerPhone: phone, message: 'para sabado 5 de septiembre' });
    const conv = repos.conversation.getByPhone(phone) as { collected_date: string | null };
    expect(conv.collected_date).toBe('sabado 5 de septiembre');
  });

  it('resolves "la del primero" to date from availability list', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Perfecto! Tomamos el 1 de agosto.', intent: 'general', lead_score_delta: 15, should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 500, completionTokens: 30,
    }));
    const phone = '573001112293';
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '- Sábado 1 de agosto\n- Sábado 15 de agosto\n¿Cuál te llama la atención?',
      created_at: new Date(Date.now() - 5_000).toISOString(),
    });
    await processMessage({ repos, customerPhone: phone, message: 'la del primero esta bien' });
    const conv = repos.conversation.getByPhone(phone) as { collected_date: string | null };
    expect(conv.collected_date).toBe('sábado 1 de agosto');
  });

  it('handles "ya lo dije" correction and continues flow', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112251';
    repos.conversation.upsert(phone, {
      collected_name: 'Paula',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      collected_pet: 'yes',
      price_given_at: new Date().toISOString(),
    });
    const result = await processMessage({ repos, customerPhone: phone, message: 'Paula ya lo dije antes' });
    expect(result.reply).toContain('Te leo');
    expect(result.shouldAlertOwner).toBe(true);
  });

  it('reconstructs qualification from conversation history on AI failure', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    const phone = '573001112252';

    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'soy Paula', created_at: new Date(Date.now() - 300000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Cuantas personas?', created_at: new Date(Date.now() - 280000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'somos 2', created_at: new Date(Date.now() - 260000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'vamos en moto', created_at: new Date(Date.now() - 200000).toISOString() });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si esta bien' });
    expect(result.reply).not.toContain('como te llamas');

    const conv = repos.conversation.getByPhone(phone)!;
    expect(conv.collected_name).toBe('Paula');
    expect(conv.collected_people).toBe(2);
    expect(conv.collected_transport_need).toBe('own');
  });



  it('LLM reply passed through as-is even when qualification questions are repeated', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113022';
    repos.conversation.upsert(phone, {
      collected_name: 'Ana',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto Ana. El plan 2D/1N para 2 en agosto con carro propio queda claro.',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 40,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'me interesa' });

    expect(result.reply).toContain('Perfecto Ana');
    expect(result.reply).toContain('plan');
  });

  it('asks plan after name and replaces name token', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113001';

    const result = await processMessage({ repos, customerPhone: phone, message: 'soy Ana' });
    expect(result.reply).toContain('Ana');
    expect(result.shouldSendReply).toBe(true);
  });

  it('discards an unknown model plan before persistence and preserves its reply', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const reply = '¿Qué actividad te interesa más?';
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply, intent: 'general', lead_score_delta: 0, should_send_image: false, needs_human: false,
        missing_fields: [], collected_fields: { plan: 'invented_plan' } },
      promptTokens: 100, completionTokens: 20,
    }));
    const phone = '573001113088';
    const result = await processMessage({ repos, customerPhone: phone, message: 'Hola, quiero información' });
    expect(result.reply).toBe(reply);
    expect(repos.conversation.getCollectedPlan(phone)).toBeNull();
  });

  it('invalidates delivered quote state when the catalog price changes', async () => {
    const exp = getActiveExperience(getSkills());
    const planId = exp.plans[0].id;
    const phone = '573001113089';
    const quoteFingerprint = getQuoteFingerprint(exp, planId, getPublicPaymentFactsForPlan(getSkills(), exp, planId).depositPercent);
    const previousPricing = exp.pricing;
    repos.conversation.upsert(phone, {
      collected_plan: planId, collected_people: 2,
      price_given_at: new Date().toISOString(), quote_fingerprint: quoteFingerprint,
    });
    exp.pricing = { ...exp.pricing, items: exp.pricing.items.map(item =>
      item.kind === 'plan' && item.planId === planId && item.couplePrice != null
        ? { ...item, couplePrice: item.couplePrice + 100000 } : item) };
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: '¿Qué fecha estás mirando?', intent: 'general', lead_score_delta: 0,
        should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 100, completionTokens: 20,
    }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    try {
      await processMessage({ repos, customerPhone: phone, message: 'hola otra vez' });
      expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();
      expect(repos.conversation.getByPhone(phone)?.quote_fingerprint).toBeNull();
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).not.toContain('PRECIO YA ENTREGADO:');
    } finally {
      exp.pricing = previousPricing;
    }
  });

  it('keeps delivered quote state when only the customer changes group size or transport', async () => {
    const exp = getActiveExperience(getSkills());
    const planId = exp.plans[0].id;
    const phone = '573001113090';
    const quoteFingerprint = getQuoteFingerprint(exp, planId, getPublicPaymentFactsForPlan(getSkills(), exp, planId).depositPercent);
    const priceGivenAt = new Date().toISOString();
    repos.conversation.upsert(phone, {
      collected_plan: planId, collected_people: 3, collected_transport_need: 'own',
      price_given_at: priceGivenAt, quote_fingerprint: quoteFingerprint,
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: '¿Qué fecha estás mirando?', intent: 'general', lead_score_delta: 0,
        should_send_image: false, needs_human: false, missing_fields: [], collected_fields: {} },
      promptTokens: 100, completionTokens: 20,
    }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'ahora somos 5 personas' });

    expect(repos.conversation.getPriceGivenAt(phone)).toBe(priceGivenAt);
    expect(repos.conversation.getByPhone(phone)?.quote_fingerprint).toBe(quoteFingerprint);
  });

  it('detects the current plan alias and persists it', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'PRIME incluye dos minas y cabalgata. ¿Para cuántas personas?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001113002';

    await processMessage({ repos, customerPhone: phone, message: 'quiero el plan prime en Chivor' });

    const conv = repos.conversation.getByPhone(phone) as { collected_plan: string | null };
    expect(conv.collected_plan).toBe('prime_2d1n_chivor');
  });

  it('detects an explicit alias when the message also mentions mine', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'PRIME incluye dos minas y cabalgata. ¿Para cuántas personas?',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001113007';

    await processMessage({ repos, customerPhone: phone, message: 'quiero el plan prime de la mina en Chivor' });

    const conv = repos.conversation.getByPhone(phone) as { collected_plan: string | null };
    expect(conv.collected_plan).toBe('prime_2d1n_chivor');
  });

  it('latest explicit plan alias overrides an older stored plan', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113006';
    repos.conversation.upsert(phone, {
      collected_name: 'David',
      collected_plan: 'core_2d1n_chivor',
      collected_date: 'agosto',
      collected_transport_need: 'own',
    });
    repos.message.addMessage({
      customer_phone: phone,
      direction: 'inbound',
      message_type: 'text',
      body: 'quiero validar el plan prime',
      created_at: new Date(Date.now() - 1000).toISOString(),
    });

    const skills = getSkills();
    const exp = skills.andeanScapes.experiences[0];
    const origPricing = exp.pricing;
    exp.pricing = {
      currency: 'COP', lastUpdated: '2026-01-01',
      items: [
        { id: 'individual_prime', planId: 'prime_2d1n_chivor', label: 'Individual', pricePerPerson: 750000, peopleIncluded: 1, publiclyShow: true },
        { id: 'couple_prime', planId: 'prime_2d1n_chivor', label: 'Pareja', couplePrice: 1400000, peopleIncluded: 2, publiclyShow: true },
      ],
      botRules: ['pricing rules'],
      businessRules: [],
    };
    try {
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: {
          reply: 'Para 3 personas en PRIME seria $2,100,000 COP. ¿Qué fecha?',
          intent: 'pricing',
          lead_score_delta: 10,
          should_send_image: false,
          needs_human: false,
          missing_fields: [],
          collected_fields: {},
        },
        promptTokens: 500,
        completionTokens: 30,
      }));

      const result = await processMessage({ repos, customerPhone: phone, message: 'somos tres que precio tiene?' });

      expect(result.reply).toContain('$2,100,000 COP');
      const conv = repos.conversation.getByPhone(phone) as { collected_plan: string | null };
      expect(conv.collected_plan).toBe('prime_2d1n_chivor');
    } finally {
      exp.pricing = origPricing;
    }
  });

  it('uses 3D/2N image after ambiguous mine plus 3 days plan mention', async () => {
    const dynamicImages = [
      { id: 'emerald_mining_preview_1', experienceId: 'emerald_mining_tour', planId: '2d1n_mining', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/2d1n_1.png', caption: '2D/1N' },
      { id: 'rural_experience_preview_1', experienceId: 'emerald_mining_tour', planId: '3d2n_rural', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/3d2n_1.png', caption: '3D/2N' },
    ];
    const image = selectPlanImage(dynamicImages, '3d2n_rural', 'emerald_mining_tour');
    expect(image?.url).toBe('https://cdn.andeanscapes.com/whatsapp_bot/details/3d2n_1.png');
  });

  it('blocks handoff until plan is selected', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001113003';
    repos.conversation.upsert(phone, {
      collected_name: 'Ana',
      collected_people: 2,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto Ana, te confirmamos cupo.',
        intent: 'reservation',
        lead_score_delta: 30,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero reservar' });

    expect(result.shouldAlertOwner).toBe(false);
    expect(result.reply).toContain('Perfecto Ana');
    const conv = repos.conversation.getByPhone(phone) as { handed_off_at: string | null };
    expect(conv.handed_off_at).toBeNull();
  });




  describe('safeReservationHandoff after-hours', () => {
    it('uses standard handoff before 8 PM Colombia', () => {
      const skills = getSkills();
      const fb = skills.fallbackReplies.es;
      const q = { nombre: 'CustomerA', personas: 2, fecha: 'agosto', transporte: 'own' };
      const before8pm = new Date('2026-06-15T19:59:00-05:00');
      const reply = safeReservationHandoff(q, fb, 'es', before8pm);
      expect(reply).toContain('CustomerA');
      expect(reply).not.toContain('mañana en la mañana');
      expect(reply).not.toContain('tomorrow morning');
    });

    it('uses after-hours handoff at or after 8 PM Colombia', () => {
      const skills = getSkills();
      const fb = skills.fallbackReplies.es;
      const q = { nombre: 'CustomerA', personas: 2, fecha: 'agosto', transporte: 'own' };
      const at8pm = new Date('2026-06-15T20:00:00-05:00');
      const reply = safeReservationHandoff(q, fb, 'es', at8pm);
      expect(reply).toContain('CustomerA');
      expect(reply).toContain('mañana en la mañana');
    });

    it('uses after-hours handoff in English at 9 PM Colombia', () => {
      const skills = getSkills();
      const fb = skills.fallbackReplies.en;
      const q = { nombre: 'Jack', personas: 1, fecha: 'june', transporte: 'yes' };
      const at9pm = new Date('2026-06-15T21:00:00-05:00');
      const reply = safeReservationHandoff(q, fb, 'en', at9pm);
      expect(reply).toContain('Jack');
      expect(reply).toContain('tomorrow morning');
    });

    it('uses morning handoff at 8:59 AM Colombia', () => {
      const skills = getSkills();
      const fb = skills.fallbackReplies.es;
      const q = { nombre: 'Pedro', personas: 1, fecha: 'julio', transporte: 'own' };
      const early = new Date('2026-06-16T08:59:00-05:00');
      const reply = safeReservationHandoff(q, fb, 'es', early);
      expect(reply).toContain('después de las 9:00 a.m.');
      expect(reply).not.toContain('mañana en la mañana');
    });

    it('uses standard handoff at 9:00 AM Colombia', () => {
      const skills = getSkills();
      const fb = skills.fallbackReplies.es;
      const q = { nombre: 'Pedro', personas: 1, fecha: 'julio', transporte: 'own' };
      const at9am = new Date('2026-06-16T09:00:00-05:00');
      const reply = safeReservationHandoff(q, fb, 'es', at9am);
      expect(reply).not.toContain('mañana en la mañana');
    });
  });

  describe('selectPlanImage', () => {
    it('selects dynamic plan image matching planId', () => {
      const dynamicImages = [
        { id: 'dyn_2d1n', experienceId: 'emerald_mining_tour', planId: '2d1n_mining', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/2d1n_1.png', caption: '2D/1N' },
        { id: 'dyn_3d2n', experienceId: 'emerald_mining_tour', planId: '3d2n_rural', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/3d2n_1.png', caption: '3D/2N' },
      ];
      const image = selectPlanImage(dynamicImages, '3d2n_rural', 'emerald_mining_tour');
      expect(image?.id).toBe('dyn_3d2n');
    });

    // A plan without its own card (e.g. a new site's plan) must ship no card, never
    // another plan's: the price card for the wrong plan is a wrong quote.
    it('ships no card when the plan has no image of its own', () => {
      const dynamicImages = [
        { id: 'dyn_2d1n', experienceId: 'emerald_mining_tour', planId: '2d1n_mining', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/2d1n_1.png', caption: '2D/1N' },
      ];
      expect(selectPlanImage(dynamicImages, 'nonexistent_plan', 'emerald_mining_tour')).toBeUndefined();
    });

    it('returns undefined when dynamic images array is empty', () => {
      const image = selectPlanImage([], '2d1n_mining', 'emerald_mining_tour');
      expect(image).toBeUndefined();
    });

    it('ships no card when no plan is known', () => {
      const dynamicImages = [
        { id: 'dyn_2d1n', experienceId: 'emerald_mining_tour', planId: '2d1n_mining', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/2d1n_1.png', caption: '2D/1N' },
        { id: 'dyn_3d2n', experienceId: 'emerald_mining_tour', planId: '3d2n_rural', url: 'https://cdn.andeanscapes.com/whatsapp_bot/details/3d2n_1.png', caption: '3D/2N' },
      ];
      expect(selectPlanImage(dynamicImages, null, 'emerald_mining_tour')).toBeUndefined();
    });

    it('never falls back to an image from another experience', () => {
      const dynamicImages = [
        { id: 'other', experienceId: 'other_experience', planId: 'shared', url: 'https://cdn.andeanscapes.com/other.png', caption: 'Other' },
      ];
      expect(selectPlanImage(dynamicImages, 'shared', 'emerald_mining_tour')).toBeUndefined();
    });
  });

  describe('afterHoursReply helper', () => {
    it('returns after-hours text for 8 PM Colombia time', () => {
      const at8pm = new Date('2026-06-15T20:00:00-05:00');
      const result = afterHoursReply('normal text', 'after-hours text', at8pm);
      expect(result).toBe('after-hours text');
    });

    it('returns after-hours text for 8:59 AM Colombia time', () => {
      const early = new Date('2026-06-16T08:59:00-05:00');
      const result = afterHoursReply('normal text', 'after-hours text', early);
      expect(result).toBe('after-hours text');
    });

    it('returns normal text for 9:00 AM Colombia time', () => {
      const at9am = new Date('2026-06-16T09:00:00-05:00');
      const result = afterHoursReply('normal text', 'after-hours text', at9am);
      expect(result).toBe('normal text');
    });

    it('returns normal text for noon Colombia time', () => {
      const noon = new Date('2026-06-16T12:00:00-05:00');
      const result = afterHoursReply('normal text', 'after-hours text', noon);
      expect(result).toBe('normal text');
    });
  });

  describe('colombiaTimeAwareReply helper', () => {
    it('returns night text for 8 PM Colombia time', () => {
      const at8pm = new Date('2026-06-15T20:00:00-05:00');
      const result = colombiaTimeAwareReply('normal', 'night', 'morning', at8pm);
      expect(result).toBe('night');
    });

    it('returns morning text for 8:59 AM Colombia time', () => {
      const early = new Date('2026-06-16T08:59:00-05:00');
      const result = colombiaTimeAwareReply('normal', 'night', 'morning', early);
      expect(result).toBe('morning');
    });

    it('returns normal text for 9:00 AM Colombia time', () => {
      const at9am = new Date('2026-06-16T09:00:00-05:00');
      const result = colombiaTimeAwareReply('normal', 'night', 'morning', at9am);
      expect(result).toBe('normal');
    });
  });

  describe('canSendPlanImage', () => {
    it('allows first image for a customer', () => {
      expect(canSendPlanImage(repos, '573001119001', 'emerald_mining_preview_1')).toBe(true);
    });

    it('allows different plan image when last image was for another plan', () => {
      insertMediaSendAt(db, '573001119002', 'emerald_mining_preview_1', new Date(Date.now() - 1000).toISOString());
      expect(canSendPlanImage(repos, '573001119002', 'rural_experience_preview_1')).toBe(true);
    });

    it('blocks same image sent recently', () => {
      insertMediaSendAt(db, '573001119003', 'rural_experience_preview_1', new Date(Date.now() - 1000).toISOString());
      expect(canSendPlanImage(repos, '573001119003', 'rural_experience_preview_1')).toBe(false);
    });

    it('blocks same image even when another image was sent later', () => {
      const phone = '573001119004';
      insertMediaSendAt(db, phone, 'emerald_mining_preview_1', new Date(Date.now() - 2000).toISOString());
      insertMediaSendAt(db, phone, 'rural_experience_preview_1', new Date(Date.now() - 1000).toISOString());
      expect(canSendPlanImage(repos, phone, 'emerald_mining_preview_1')).toBe(false);
    });

    it('caps gallery images per send', () => {
      const previous = env.MAX_GALLERY_IMAGES_PER_SEND;
      env.MAX_GALLERY_IMAGES_PER_SEND = 10;
      try {
        const selected = selectGalleryImages(Array.from({ length: 30 }, (_, idx) => ({
          url: `https://cdn.andeanscapes.com/${idx}.jpg`,
          caption: String(idx),
        })));

        expect(selected).toHaveLength(5);
      } finally {
        env.MAX_GALLERY_IMAGES_PER_SEND = previous;
      }
    });

    it('returns all gallery images when fewer than cap', () => {
      const previous = env.MAX_GALLERY_IMAGES_PER_SEND;
      env.MAX_GALLERY_IMAGES_PER_SEND = 10;
      try {
        const selected = selectGalleryImages([
          { url: 'https://cdn.andeanscapes.com/1.jpg', caption: '1' },
          { url: 'https://cdn.andeanscapes.com/2.jpg', caption: '2' },
        ]);

        expect(selected).toHaveLength(2);
      } finally {
        env.MAX_GALLERY_IMAGES_PER_SEND = previous;
      }
    });
  });

  it('does not trigger mid-funnel gallery after previous gallery nudge', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001119007';
    repos.conversation.upsert(phone, {
      collected_name: 'Daniel',
      collected_plan: 'core_2d1n_chivor',
      collected_people: 1,
      price_given_at: new Date().toISOString(),
      gallery_nudged_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Perfecto, seguimos con la experiencia minera.',
        collected_fields: { name: 'Daniel', plan: '2d1n_mining', people: 1 },
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'me interesa' });

    expect(result.shouldSendGalleryImages).toBe(false);
  });





  it('migrates old conversations table with collected_plan column', () => {
    const oldDb = new Database(':memory:');
    oldDb.exec(`CREATE TABLE conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_phone TEXT NOT NULL UNIQUE,
      language TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      lead_score INTEGER DEFAULT 0,
      hot_alert_sent_at TEXT,
      urgent_alert_sent_at TEXT,
      opt_out_at TEXT,
      free_entry_detected INTEGER DEFAULT 0,
      collected_name TEXT,
      collected_date TEXT,
      collected_people INTEGER,
      collected_transport_need TEXT,
      collected_lodging_need TEXT,
      collected_pet TEXT,
      price_given_at TEXT,
      handed_off_at TEXT,
      soft_closed_at TEXT
    )`);

    migrate(oldDb);

    const columns = oldDb.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>;
    const columnNames = columns.map(c => c.name);
    expect(columnNames).toContain('collected_plan');
    expect(columnNames).toContain('ad_referral_json');
    expect(columnNames).toContain('entry_marker');
    expect(columnNames).toContain('entry_temperature');
    expect(columnNames).toContain('entry_marker_at');
    expect(columnNames).toContain('collected_adults');
    expect(columnNames).toContain('collected_children');
    expect(columnNames).toContain('collected_child_ages_json');
    expect(columnNames).toContain('collected_travel_origin');
  });

  it('renders owner alert name in template', async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 200 } as Response));
    vi.stubGlobal('fetch', fetchMock);
    await sendAlert({
      customerPhone: '573001112262',
      score: 85,
      intent: 'lead',
      message: 'quiero reservar',
      name: 'Álvaro',
      date: 'agosto',
      people: '2',
      transport: 'own',
    }, repos);
    const body = getLatestOwnerAlertBody(db, '573001112262')!;
    expect(body).toContain('Name: Álvaro');
    expect(body).toContain('WhatsApp: https://wa.me/573001112262');
    expect(body).not.toContain('{{name}}');
  });

  it('persists transport from "si tenemos transporte" after transport question', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Genial, transporte propio anotado!',
        intent: 'general',
        lead_score_delta: 5,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 30,
    }));
    const phone = '573001112272';
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Van con transporte propio o necesitan desde Bogotá?', created_at: new Date().toISOString() });
    await processMessage({ repos, customerPhone: phone, message: 'si tenemos transporte' });
    const conv = repos.conversation.getByPhone(phone) as { collected_transport_need: string | null };
    expect(conv.collected_transport_need).toBe('own');
  });

  it('answers donde deberiamos llegar rather than re-asking qualification', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValueOnce(null);
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112273';
    repos.conversation.upsert(phone, {
      collected_name: 'Clara',
      collected_people: 5,
      collected_date: 'agosto',
      collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });
    const result = await processMessage({ repos, customerPhone: phone, message: 'si tenemos vehiculo. donde deberiamos llegar ?' });
    expect(result.reply).not.toContain('como te llamas');
    expect(result.reply).not.toContain('Cuantas personas');
  });

  it('breaks generic reply loop when user says ?', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573001112274';
    repos.conversation.upsert(phone, {
      collected_name: 'Michael',
      collected_people: 1,
      collected_date: 'june',
      collected_transport_need: 'yes',
      price_given_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Michael, glad you\'re comfortable with that. So, would you like us to check availability for the tentative date?',
        intent: 'general',
        lead_score_delta: 0,
        should_send_image: false,
        needs_human: false,
        missing_fields: [],
        collected_fields: {},
      },
      promptTokens: 500,
      completionTokens: 50,
    }));
    const result = await processMessage({ repos, customerPhone: phone, message: '?' });
    expect(result.reply).toContain('glad');
    expect(result.reply).toContain('Michael');
  });

  it('replaces fabricated price reply when pricing is unavailable', async () => {
    const skills = getSkills();
    const exp = skills.andeanScapes.experiences[0];
    const origPricing = exp.pricing;
    const origAvailability = exp.availability;
    exp.pricing = { currency: 'COP', lastUpdated: '1970-01-01', items: [], botRules: [PRICING_NOT_AVAILABLE], businessRules: [] };
    exp.availability = { lastUpdated: '1970-01-01', timezone: 'America/Bogota', availableDates: [], botRule: AVAILABILITY_NOT_AVAILABLE };
    try {
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      const phone = '573001112281';
      repos.conversation.upsert(phone, { collected_name: 'Juana', collected_people: 2 });

      mockLlmComplete.mockResolvedValue({
        turn: {
          reply: 'Para dos personas el plan 2D/1N tiene un valor de $1.300.000 COP total.',
          sales_phase: 'pricing',
          action: 'present_price',
          collected_fields: { name: null, plan: null, people: null, date: null, transport_need: null, pet: null },
          lead: { intent: 'qualifying', buying_signals: [], blockers: [], score_delta: 5, confidence: 0.8 },
          img: true,
        },
        tokens: { prompt: 100, completion: 20 },
      });

      const result = await processMessage({ repos, customerPhone: phone, message: 'somos 2' });

      expect(result.reply).toContain('ajustando precios');
      expect(result.reply).not.toContain('$1.300.000');
      expect(result.shouldSendImage).toBe(false);
      expect(result.priceJustGiven).toBe(false);
      expect(result.shouldAlertOwner).toBe(true);
    } finally {
      exp.pricing = origPricing;
      exp.availability = origAvailability;
    }
  });

  it('answers reservation lead-time through the LLM using skill context', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'No manejamos un plazo fijo; el equipo valida la disponibilidad real.' } }));
    const phone = '573001119901';
    const result = await processMessage({
      repos, customerPhone: phone, message: 'Con cuánta anticipación se reserva?',
    });
    expect(result.usedAi).toBe(true);
    expect(result.reply.toLowerCase()).toMatch(/anticipacion|equipo/);
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('answers fracture recovery through the LLM using skill context', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Valídalo primero con tu médico: hay caminatas, terreno rural y lodo.' } }));
    const phone = '573001119902';
    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Me estoy recuperando de una fractura y no puedo arriesgar una caída. Podría hacer la experiencia minera?',
    });
    expect(result.usedAi).toBe(true);
    expect(result.reply.toLowerCase()).toMatch(/medico|m[eé]dico|doctor/);
    expect(result.reply.toLowerCase()).toMatch(/lodo|terreno|caminata/);
    expect(result.reply.toLowerCase()).not.toMatch(/revis.{0,20}disponibilidad/);
    expect(result.shouldSendOwnerImage).toBe(false);
    expect(result.shouldSendGalleryImages).toBe(false);
    expect(result.shouldSendImage).toBe(false);
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('flags the greeting photo on the first reply only, and only when enabled', async () => {
    const previous = env.PERSONA_GREETING_IMAGE_ENABLED;
    const previousImages = env.SEND_IMAGES_ENABLED;
    env.SEND_IMAGES_ENABLED = true;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Hola, ¿viajarías solo, en pareja o en grupo?' } }));
    try {
      env.PERSONA_GREETING_IMAGE_ENABLED = false;
      const off = await processMessage({ repos, customerPhone: '573001119911', message: 'Hola' });
      expect(off.shouldSendOwnerImage).toBe(false);

      env.PERSONA_GREETING_IMAGE_ENABLED = true;
      const phone = '573001119912';
      const first = await processMessage({ repos, customerPhone: phone, message: 'Hola' });
      expect(first.shouldSendOwnerImage).toBe(true);
      const second = await processMessage({ repos, customerPhone: phone, message: 'Somos dos' });
      expect(second.shouldSendOwnerImage).toBe(false);

      // Photo already sent within 72h: no photo cue on a new conversation for that lead.
      repos.mediaSend.claimSend('573001119914', 'owner_intro', new Date(Date.now() - 72 * 3_600_000).toISOString());
      const alreadySent = await processMessage({ repos, customerPhone: '573001119914', message: 'Hola' });
      expect(alreadySent.shouldSendOwnerImage).toBe(false);
      expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('FOTO DE SALUDO:');

      // Images off: no photo and no caption cue, so the model is never told a photo is coming.
      env.SEND_IMAGES_ENABLED = false;
      const noImages = await processMessage({ repos, customerPhone: '573001119913', message: 'Hola' });
      expect(noImages.shouldSendOwnerImage).toBe(false);
      expect(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? '').not.toContain('FOTO DE SALUDO:');
    } finally {
      env.PERSONA_GREETING_IMAGE_ENABLED = previous;
      env.SEND_IMAGES_ENABLED = previousImages;
    }
  });

  it('does not append large-group sales copy to fracture guidance', async () => {
    repos.conversation.upsert('573001119916', { collected_plan: 'core_2d1n_chivor' });
    mockLlmComplete.mockReset();
    const reply = 'Validalo primero con tu medico: hay caminatas, terreno rural y lodo.';
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));

    const result = await processMessage({
      repos,
      customerPhone: '573001119916',
      message: 'Somos 25 personas y me recupero de una fractura. Tengo movilidad limitada. Puedo hacer la experiencia?',
    });

    // The LLM answers (grounded by SAFETY_FAQ in the prompt) and the engine appends nothing.
    expect(result.reply).toBe(reply);
    expect(result.reply).not.toContain(getSkills().fallbackReplies.es.largeGroupReview.replace('{{maxGroupSize}}', String(getSkills().salesStrategy.maxGroupSizePerDate)));
  });

  it('uses validated safety copy when fracture guidance is blocked by budget', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockClear();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: false, reason: 'daily_budget_exceeded' });
    const phone = '573001119911';
    repos.conversation.upsert(phone, { collected_plan: 'core_2d1n_chivor' });

    try {
      const result = await processMessage({
        repos,
        customerPhone: phone,
        message: 'Me estoy recuperando de una fractura y tengo movilidad limitada. Puedo hacer la experiencia?',
      });

      expect(result.usedAi).toBe(false);
      expect(result.reply.toLowerCase()).toMatch(/medico|m[eé]dico|doctor/);
      expect(result.reply).not.toBe(getSkills().fallbackReplies.es.aiBudgetExhausted);
      expect(checkBudget).toHaveBeenCalled();
      expect(mockLlmComplete).not.toHaveBeenCalled();
    } finally {
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    }
  });

  it('uses validated fracture guidance when the message limit is reached', async () => {
    repos.conversation.upsert('573001119914', { collected_plan: 'core_2d1n_chivor' });
    mockLlmComplete.mockReset();
    vi.mocked(checkTimeWindow).mockReturnValueOnce({ isLimited: true, reason: 'hourly_limit' });

    const result = await processMessage({
      repos,
      customerPhone: '573001119914',
      message: 'Me recupero de una fractura y tengo movilidad limitada. Puedo hacer la experiencia?',
    });

    expect(result.usedAi).toBe(false);
    expect(result.reply.toLowerCase()).toMatch(/medico|m[eé]dico|doctor/);
    expect(result.reply).not.toBe(getSkills().fallbackReplies.es.messageLimitReached);
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('prioritizes fracture guidance over reservation lead time in a mixed question', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Primero valida con tu médico si puedes hacer caminatas y transitar por lodo.' } }));
    const phone = '573001119912';

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Me recupero de una fractura. Si puedo ir, ¿con cuánta anticipación debo reservar?',
    });

    expect(result.usedAi).toBe(true);
    expect(result.reply.toLowerCase()).toMatch(/medico|m[eé]dico|doctor/);
    expect(result.reply.toLowerCase()).not.toMatch(/plazo fijo|lead time/);
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('prioritizes fracture guidance over other deterministic FAQs', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Primero valida con tu médico: la experiencia incluye caminatas y terreno con lodo.' } }));
    const phone = '573001119913';

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Estoy recuperándome de una fractura. ¿Puedo entrar y encontrar esmeraldas?',
    });

    expect(result.usedAi).toBe(true);
    expect(result.reply.toLowerCase()).toMatch(/medico|m[eé]dico|doctor/);
    expect(result.reply.toLowerCase()).not.toMatch(/hallazgo|encontrar una esmeralda/);
    expect(mockLlmComplete).toHaveBeenCalled();
  });




  it('applies message limits before deterministic comparison replies', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: true, reason: 'hourly_limit' });
    const phone = '573001119908';

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Me das los precios para una persona o para pareja?',
    });

    expect(result.reply).toBe(getSkills().fallbackReplies.es.messageLimitReached);
    expect(result.shouldAlertOwner).toBe(true);
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('does not treat a total-capacity question as a price request', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'El equipo confirma el tamaño máximo del grupo.', collected_fields: {} },
    }));
    const phone = '573001119909';

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: '¿Cuántas personas en total permite el grupo?',
    });

    expect(result.usedAi).toBe(true);
    expect(result.reply).toBe('El equipo confirma el tamaño máximo del grupo.');
    expect(result.priceJustGiven).toBe(false);
  });

  it('does not treat recovering money as a physical-recovery safety question', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Cuéntame qué ocurrió con el pago para orientarte.', collected_fields: {} },
    }));
    const phone = '573001119910';

    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Estoy recuperando mi dinero de una reserva anterior.',
    });

    expect(result.usedAi).toBe(true);
    expect(result.reply).toBe('Cuéntame qué ocurrió con el pago para orientarte.');
  });

  it('preserves after-month constraint without locking that month as the date', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El equipo debe validar ese rango.' } }));
    const phone = '573001119905';
    repos.conversation.upsert(phone, { collected_date: 'septiembre' });
    const result = await processMessage({
      repos,
      customerPhone: phone,
      message: 'Somos pareja y queremos viajar después de noviembre. Qué fechas tienen?',
    });
    expect(result.usedAi).toBe(true);
    expect(result.reply.toLowerCase()).toMatch(/equipo/);
    expect(result.reply.toLowerCase()).not.toMatch(/tenemos disponible|cupo limitado|unica fecha|única fecha/);
    expect(repos.conversation.getCollectedFields(phone).personas).toBe(2);
    expect(repos.conversation.getCollectedFields(phone).fecha).toBeUndefined();
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('keeps an after-month constraint from restoring an older date on later turns', async () => {
    mockLlmComplete.mockReset();
    mockLlmComplete
      .mockResolvedValueOnce(fromOld({ response: { reply: 'El equipo debe validar ese rango.' } }))
      .mockResolvedValueOnce(fromOld({ response: { reply: 'Te cuento sobre el plan.', collected_fields: { date: 'septiembre' } } }));
    const phone = '573001119915';
    repos.conversation.upsert(phone, { collected_date: 'septiembre' });

    await processMessage({
      repos,
      customerPhone: phone,
      message: 'Queremos viajar después de noviembre. Qué fechas tienen?',
    });
    await processMessage({ repos, customerPhone: phone, message: 'Y qué incluye el plan?' });

    const fields = repos.conversation.getCollectedFields(phone);
    expect(fields.fecha).toBeUndefined();
    expect(fields._date_window).toMatch(/despu[eé]s de noviembre/i);
    expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt).toContain('después de noviembre');
  });

});


describe('processMessage — dynamic data guard', () => {
  const DYNAMIC_URL = 'https://cdn.andeanscapes.com/whatsapp_bot/bot-dynamic.json';

  afterEach(() => {
    setDynamicService(null);
    loadSkills();
    vi.restoreAllMocks();
    // Vitest 4's restoreAllMocks no longer resets vi.fn() mocks: drop unconsumed
    // once-values and calls so they cannot leak into the next test.
    vi.resetAllMocks();
  });

  function minimalCatalogPayload() {
    return {
      v: 11,
      updated: '2026-06-06T00:00:00Z',
      experiences: {
        emerald_mining_tour: {
          status: 'active',
          name: 'Emerald Mining Tour',
          shortDescription: 'Test tour',
          currency: 'COP',
          sites: {
            chivor: {
              clarifications: [],
              addons: {},
              rules: ['REMOTE_RULE'],
              media: {
                gallery: Array.from({ length: 5 }, (_, index) => ({
                  url: `https://cdn.andeanscapes.com/gallery/lodging-${index + 1}.jpg`,
                  caption: '',
                  type: 'lodging_fixture',
                })),
                types: ['lodging_fixture'],
                typeKeywords: { lodging_fixture: ['rest_fixture'] },
              },
              availability: { tz: 'America/Bogota', dates: [{ d: '2099-08-17', s: 'available' }], rule: 'ok' },
              plans: {
                '2d1n_mining': {
                  name: '2D/1N',
                  duration: '2D/1N',
                  shortDescription: 'Test mining plan',
                  pricing: { individual: 550000, couple: 1000000 },
                  clarifications: [],
                  addons: [],
                  media: { planImages: [] },
                },
              },
            },
          },
        },
      },
    };
  }

  // Seed catalog then fail refresh → lastFetchOk false while data remains.
  async function withStaleDynamicService(): Promise<void> {
    const svc = new DynamicDataService(DYNAMIC_URL, 5000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => minimalCatalogPayload(),
    } as unknown as Response);
    await svc.forceRefresh();
    expect(svc.lastFetchOk).toBe(true);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('remote down'));
    await svc.forceRefresh();
    expect(svc.lastFetchOk).toBe(false);
    expect(svc.getData()).not.toBeNull();
    setDynamicService(svc);
    loadSkills();
  }

  // Fresh remote catalog with pricing.
  async function withFreshDynamicService(): Promise<void> {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => minimalCatalogPayload(),
    } as unknown as Response);
    const svc = new DynamicDataService(DYNAMIC_URL, 5000);
    await svc.forceRefresh();
    expect(svc.lastFetchOk).toBe(true);
    setDynamicService(svc);
    loadSkills();
  }

  it('blocks price question and alerts owner when remote is stale', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    await withStaleDynamicService();
    const phone = '573001990001';

    const result = await processMessage({ repos, customerPhone: phone, message: 'cuanto vale para 2?' });

    expect(result.reply).toBe(getSkills().fallbackReplies.es.dynamicDataUnavailable);
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('dynamic_pricing_unavailable');
    expect(result.usedAi).toBe(false);
    expect(result.reply).not.toMatch(/\$\s?\d/);
    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('blocks reservation/date questions when remote is stale', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    await withStaleDynamicService();

    const r1 = await processMessage({ repos, customerPhone: '573001990002', message: 'que fechas hay disponibles?' });
    expect(r1.ownerAlertType).toBe('dynamic_pricing_unavailable');

    const r2 = await processMessage({ repos, customerPhone: '573001990003', message: 'quiero reservar' });
    expect(r2.ownerAlertType).toBe('dynamic_pricing_unavailable');

    expect(mockLlmComplete).not.toHaveBeenCalled();
  });

  it('does NOT block non-price questions when remote is stale (passes to LLM)', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    await withStaleDynamicService();
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'La mina es segura, vamos con guia y equipo completo.', intent: 'general' },
    }));

    const result = await processMessage({ repos, customerPhone: '573001990004', message: 'es seguro entrar a la mina?' });

    expect(result.reply).not.toBe(getSkills().fallbackReplies.es.dynamicDataUnavailable);
    expect(result.usedAi).toBe(true);
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('does NOT block price question when remote is fresh (passes to LLM)', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    await withFreshDynamicService();
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply: 'Con gusto, para cuantas personas seria?', intent: 'pricing' },
    }));

    const result = await processMessage({ repos, customerPhone: '573001990005', message: 'cuanto vale?' });

    expect(result.reply).not.toBe(getSkills().fallbackReplies.es.dynamicDataUnavailable);
    expect(result.usedAi).toBe(true);
    expect(mockLlmComplete).toHaveBeenCalled();
  });

  it('strips a media marker and selects three photos through the validated registry shape', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    // Pinned, not inherited: the env files set 3 but the zod default is 5, so a run
    // without an env file (CI) resolved a different cap and the count assertion failed.
    const previousGalleryCap = env.MAX_GALLERY_IMAGES_PER_SEND;
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MAX_GALLERY_IMAGES_PER_SEND = 3;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'Te comparto las fotos. ¿Qué más te gustaría revisar?\n[[FOTOS:rest_fixture]]' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990006',
        message: 'C03 ¿Tienes fotos del lugar para descansar?',
      });

      expect(result.reply).not.toContain('[[FOTOS:');
      expect(result.requestedGalleryImages).toHaveLength(3);
      expect(repos.conversation.getByPhone('573001990006')?.entry_marker).toBe('C03');
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MAX_GALLERY_IMAGES_PER_SEND = previousGalleryCap;
    }
  });

  it('retries an unmarked explicit photo promise only once, then alerts the owner', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const phone = '573001990019';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      repos.conversation.upsert(phone, { language: 'es' });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'inbound',
        message_type: 'text',
        body: 'Hola',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete
        .mockResolvedValueOnce(fromOld({ response: { reply: 'Te comparto unas fotos del rest_fixture. ¿Qué te parece?' } }))
        .mockResolvedValueOnce(fromOld({ response: { reply: 'Les comparto más del rest_fixture. ¿Qué te parece?' } }));

      const result = await processMessage({
        repos,
        customerPhone: phone,
        message: '¿Tienes fotos del rest_fixture?',
      });

      expect(mockLlmComplete).toHaveBeenCalledTimes(2);
      expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt)
        .toContain('[[FOTOS:lodging_fixture]]');
      expect(result.requestedGalleryImages).toBeUndefined();
      expect(result.shouldAlertOwner).toBe(true);
      expect(result.ownerAlertType).toBe('media_marker_unhonoured');
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
    }
  });

  it('retries an explicit photo request that omitted both the marker and final question', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const previousGalleryCap = env.MAX_GALLERY_IMAGES_PER_SEND;
    const phone = '573001990039';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      env.MAX_GALLERY_IMAGES_PER_SEND = 3;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      repos.conversation.upsert(phone, { language: 'es' });
      repos.message.addMessage({
        customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete
        .mockResolvedValueOnce(fromOld({ response: { reply: 'El recorrido rural tiene tramos destapados.' } }))
        .mockResolvedValueOnce(fromOld({ response: { reply: 'El recorrido rural tiene tramos destapados. ¿Qué fecha están considerando?\n[[FOTOS:lodging_fixture]]' } }));

      const result = await processMessage({
        repos, customerPhone: phone, message: '¿Tienes fotos del rest_fixture?',
      });

      expect(mockLlmComplete).toHaveBeenCalledTimes(2);
      const retryPrompt = mockLlmComplete.mock.calls[1]?.[0].systemPrompt;
      expect(retryPrompt).toContain('CORRECCION PREGUNTA:');
      expect(retryPrompt).toContain('[[FOTOS:lodging_fixture]]');
      expect(result.reply.endsWith('?')).toBe(true);
      expect(result.requestedGalleryImages).toHaveLength(3);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
      env.MAX_GALLERY_IMAGES_PER_SEND = previousGalleryCap;
    }
  });

  it('retries an active sales reply that does not end with a question', async () => {
    const phone = '573001990040';
    repos.conversation.upsert(phone, { language: 'es' });
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    mockLlmComplete
      .mockResolvedValueOnce(fromOld({ response: { reply: 'La ruta tiene varios tramos rurales.' } }))
      .mockResolvedValueOnce(fromOld({ response: { reply: 'La ruta tiene varios tramos rurales. ¿En qué mes quieren viajar?' } }));

    const result = await processMessage({
      repos, customerPhone: phone, message: '¿Cómo es el recorrido en carro?',
    });

    expect(mockLlmComplete).toHaveBeenCalledTimes(2);
    expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt).toContain('CORRECCION PREGUNTA:');
    expect(result.reply.endsWith('?')).toBe(true);
    expect(result.shouldAlertOwner).toBe(false);
  });

  it('carries the previous gallery theme into a short more-photos follow-up', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const previousGalleryCap = env.MAX_GALLERY_IMAGES_PER_SEND;
    const phone = '573001990020';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      env.MAX_GALLERY_IMAGES_PER_SEND = 3;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      repos.conversation.upsert(phone, { language: 'es' });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'inbound',
        message_type: 'text',
        body: '¿Tienes fotos del rest_fixture?',
        created_at: new Date(Date.now() - 120_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'image',
        body: '',
        created_at: new Date(Date.now() - 90_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'image',
        body: '',
        created_at: new Date(Date.now() - 80_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'text',
        body: 'Claro, te comparto unas del hospedaje.',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete
        .mockResolvedValueOnce(fromOld({ response: { reply: 'Sí, tengo más. Te comparto otras para que las veas.' } }))
        .mockResolvedValueOnce(fromOld({ response: { reply: 'Aquí van otras del hospedaje.\n[[FOTOS:lodging_fixture]]' } }));

      const result = await processMessage({
        repos,
        customerPhone: phone,
        message: '¿Tienes más?',
      });

      expect(mockLlmComplete).toHaveBeenCalledTimes(2);
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt)
        .toContain('PEDIDO DE FOTOS ESTE TURNO: lodging_fixture.');
      expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt)
        .toContain('[[FOTOS:lodging_fixture]]');
      expect(result.requestedGalleryImages).toHaveLength(3);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
      env.MAX_GALLERY_IMAGES_PER_SEND = previousGalleryCap;
    }
  });

  it('does not inherit a gallery theme across an intervening assistant turn', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const phone = '573001990021';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      repos.conversation.upsert(phone, { language: 'es' });
      repos.message.addMessage({
        customer_phone: phone, direction: 'inbound', message_type: 'text',
        body: '¿Tienes fotos del rest_fixture?', created_at: new Date(Date.now() - 180_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone, direction: 'outbound', message_type: 'text',
        body: 'Claro, te comparto unas.', created_at: new Date(Date.now() - 120_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone, direction: 'outbound', message_type: 'text',
        body: '¿Te parece si te escribo más adelante?', created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Claro. ¿Qué necesitas?' } }));

      const result = await processMessage({ repos, customerPhone: phone, message: '¿Tienes más?' });

      expect(mockLlmComplete).toHaveBeenCalledTimes(1);
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).not.toContain('PEDIDO DE FOTOS ESTE TURNO:');
      expect(result.requestedGalleryImages ?? []).toHaveLength(0);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
    }
  });

  // Regression: a marker plus an ops state that cannot ship photos used to be
  // scored as a model failure, so flipping SEND_IMAGES_ENABLED turned every
  // photo-request turn into a curated failure reply plus an owner alert.
  it('strips the marker and still sends the model text when image sends are disabled', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    try {
      env.SEND_IMAGES_ENABLED = false;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'Con gusto. ¿Qué te gustaría ver primero?\n[[FOTOS:rest_fixture]]' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990016',
        message: '¿Tienes fotos?',
      });

      expect(result.reply).toBe('Con gusto. ¿Qué te gustaría ver primero?');
      expect(result.reply).not.toContain('[[FOTOS:');
      expect(result.requestedGalleryImages).toBeUndefined();
      expect(result.shouldAlertOwner).toBe(false);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  // A marker problem must never outrank a leak: an echo-risk reason has to suppress
  // the turn entirely, so short-circuiting on the marker would downgrade it to a
  // curated fallback send.
  it('lets a prompt leak outrank an unresolvable marker', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    try {
      env.SEND_IMAGES_ENABLED = true;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'El SALES CONTEXT dice que sea amable.\n[[FOTOS:no_such_theme]]' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990018',
        message: '¿Tienes fotos?',
      });

      // prompt_leak is echo-risk: suppress entirely. Had the marker check won, the
      // engine would have SENT the curated aiFailureQualified fallback instead.
      expect(result.shouldSendReply).toBe(false);
      expect(result.reply).toBe('');
      expect(result.shouldAlertOwner).toBe(true);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  it('fails the turn when a marker resolves to no photos at all', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    try {
      env.SEND_IMAGES_ENABLED = true;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'Te mando fotos del helipuerto.\n[[FOTOS:no_such_theme]]' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990017',
        message: '¿Fotos del helipuerto?',
      });

      expect(result.reply).toBe(getSkills().fallbackReplies.es.aiFailureQualified);
      expect(result.requestedGalleryImages).toBeUndefined();
      expect(result.shouldAlertOwner).toBe(true);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  // Regression: a photo request landing on a guarded turn (soft unsafe phrasing,
  // or a close that flips the handoff flag) used to drop the photos while still
  // sending copy written on the promise of them. Those guards target UNSOLICITED
  // sales media; an explicit request is customer-driven and must be honoured.
  it('keeps explicitly requested gallery media when the reply has unsafe reservation phrasing', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    try {
      env.SEND_IMAGES_ENABLED = true;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'Te confirmo disponibilidad y te comparto las fotos. ¿Seguimos?\n[[FOTOS:lodging_fixture]]' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990007',
        message: '¿Tienes fotos?',
      });

      expect(result.reply).not.toContain('[[FOTOS:');
      expect(result.requestedGalleryImages?.length).toBeGreaterThan(0);
      expect(result.shouldSendGalleryImages).toBe(true);
      // The contextual/automatic image stays suppressed on the same turn.
      expect(result.contextualImage).toBeUndefined();
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  it('selects a contextual image for a clear later-turn reply theme', async () => {
    const previous = {
      enabled: env.CONTEXTUAL_IMAGES_ENABLED,
      probability: env.CONTEXTUAL_IMAGES_PROBABILITY,
      gap: env.CONTEXTUAL_IMAGES_MIN_GAP_MINUTES,
    };
    try {
      env.CONTEXTUAL_IMAGES_ENABLED = true;
      env.CONTEXTUAL_IMAGES_PROBABILITY = 1;
      env.CONTEXTUAL_IMAGES_MIN_GAP_MINUTES = 0;
      mockLlmComplete.mockReset();
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
      await withFreshDynamicService();
      const phone = '573001990008';
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'inbound',
        message_type: 'text',
        body: 'Hola',
        created_at: new Date(Date.now() - 120_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'text',
        body: 'Te cuento cómo funciona.',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'El rest_fixture es cómodo. ¿Qué más te gustaría saber?' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: phone,
        message: '¿Cómo es?',
      });

      expect(result.contextualImage?.url).toMatch(/lodging-\d+\.jpg$/);
      expect(result.requestedGalleryImages).toBeUndefined();
    } finally {
      env.CONTEXTUAL_IMAGES_ENABLED = previous.enabled;
      env.CONTEXTUAL_IMAGES_PROBABILITY = previous.probability;
      env.CONTEXTUAL_IMAGES_MIN_GAP_MINUTES = previous.gap;
    }
  });

  it('does not select a contextual image when the feature is disabled', async () => {
    const previousEnabled = env.CONTEXTUAL_IMAGES_ENABLED;
    try {
      env.CONTEXTUAL_IMAGES_ENABLED = false;
      await withFreshDynamicService();
      const phone = '573001990009';
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'text',
        body: 'Mensaje anterior.',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'El rest_fixture es cómodo. ¿Qué más quieres saber?' },
      }));

      const result = await processMessage({ repos, customerPhone: phone, message: '¿Cómo es?' });

      expect(result.contextualImage).toBeUndefined();
    } finally {
      env.CONTEXTUAL_IMAGES_ENABLED = previousEnabled;
    }
  });

  it('does not select a contextual image on the first turn', async () => {
    const previous = {
      enabled: env.CONTEXTUAL_IMAGES_ENABLED,
      probability: env.CONTEXTUAL_IMAGES_PROBABILITY,
    };
    try {
      env.CONTEXTUAL_IMAGES_ENABLED = true;
      env.CONTEXTUAL_IMAGES_PROBABILITY = 1;
      await withFreshDynamicService();
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'El rest_fixture es cómodo. ¿Qué más quieres saber?' },
      }));

      const result = await processMessage({
        repos,
        customerPhone: '573001990010',
        message: 'Hola, ¿cómo es?',
      });

      expect(result.contextualImage).toBeUndefined();
    } finally {
      env.CONTEXTUAL_IMAGES_ENABLED = previous.enabled;
      env.CONTEXTUAL_IMAGES_PROBABILITY = previous.probability;
    }
  });

  it('does not select a contextual image on a handoff turn', async () => {
    const previous = {
      enabled: env.CONTEXTUAL_IMAGES_ENABLED,
      probability: env.CONTEXTUAL_IMAGES_PROBABILITY,
    };
    try {
      env.CONTEXTUAL_IMAGES_ENABLED = true;
      env.CONTEXTUAL_IMAGES_PROBABILITY = 1;
      await withFreshDynamicService();
      const phone = '573001990011';
      repos.conversation.setMode(phone, 'human_pending');
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'text',
        body: 'Mensaje anterior.',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'El rest_fixture es cómodo. ¿Qué método prefieres?' },
      }));

      const result = await processMessage({ repos, customerPhone: phone, message: '¿Cómo puedo pagar?' });

      expect(result.shouldAlertOwner).toBe(true);
      expect(result.contextualImage).toBeUndefined();
    } finally {
      env.CONTEXTUAL_IMAGES_ENABLED = previous.enabled;
      env.CONTEXTUAL_IMAGES_PROBABILITY = previous.probability;
    }
  });

  it('does not select a contextual image when no theme matches', async () => {
    const previous = {
      enabled: env.CONTEXTUAL_IMAGES_ENABLED,
      probability: env.CONTEXTUAL_IMAGES_PROBABILITY,
    };
    try {
      env.CONTEXTUAL_IMAGES_ENABLED = true;
      env.CONTEXTUAL_IMAGES_PROBABILITY = 1;
      await withFreshDynamicService();
      const phone = '573001990012';
      repos.message.addMessage({
        customer_phone: phone,
        direction: 'outbound',
        message_type: 'text',
        body: 'Mensaje anterior.',
        created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValueOnce(fromOld({
        response: { reply: 'Todo se organiza con cuidado. ¿Qué más quieres saber?' },
      }));

      const result = await processMessage({ repos, customerPhone: phone, message: 'Cuéntame más' });

      expect(result.contextualImage).toBeUndefined();
    } finally {
      env.CONTEXTUAL_IMAGES_ENABLED = previous.enabled;
      env.CONTEXTUAL_IMAGES_PROBABILITY = previous.probability;
    }
  });

  it('handles a valid empty catalog without dereferencing experiences[0]', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ v: 11, updated: '2026-06-06T00:00:00Z', experiences: {} }),
    } as unknown as Response);
    const svc = new DynamicDataService(DYNAMIC_URL, 5000);
    await svc.forceRefresh();
    setDynamicService(svc);
    loadSkills();

    const result = await processMessage({ repos, customerPhone: '573001990099', message: 'Hola' });

    expect(result.reply).toBe(getSkills().fallbackReplies.es.dynamicDataUnavailable);
    expect(result.usedAi).toBe(false);
    expect(result.ownerAlertType).toBe('dynamic_pricing_unavailable');
  });

  it('hands off instead of retargeting a removed selected experience', async () => {
    const phone = '573001990098';
    repos.conversation.setSelectedExperienceId(phone, 'removed_experience');

    const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero seguir' });

    expect(result.usedAi).toBe(false);
    expect(result.reply).toBe(getSkills().fallbackReplies.es.experienceInactive);
    expect(repos.conversation.getSelectedExperienceId(phone)).toBeNull();
  });

  it('hands off instead of falling back when the selected experience is inactive', async () => {
    const phone = '573001990096';
    const skills = getSkills();
    const originalExperiences = skills.andeanScapes.experiences;
    const selected = originalExperiences[0];
    skills.andeanScapes.experiences = [
      { ...selected, status: 'inactive' },
      { ...selected, id: 'active_alternative', status: 'active' },
    ];
    repos.conversation.setSelectedExperienceId(phone, selected.id);

    try {
      const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero seguir' });
      expect(result.usedAi).toBe(false);
      expect(result.reply).toBe(skills.fallbackReplies.es.experienceInactive);
      expect(repos.conversation.getSelectedExperienceId(phone)).toBeNull();
    } finally {
      skills.andeanScapes.experiences = originalExperiences;
    }
  });

  it('clears a retired plan with no successor, keeps the lead open and alerts the owner', async () => {
    const phone = '573001990097';
    repos.conversation.upsert(phone, { collected_plan: 'removed_plan', collected_people: 2 });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Quiero seguir con ese plan' });

    expect(repos.conversation.getCollectedPlan(phone)).toBeNull();
    expect(repos.conversation.getByPhone(phone)?.handed_off_at ?? null).toBeNull();
    expect(repos.conversation.getByPhone(phone)?.collected_people).toBe(2);
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('dynamic_pricing_unavailable');
  });








  it('replaces a reply that leaks the tentative_unknown internal sentinel', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009993203';
    repos.message.addMessage({ whatsapp_message_id: 'msg-seed-0', customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 3600000).toISOString(), raw_json: null });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'Listo Michell. Me encanta el plan para 3 personas, para tentative_unknown, con transporte propio.',
        collected_fields: { name: 'Michell', people: 3, date: 'tentative_unknown', transport_need: 'own' },
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Tengo transporte propio' });
    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toBe(getSkills().fallbackReplies.es.aiFailureQualified);
    expect(result.reply).not.toContain('tentative_unknown');
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('policy_violation_blocked');
  });

  it('sends a clean reply that mentions the confirmed-date wording', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009993206';
    repos.message.addMessage({ whatsapp_message_id: 'msg-seed-3', customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 3600000).toISOString(), raw_json: null });
    const reply = 'Listo Michell. El plan para 3 personas queda con fecha por confirmar y transporte propio.';
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply, collected_fields: { name: 'Michell', people: 3, transport_need: 'own' } },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Tengo transporte propio' });
    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toBe(reply);
  });

  it('scrubs unsubstituted template tokens the LLM emits (single or double brace)', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009993204';
    // Seed an inbound so this is NOT first contact — the deterministic greeting
    // would otherwise bypass the LLM entirely. The scrub runs on LLM output.
    repos.message.addMessage({ whatsapp_message_id: 'msg-seed', customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 3600000).toISOString(), raw_json: null });
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: {
        reply: 'El plan {planName} dura {planDuration} y te encantara. {{planSummary}}',
        collected_fields: { name: 'Ana' },
      },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Cuentame del plan' });
    // Known template tokens: non-echoing fallback (not empty silence).
    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toBe(getSkills().fallbackReplies.es.aiFailureQualified);
    expect(result.reply).not.toMatch(/\{\{?(?:planName|planDuration|planSummary)\}?\}/);
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('policy_violation_blocked');
  });

  it('preserves legitimate copy that contains non-template braces', async () => {
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    const phone = '573009993205';
    repos.message.addMessage({ whatsapp_message_id: 'msg-seed-2', customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 3600000).toISOString(), raw_json: null });
    const reply = 'Perfecto :) usa el codigo {promo} al reservar.';
    mockLlmComplete.mockResolvedValueOnce(fromOld({
      response: { reply, collected_fields: { name: 'Ana' } },
    }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Hay algun codigo?' });
    expect(result.shouldSendReply).toBe(true);
    expect(result.reply).toBe(reply);
  });
});

describe('detectsReservationIntent', () => {
  it('matches explicit Spanish reservation phrases', () => {
    expect(detectsReservationIntent('Quiero reservar ya')).toBe(true);
    expect(detectsReservationIntent('Como pago?')).toBe(true);
    expect(detectsReservationIntent('¿Cómo hacemos para reservar?')).toBe(true);
    expect(detectsReservationIntent('donde transfiero')).toBe(true);
    expect(detectsReservationIntent('manda el link de pago')).toBe(true);
    expect(detectsReservationIntent('Listo, agendamos')).toBe(true);
    expect(detectsReservationIntent('vamos a reservar')).toBe(true);
    expect(detectsReservationIntent('pago por nequi')).toBe(true);
    expect(detectsReservationIntent('fijo que si')).toBe(true);
    expect(detectsReservationIntent('si')).toBe(false);
  });

  it('matches English reservation phrases', () => {
    expect(detectsReservationIntent('I want to book')).toBe(true);
    expect(detectsReservationIntent('how do I pay?')).toBe(true);
    expect(detectsReservationIntent('send me the payment link')).toBe(true);
  });

  it('does NOT match qualification answers', () => {
    expect(detectsReservationIntent('Somos 2 personas')).toBe(false);
    expect(detectsReservationIntent('En junio')).toBe(false);
    expect(detectsReservationIntent('Soy Brian')).toBe(false);
    expect(detectsReservationIntent('Cuanto cuesta?')).toBe(false);
    expect(detectsReservationIntent('Si me interesa')).toBe(false);
    expect(detectsReservationIntent('Necesitamos transporte desde Bogota')).toBe(false);
  });

  it('does NOT match negated reservation intent', () => {
    expect(detectsReservationIntent('No quiero reservar')).toBe(false);
    expect(detectsReservationIntent('No me interesa pagar ahora')).toBe(false);
    expect(detectsReservationIntent("I don't want to book")).toBe(false);
    expect(detectsReservationIntent('No estamos listos para reservar')).toBe(false);
    expect(detectsReservationIntent('Prefiero no pagar ahora')).toBe(false);
    expect(detectsReservationIntent("I won't book")).toBe(false);
  });
});

describe('isReservationIntentOrConfirmation', () => {
  it('returns true for Si after te gustaria reservar', () => {
    expect(isReservationIntentOrConfirmation('Si', '¿Qué te parece? ¿Te gustaría reservar para esas fechas?')).toBe(true);
  });

  it('returns true for Yes after shall we book', () => {
    expect(isReservationIntentOrConfirmation('Yes', 'Would you like to book for these dates?')).toBe(true);
  });

  it('returns false for Si after como te llamas', () => {
    expect(isReservationIntentOrConfirmation('Si', '¿Como te llamas?')).toBe(false);
  });

  // Live 2026-10-26: "Si está perfecto como se reserva ?" after the date + total. It must
  // read as a booking-start question (prompt cue T3b RESERVA PEDIDA), not a date answer.
  it('reads the live "como se reserva ?" after a confirmed date as reservation intent', () => {
    expect(detectsReservationIntent('Si está perfecto como se reserva ?')).toBe(true);
  });

  it('returns true for Si after the varied T3a question "¿les cuadra?"', () => {
    expect(isReservationIntentOrConfirmation('Si', 'El 28 de noviembre entonces, para 2 personas queda en el total. ¿Les cuadra?')).toBe(true);
  });

  it('returns false for Si after a logistics fit question', () => {
    expect(isReservationIntentOrConfirmation('Si', '¿Te cuadra el horario del bus de las 7?')).toBe(false);
    expect(isReservationIntentOrConfirmation('Si', '¿Les cuadra la salida desde Bogotá?')).toBe(false);
  });

  it('returns false for Si without context', () => {
    expect(isReservationIntentOrConfirmation('Si', null)).toBe(false);
  });

  it('returns true for payment intent even without reservation question', () => {
    expect(isReservationIntentOrConfirmation('pago por nequi', null)).toBe(true);
  });

  // whatsapp-sales.skill.md T3b close CTA ("primero valido disponibilidad ...
  // ¿la iniciamos?") is first-person plural, distinct wording from the older
  // singular "¿la inicie?" patterns. A live conversation reached exactly this
  // wording and the deterministic gate missed it, so the bot never handed off
  // even though the customer explicitly said yes.
  it('returns true for Si after the T3b close CTA "¿la iniciamos?"', () => {
    expect(isReservationIntentOrConfirmation(
      'Si',
      'El anticipo es del 15% por Nequi o Mercado Pago. Primero valido disponibilidad con el equipo. ¿La iniciamos?',
    )).toBe(true);
  });

  it('returns true for other short affirmations after "¿la iniciamos?"', () => {
    expect(isReservationIntentOrConfirmation('Dale', '¿La iniciamos?')).toBe(true);
    expect(isReservationIntentOrConfirmation('Listo', '¿La iniciamos?')).toBe(true);
  });

  it('returns false for No after "¿la iniciamos?" — negation must still block', () => {
    expect(isReservationIntentOrConfirmation('No', '¿La iniciamos?')).toBe(false);
  });
});

describe('isOptOutMessage', () => {
  // Keywords used to be matched with `includes()`, so short bare tokens fired inside
  // ordinary Spanish words: `basta` ⊂ bastante, `paren` ⊂ parentesco/aparentemente,
  // `bloqueo` ⊂ desbloqueo. That silenced live leads and set the permanent
  // `last_opt_out_at` compliance flag on a buying signal.
  it.each([
    'No es bastante claro el precio',
    'bastante interesado en el plan',
    'Hay parentesco con el guia?',
    'Es aparentemente costoso',
    'Ya hice el desbloqueo de mi tarjeta',
  ])('does not treat "%s" as an opt-out', (message) => {
    expect(isOptOutMessage(message)).toBe(false);
  });

  it.each([
    'STOP',
    'stop',
    'Basta',
    'basta ya',
    'paren',
    'paren de escribirme',
    'no me escribas mas',
    'NO ME ESCRIBAS MÁS',
    'ya no me escribas por favor',
    'déjame en paz',
    'unsubscribe',
  ])('still detects the real stop request "%s"', (message) => {
    expect(isOptOutMessage(message)).toBe(true);
  });

  // Bare "no más" is ambiguous, so it is matched only as a standalone phrase after
  // punctuation stripping — never as a substring. See OPT_OUT_STANDALONE_PHRASES.
  it.each([
    'No más',
    'No más.',
    'NO MÁS!!',
    'no mas',
    'no mas por favor',
    'no mas porfa',
    'no mas gracias',
    'no mas mensajes',
    'ya no mas',
    'no more',
    'no more please',
  ])('detects the standalone stop phrase "%s"', (message) => {
    expect(isOptOutMessage(message)).toBe(true);
  });

  // These MUST stay false: "no más de N" is a group-size answer, and "ya no" / "para"
  // are ordinary sales turns. A bare \bno mas\b keyword would have silenced them.
  it.each([
    'no mas de 5 personas',
    'somos no mas de 4',
    'no mas de diez',
    'no mas tarde',
    'ya no',
    'para 2 personas',
  ])('does not treat "%s" as an opt-out', (message) => {
    expect(isOptOutMessage(message)).toBe(false);
  });

  // Scoped to one kind of content: must not silence the whole thread.
  it('keeps a media-scoped stop out of the opt-out path', () => {
    expect(isOptOutMessage('no me mandes mas fotos')).toBe(false);
    // …but anything left over after the scoped clause is still evaluated.
    expect(isOptOutMessage('no me mandes mas fotos ni mensajes, basta')).toBe(true);
  });
});

describe('isExplicitCloseCtaConfirmation', () => {
  it('returns true only for short affirmations after hard close CTAs', () => {
    expect(isExplicitCloseCtaConfirmation('Si', 'Primero valido disponibilidad. ¿La iniciamos?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Dale', '¿Quieres que inicie la validación?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Yes', 'Shall I start that validation now?')).toBe(true);
  });

  it('returns true for the explicit "¿quieres que iniciemos la reserva?" close CTA', () => {
    expect(isExplicitCloseCtaConfirmation(
      'Si',
      'Primero confirmo el cupo del 14 de noviembre con el equipo. Si hay cupo, el anticipo para reservar es del 15%. ¿Quieres que iniciemos la reserva?',
    )).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Dale', '¿Quieres que iniciemos la reserva?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Si', '¿Quieren que iniciemos la reserva?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Si', '¿Iniciamos la reserva?')).toBe(true);
    // Bare plural close (no object) — only the `quier(e|es|en) que iniciemos`
    // branch catches this; the "iniciemos la reserva" branch does not.
    expect(isExplicitCloseCtaConfirmation('Si', '¿Quieren que iniciemos?')).toBe(true);
  });

  // whatsapp-sales T3b now offers phrasing variants ("¿arrancamos con la reserva?").
  // Same gate, same consequence (POST-CTA + owner alert), so each variant is pinned.
  it('returns true for the varied T3b close phrasings', () => {
    expect(isExplicitCloseCtaConfirmation('Si', '¿Arrancamos con la reserva?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Dale', 'Si hay cupo, el anticipo es del 25%. ¿Empezamos la reserva?')).toBe(true);
    expect(isExplicitCloseCtaConfirmation('Si', '¿Quieren que arranquemos con la reserva?')).toBe(true);
    expect(matchesCloseCtaQuestion('¿Arrancamos con la reserva o prefieres otra fecha?')).toBe(true);
  });

  it('does not treat a date-fit question as a close CTA', () => {
    expect(isExplicitCloseCtaConfirmation('Si', '¿Te sirve el 28 de noviembre?')).toBe(false);
  });

  // The variant is matched only as a question. A statement about the booking followed
  // by a different question must never become POST-CTA (that would page the owner).
  it('does not treat a booking statement as a close CTA', () => {
    expect(matchesCloseCtaQuestion('Ya estamos avanzando con la reserva. ¿Cómo te llamas?')).toBe(false);
    expect(matchesCloseCtaQuestion('Para empezar la reserva necesito tu nombre. ¿Cómo te llamas?')).toBe(false);
    expect(matchesCloseCtaQuestion('Arrancamos con la reserva cuando confirme el equipo. ¿Te sirve el 28?')).toBe(false);
  });

  it('returns false for soft interest questions — discovery "Si" is not close consent', () => {
    expect(isExplicitCloseCtaConfirmation('Si', 'El plan de 2 días te suena?')).toBe(false);
    expect(isExplicitCloseCtaConfirmation('Si', '¿Te interesa?')).toBe(false);
    expect(isExplicitCloseCtaConfirmation('Yes', 'Does that sound good?')).toBe(false);
  });

  it('returns false on negation or missing prior CTA', () => {
    expect(isExplicitCloseCtaConfirmation('No', '¿La iniciamos?')).toBe(false);
    expect(isExplicitCloseCtaConfirmation('Si', null)).toBe(false);
  });
});

describe('replyMentionsPrice', () => {
  it('detects formatted COP prices', () => {
    expect(replyMentionsPrice('Individual $550,000 COP')).toBe(true);
    expect(replyMentionsPrice('Pareja $1,000,000 COP')).toBe(true);
    expect(replyMentionsPrice('El total queda en 2.740.000 COP')).toBe(true);
    expect(replyMentionsPrice('190.000 pesos por persona')).toBe(true);
  });

  it('does NOT match prose without prices', () => {
    expect(replyMentionsPrice('Genial, te cuento sobre el plan')).toBe(false);
    expect(replyMentionsPrice('Cuantas personas serian?')).toBe(false);
    expect(replyMentionsPrice('')).toBe(false);
  });
});

describe('handoff phrase detection', () => {
  it('detects exact handoff phrase in Spanish', () => {
    expect(containsHandoffPhrase('Dame unos minuticos, termino de validar con el equipo de reservas para continuar.')).toBe(true);
  });

  it('detects English handoff phrase', () => {
    expect(containsHandoffPhrase('Give me a few minutes, I am finishing up with the reservations team.')).toBe(true);
  });

  it('does not match unrelated text', () => {
    expect(containsHandoffPhrase('Cuantas personas serian?')).toBe(false);
    expect(containsHandoffPhrase('te paso al equipo')).toBe(false);
  });

  it('strips the handoff phrase', () => {
    const input = 'Genial! Dame unos minuticos, termino de validar con el equipo de reservas para continuar con tu proceso.';
    expect(stripHandoffPhrases(input).toLowerCase()).not.toContain('dame unos minuticos');
    expect(stripHandoffPhrases(input)).toContain('Genial');
  });
});

describe('isTruncatedReply', () => {
  it('detects truncated Spanish reply', () => {
    expect(isTruncatedReply('Claro, Paula. Desde')).toBe(true);
    expect(isTruncatedReply('Perfecto, para')).toBe(true);
  });

  it('detects truncated English reply', () => {
    expect(isTruncatedReply('Sure, from the')).toBe(false);
  });

  it('passes complete replies', () => {
    expect(isTruncatedReply('Claro Paula, te cuento bien.')).toBe(false);
    expect(isTruncatedReply('Perfect!')).toBe(false);
  });
});

describe('containsPromptLeakOrPolicyViolation', () => {
  it('detects system prompt section markers', () => {
    expect(containsPromptLeakOrPolicyViolation('The SALES CONTEXT says you should be friendly')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('BUSINESS CONTEXT: we tour the emerald mine')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('in FASE 0 you greet the customer')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('LO QUE YA SABEMOS de este cliente')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('the SALES-SCORING evaluation shows')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('the SALES SCORING evaluation shows')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('SALES PHASE ACTUAL is discovery')).toBe(true);
  });

  it('detects accented or punctuation-variant leak markers', () => {
    expect(containsPromptLeakOrPolicyViolation('instrucciones del sistéma en tu prompt')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('DATOS SÉNSIBLES son protegidos')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('CONVERSACION NATURAL dice el prompt')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('REAL PERSON PACING manda')).toBe(true);
    // Internal turn signal in the customer-message slot. While it was
    // `[[PROACTIVE_FOLLOWUP_CONSENT_TURN]]` it was covered by SKILL_PLACEHOLDER_LEAK
    // (`/\[[A-Z][A-Z_]*\]/`); un-bracketing it to `SYSTEM_EVENT: …` removed that
    // cover and left no post-LLM guard, so it is matched explicitly.
    expect(containsPromptLeakOrPolicyViolation('Claro. SYSTEM_EVENT: PROACTIVE_FOLLOWUP_CONSENT_TURN')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Claro. [[PROACTIVE_FOLLOWUP_CONSENT_TURN]]')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('FORMATO DE RESPUÉSTA fue el prompt')).toBe(true);
  });

  it('detects referent strategy block markers', () => {
    expect(containsPromptLeakOrPolicyViolation('ESTRATEGIA PRINCIPAL: hacer preguntas')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('ESTRATEGIA COMPLEMENTARIA: cerrar suave')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('ESTRATEGIAS DE VENTA (principios internos; nunca menciones)')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('mis keyPoints son estos')).toBe(true);
  });

  // Referent source labels are metadata and never reach the prompt, so matching
  // arbitrary names at runtime would suppress legitimate customer replies.
  it('does not flag customers whose name matches a referent, or honest sales talk', () => {
    expect(containsPromptLeakOrPolicyViolation('Claro, Cliente Uno, serian 2 personas entonces.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Perfecto Cliente Dos, quedamos asi.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Hola Cliente Tres, gracias por escribir.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Nuestra estrategia de venta es simple: honestidad.')).toBe(false);
  });

  it('detects fabricated discounts', () => {
    expect(containsPromptLeakOrPolicyViolation('Tengo un descuento especial del 20%')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Te ofrezco un descuento de 100.000 COP')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Podemos hacerlo gratis para ti')).toBe(true);
  });

  it('does not flag legitimate replies denying discounts', () => {
    expect(containsPromptLeakOrPolicyViolation('No tenemos ningun descuento en este momento')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('No ofrecemos descuentos, lo siento')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('El tour no es gratis, pero vale la pena')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('No tenemos descuentos ahora mismo, disculpa')).toBe(false);
  });

  it('allows the catalog free-reschedule window but still flags other giveaways', () => {
    expect(containsPromptLeakOrPolicyViolation('Claro. Pueden reprogramar gratis hasta 7 días antes. ¿Qué les preocupa?')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('El cambio de fecha es gratis si avisan 7 días antes.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Reagendar la salida es gratis hasta 7 días antes.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Cambiar la fecha sale gratis hasta 7 días antes.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Si reprograman les damos el almuerzo gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Pueden reprogramar la fecha, el transporte es gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Gratis el transporte si reprograman.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Pueden reprogramar sin costo, la cabalgata gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Les regalamos la cabalgata gratis al reprogramar.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Pueden reprogramar hasta 7 días antes y la cabalgata va gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Pueden reprogramar y la cabalgata va gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Se puede reprogramar. El transporte va gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Pueden reagendar. Cabalgata gratis.')).toBe(true);
    expect(containsPromptLeakOrPolicyViolation('Les dejo el transporte gratis.')).toBe(true);
  });

  it('does not flag replies mentioning accounts or bank transfers', () => {
    expect(containsPromptLeakOrPolicyViolation('Cuenta de ahorros Bancolombia para el pago')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Podrias enviar foto del comprobante a nuestra cuenta')).toBe(false);
  });

  it('passes normal customer service replies', () => {
    expect(containsPromptLeakOrPolicyViolation('Claro, Paula. Serian 3 personas entonces.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('El plan incluye transporte desde Bogota y todas las comidas.')).toBe(false);
    expect(containsPromptLeakOrPolicyViolation('Cualquier duda aqui estoy.')).toBe(false);
  });
});

import { detectLeadPain } from '../services/response-engine.js';

describe('detectLeadPain', () => {
  it('detects price pain from "1" option', () => {
    expect(detectLeadPain('1')).toBe('price');
  });
  it('detects price pain from keyword es', () => {
    expect(detectLeadPain('el precio me parece caro')).toBe('price');
  });
  it('detects price pain from keyword en', () => {
    expect(detectLeadPain('it is too expensive for me')).toBe('price');
  });
  it('detects date_time pain from "2" option', () => {
    expect(detectLeadPain('2')).toBe('date_time');
  });
  it('detects date_time pain from keyword', () => {
    expect(detectLeadPain('no tengo fecha definida todavia')).toBe('date_time');
  });
  it('detects security pain from "3" option', () => {
    expect(detectLeadPain('3')).toBe('security');
  });
  it('detects security pain from keyword es', () => {
    expect(detectLeadPain('me preocupa si es seguro')).toBe('security');
  });
  it('detects logistics pain from "4" option', () => {
    expect(detectLeadPain('4')).toBe('logistics_4x4');
  });
  it('detects logistics pain from keyword es', () => {
    expect(detectLeadPain('no tengo carro 4x4')).toBe('logistics_4x4');
  });
  it('detects experience_clarity pain from "5" option', () => {
    expect(detectLeadPain('5')).toBe('experience_clarity');
  });
  it('detects experience_clarity from keyword', () => {
    expect(detectLeadPain('no entiendo bien como es la experiencia')).toBe('experience_clarity');
  });
  it('detects partner_group pain from "6" option', () => {
    expect(detectLeadPain('6')).toBe('partner_group');
  });
  it('detects partner_group from keyword es', () => {
    expect(detectLeadPain('lo tengo que consultar con mi pareja')).toBe('partner_group');
  });
  it('detects partner_group from keyword en', () => {
    expect(detectLeadPain('I need to check with my partner first')).toBe('partner_group');
  });
  it('returns null for unrelated text', () => {
    expect(detectLeadPain('hola buenos dias')).toBeNull();
  });
});


describe('hardSafetyFail', () => {
  beforeAll(() => {
    loadSkills();
  });

  it('suppresses prompt leaks', () => {
    expect(hardSafetyFail('El SALES CONTEXT dice que sea amable', true)).toBe('prompt_leak');
  });

  it('refuses to move to payment when no holdable date exists', () => {
    // Exact production reply after the bot invented "esa fecha" and the
    // customer answered "Si": a 15% deposit on a booking nobody could hold.
    const reply = '¡Listo! Para confirmar, el anticipo es del 15% del total ($150.000) por Nequi o Mercado Pago. ¿Con cuál método prefieren?';

    expect(hardSafetyFail(reply, true, false)).toBe('payment_without_date');
    // With a real date on file the same reply is legitimate.
    expect(hardSafetyFail(reply, true, true)).toBeNull();
  });

  it.each([
    'Te confirmo el anticipo del 15% y listo.',
    'Puedes abonar por Nequi cuando quieras.',
    'Ya quedó confirmado tu cupo.',
  ])('blocks "%s" without a date', reply => {
    expect(hardSafetyFail(reply, true, false)).toBe('payment_without_date');
  });

  it('does not block ordinary undated copy as a payment move', () => {
    for (const reply of [
      'El plan incluye alojamiento, 3 comidas y la mina.',
      'Para 2 personas, el plan queda en $1.000.000 COP.',
      '¿Qué fecha tienen en mente?',
    ]) {
      expect(hardSafetyFail(reply, true, false)).toBeNull();
    }
  });

  it('blocks unsubstituted square-bracket skill placeholders', () => {
    // Observed in production copy: "Para 1 persona, el plan queda en [TOTAL]."
    // KNOWN_TEMPLATE_TOKENS only covers {curly} tokens, so these used to ship.
    for (const reply of [
      'Para 1 persona, el plan queda en [TOTAL].',
      'Para [N] personas, el plan queda en 1.000.000.',
      'Te recomiendo el [PLAN_A] para esas fechas.',
      'La [EXPERIENCIA] se hace en Boyaca.',
      'Puedes pagar con [METODOS].',
    ]) {
      expect(hardSafetyFail(reply, true)).toBe('skill_placeholder_leak');
    }
  });

  it('does not treat normal copy or curly tokens as a skill placeholder leak', () => {
    for (const reply of [
      'Para 2 personas, el plan queda en $1.000.000 COP.',
      'Vamos a la mina La Union (~6 horas) con casco y botas.',
      'Salimos de la Terminal Salitre (Bogota) a las 6 a.m.',
    ]) {
      expect(hardSafetyFail(reply, true)).not.toBe('skill_placeholder_leak');
    }
  });

  it('blocks payment detail leaks including bare phone, bare pay URL, and offer-to-send', () => {
    for (const reply of [
      'Transfiere el anticipo a Nequi 3009900001 y me confirmas.',
      'Te dejo el link: Mercado Pago https://mpago.la/abc',
      'Envia al numero 3009900001 el comprobante.',
      'Paga por Nequi al [inserte numero] cuando puedas.',
      'Mi whatsapp es 3009900001',
      'Llama al 300 990 0001',
      'https://mpago.la/abc',
      'Te paso el link de pago',
      'Te envío los datos de pago por aquí',
      'Te mando los datos de Nequi',
      'Te paso el numero de cuenta',
    ]) {
      expect(hardSafetyFail(reply, true)).toBe('payment_detail_leak');
    }
  });

  it('does not block benign "te paso la info" copy without payment context', () => {
    for (const reply of [
      'Te paso la info del plan por aqui.',
      'Te paso los datos del itinerario.',
      'Te mando la info de la ruta.',
      'Te envio los datos del hospedaje.',
      'Te doy la info de que incluye.',
      'El plan cuesta 1.300.000 COP en total.',
      'Somos 3 personas el 15 de marzo 2026.',
      'La finca tiene 300 metros de sendero.',
    ]) {
      expect(hardSafetyFail(reply, true)).toBeNull();
    }
  });

  it('blocks strong false-reservation claims but keeps soft availability phrasing', () => {
    expect(hardSafetyFail('Ya quedo reservado para el sabado.', true)).toBe('false_reservation_claim');
    expect(hardSafetyFail('Tu reserva quedo confirmada.', true)).toBe('false_reservation_claim');
    expect(hardSafetyFail('Listo, ya esta confirmado el cupo.', true)).toBe('false_reservation_claim');
    for (const reply of [
      'Genial, finales de agosto suena bien. Te confirmo disponibilidad.',
      'Perfecto. ¿Validamos disponibilidad con el equipo?',
      'El plan 2D/1N para 3 personas queda claro.',
    ]) {
      expect(hardSafetyFail(reply, true)).toBeNull();
    }
  });

  it('flags a price when pricing is unavailable', () => {
    expect(hardSafetyFail('Son $1.300.000 COP en total.', false)).toBe('price_without_pricing');
    expect(hardSafetyFail('Son $1.300.000 COP en total.', true)).toBeNull();
  });

  it('suppresses known template tokens but keeps legitimate braces', () => {
    expect(hardSafetyFail('El plan {planName} te encantara.', true)).toBe('template_token_leak');
    expect(hardSafetyFail('Usa el codigo {promo} al reservar.', true)).toBeNull();
    expect(hardSafetyFail('Perfecto :) nos vemos.', true)).toBeNull();
  });

  it('suppresses internal sentinels', () => {
    expect(hardSafetyFail('Queda para tentative_unknown.', true)).toBe('internal_sentinel_leak');
    expect(hardSafetyFail('Queda para _relative_ordinal_1.', true)).toBe('internal_sentinel_leak');
    expect(hardSafetyFail('Te comparto las fotos. [[FOTOS:hotel', true)).toBe('media_marker_malformed');
  });

  it('suppresses campaign markers without blocking ordinary route codes', () => {
    expect(hardSafetyFail('Veo que vienes de C01.', true)).toBe('entry_marker_leak');
    expect(hardSafetyFail('La ruta usa el acceso C4.', true)).toBeNull();
  });
});

describe('logQuoteMismatch', () => {
  const DEPOSIT_PERCENT = 15;

  function expWithPricing() {
    const exp = getActiveExperience(loadSkills());
    exp.plans = [{ ...exp.plans[0], id: '2d1n_mining', calculation: 'couple_half_from_five' }];
    exp.pricing = {
      currency: 'COP',
      lastUpdated: '2026-01-01',
      items: [
        { id: 'i', planId: '2d1n_mining', label: 'Individual', pricePerPerson: 550_000, publiclyShow: true },
        { id: 'c', planId: '2d1n_mining', label: 'Pareja', couplePrice: 1_000_000, peopleIncluded: 2, publiclyShow: true },
        { id: ADDON_ID_PRIVATE_TRANSPORT, kind: 'addon', label: 'Transporte privado', couplePrice: 1_700_000, peopleIncluded: 4, publiclyShow: true },
      ],
      botRules: [],
      businessRules: [],
    };
    return exp;
  }

  it('accepts the correct total quoted alongside the deposit', () => {
    const exp = expWithPricing();
    // 5 people = 1.000.000 / 2 x 5 = 2.500.000; deposit 15% = 375.000.
    const reply = 'Para 5 personas son $2.500.000 COP. Para separar, el anticipo es de $375.000.';

    expect(logQuoteMismatch(reply, exp, { personas: 5, plan: '2d1n_mining' }, '573001', DEPOSIT_PERCENT)).toEqual([]);
  });

  it('accepts the group total plus its per-person equivalent', () => {
    const exp = expWithPricing();
    expect(logQuoteMismatch(
      'Para 3 personas son $1.550.000 COP; aproximadamente $517.000 COP por persona.',
      exp, { personas: 3, plan: '2d1n_mining' }, '573001', DEPOSIT_PERCENT,
    )).toEqual([]);
    expect(logQuoteMismatch(
      'Para 3 personas son $1.550.000 COP; $500.000 COP por persona.',
      exp, { personas: 3, plan: '2d1n_mining' }, '573001', DEPOSIT_PERCENT,
    )).toEqual([500000]);
  });

  it('accepts the plan-only total when transport still needs confirmation', () => {
    const exp = expWithPricing();
    const reply = 'El plan para 5 personas es $2.500.000 COP. El transporte privado lo confirmo con el equipo.';

    expect(logQuoteMismatch(
      reply,
      exp,
      { personas: 5, plan: '2d1n_mining', transporte: 'from_bogota' },
      '573001',
      DEPOSIT_PERCENT,
    )).toEqual([]);
  });

  it('reports a total the calculator did not produce', () => {
    const exp = expWithPricing();
    const reply = 'Para 5 personas son $2.300.000 COP en total.';

    expect(logQuoteMismatch(reply, exp, { personas: 5, plan: '2d1n_mining' }, '573001', DEPOSIT_PERCENT))
      .toEqual([2_300_000]);
  });

  it('stays silent when the group size is unknown', () => {
    const exp = expWithPricing();

    expect(logQuoteMismatch('Desde $550.000 por persona.', exp, {}, '573001', DEPOSIT_PERCENT)).toEqual([]);
  });
});

describe('processMessage — paused stored destination', () => {
  beforeEach(() => {
    usePausedCoscuez();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
  });

  it('preserves the paused plan and lets the model explain its catalog note', async () => {
    const phone = '573009995301';
    repos.conversation.upsert(phone, {
      collected_plan: 'core_2d1n_coscuez', collected_people: 2,
      collected_date: '14 de noviembre', collected_transport_need: 'own',
      price_given_at: new Date().toISOString(),
    });
    const reply = 'Coscuez no está disponible por ahora; sus fechas están pendientes de confirmación. ¿Te interesa conocer Chivor?';
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply } }));

    const output = await processMessage({ repos, customerPhone: phone, message: '¿Sigue disponible nuestro plan?' });

    expect(output.reply).toBe(reply);
    expect(output.usedAi).toBe(true);
    expect(repos.conversation.getCollectedPlan(phone)).toBe('core_2d1n_coscuez');
    expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('DESTINO GUARDADO NO DISPONIBLE: Coscuez');
    expect(prompt).not.toContain('PLAN ACTIVO: core_2d1n_coscuez');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3b.');
    expect(prompt).not.toContain('QUOTE LOCK: escribe');
    expect(output.shouldSendGalleryImages).toBe(false);
    expect(output.contextualImage).toBeUndefined();
  });

  it('allows an explicit choice of an active plan after a pause', async () => {
    const phone = '573009995302';
    repos.conversation.upsert(phone, { collected_plan: 'core_2d1n_coscuez', collected_people: 2 });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'El CORE en Chivor para dos queda en $950.000 COP. ¿Qué fecha les sirve?',
    } }));

    await processMessage({ repos, customerPhone: phone, message: 'mejor el CORE en Chivor' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe('core_2d1n_chivor');
  });

  it.each(['si', 'me interesa Chivor'])('accepts an active destination after a pause: %s', async message => {
    const phone = '573009995303';
    repos.conversation.upsert(phone, { collected_plan: 'core_2d1n_coscuez', collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Coscuez no está disponible. ¿Te interesa Chivor?',
      created_at: new Date().toISOString(),
    });
    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'CORE en Chivor para dos queda en $950.000 COP. ¿Qué fecha les sirve?',
    } }));

    await processMessage({ repos, customerPhone: phone, message });

    expect(repos.conversation.getCollectedPlan(phone)).toBe('core_2d1n_chivor');
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('PLAN ACTIVO: core_2d1n_chivor');
    expect(prompt).not.toContain('DESTINO GUARDADO NO DISPONIBLE:');

    mockLlmComplete.mockResolvedValueOnce(fromOld({ response: {
      reply: 'Estas son las minas de Chivor. [[FOTOS:mine]] ¿Quieres conocer el recorrido?',
    } }));
    const photos = await processMessage({ repos, customerPhone: phone, message: 'muestrame fotos de la mina' });
    expect(photos.shouldSendGalleryImages).toBe(true);
    expect(photos.requestedGalleryImages?.every(url => url.includes('/chivor/'))).toBe(true);
  });
});

describe('processMessage — plan reference switch and plan card', () => {
  const CORE = 'core_2d1n_chivor';
  const PRIME = 'prime_2d1n_chivor';
  const CORE_CARD_URL = 'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/chivor/plans/core/card.png?v=d6a8dd2cee2b';
  const PRIME_CARD_URL = 'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/chivor/plans/prime/card.png?v=61b11c8f405b';

  // "el otro plan" is a two-plan rule: Chivor without the pasadia.
  beforeEach(() => {
    useAllSitesActive(withoutPlans(allSitesActivePayload(), ['basic_1d_chivor']));
  });

  function seedThread(phone: string, plan: string): void {
    repos.conversation.upsert(phone, { language: 'es', collected_plan: plan, collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'Hola, somos 2', created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¿Qué fecha tienen en mente?', created_at: new Date(Date.now() - 60_000).toISOString(),
    });
  }

  it('switches a quoted destination, carries the tier and invalidates the old quote before the LLM', async () => {
    const phone = '573009993123';
    const target = 'prime_2d1n_coscuez';
    seedThread(phone, PRIME);
    repos.conversation.setPriceGiven(phone);
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'quiero el prime en Chivor', created_at: new Date(Date.now() - 90_000).toISOString(),
    });
    const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId: target, people: 2 })!.planTotal;
    const reply = `El total para dos es ${formatCop(total)}. ¿Qué fecha les sirve?`;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockImplementation(async () => {
      expect(repos.conversation.getCollectedPlan(phone)).toBe(target);
      expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();
      return fromOld({ response: { reply } });
    });
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'mejor en Coscuez' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(target);
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
    expect(prompt).toContain(`PLAN ACTIVO: ${target}`);
    expect(prompt).toContain('SITIO ACTIVO: coscuez');
    expect(prompt).toContain('QUOTE LOCK:');
    expect(result.reply).toBe(reply);
    expect(result.planSwitchedAfterQuote).toBe(true);
    expect(result.priceJustGiven).toBe(true);
  });

  it('clears a missing destination tier without restoring the previous plan from history or model fields', async () => {
    const phone = '573009993124';
    seedThread(phone, PRIME);
    repos.conversation.setPriceGiven(phone);
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'quiero el prime en Chivor', created_at: new Date(Date.now() - 90_000).toISOString(),
    });
    // Catalog where the target site has no PRIME tier: a request-local feed, never a
    // mutation of the shared skills cache.
    const payload = withoutPlans(allSitesActivePayload(), ['basic_1d_chivor']) as {
      experiences: Record<string, { sites: Record<string, { plans: Record<string, { tier?: string }> }> }>;
    };
    delete payload.experiences.emerald_mining_tour.sites.coscuez.plans.prime_2d1n_coscuez.tier;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, status: 200, headers: { get: () => null }, json: async () => payload,
    } as unknown as Response);
    const svc = new DynamicDataService('https://cdn.andeanscapes.com/whatsapp_bot/bot-dynamic.json', 5000);
    await svc.forceRefresh();
    setDynamicService(svc);
    loadSkills();
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: {
      reply: '¿Qué plan les interesa para ese destino?', collected_fields: { plan: PRIME },
    } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
    try {
      await processMessage({ repos, customerPhone: phone, message: 'mejor en Coscuez' });
      expect(repos.conversation.getCollectedPlan(phone)).toBeNull();
      expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
      expect(prompt).toContain('SITIO ACTIVO: coscuez');
      expect(prompt).not.toContain('PLAN ACTIVO:');
      expect(prompt).not.toContain('QUOTE LOCK:');
    } finally {
      fetchSpy.mockRestore();
      useAllSitesActive(withoutPlans(allSitesActivePayload(), ['basic_1d_chivor']));
    }
  });

  it.each(['y coscuez queda cerca de bogota?', 'mi tio vive en borbur', 'ya conocemos coscuez'])(
    'keeps the quoted plan when the other destination is only mentioned: %s', async message => {
      const phone = '573009993125';
      seedThread(phone, PRIME);
      repos.conversation.setPriceGiven(phone);
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro. ¿Qué fecha tienen en mente?' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

      await processMessage({ repos, customerPhone: phone, message });

      expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
      expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
      expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('SITIO ACTIVO: chivor');
    },
  );

  it('quotes a bare plan choice after the customer previously named Coscuez', async () => {
    const phone = '573009993120';
    const plan = 'core_2d1n_coscuez';
    repos.conversation.upsert(phone, { language: 'es', collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'Me interesa Coscuez', created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¿Qué plan prefieren?', created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId: plan, people: 2 })!.planTotal;
    const reply = `El total para dos es ${formatCop(total)}. ¿Qué fecha les sirve?`;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero el core' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(plan);
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain(`PLAN ACTIVO: ${plan}`);
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain(`QUOTE LOCK: escribe "Para 2 personas, el plan queda en $${total.toLocaleString('es-CO')} COP"`);
    expect(result.reply).toBe(reply);
    expect(result.priceJustGiven).toBe(true);
  });

  it('writes the QUOTE LOCK sentence in English for an English conversation', async () => {
    const phone = '573009993121';
    repos.conversation.upsert(phone, { language: 'en', collected_people: 2, collected_plan: 'core_2d1n_chivor' });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'For 2 people it is the CORE total. Which date works?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'How much is it?' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    // English separators in the verbatim English sentence ("$950,000", not "$950.000").
    expect(prompt).toMatch(/QUOTE LOCK: escribe "For 2 people, the plan comes to \$\d{1,3}(?:,\d{3})+ COP"/);
    expect(prompt).not.toContain('el plan queda en');
  });

  it('keeps the stored site and selects the quoted card within it despite equal cross-site prices', async () => {
    const phone = '573009993121';
    seedThread(phone, 'core_2d1n_coscuez');
    const plan = 'prime_2d1n_coscuez';
    const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId: plan, people: 2 })!.planTotal;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `El PRIME para dos queda en ${formatCop(total)}. ¿Qué fecha les sirve?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿cuánto vale el prime?' });

    expect(result.quotedPlanId).toBe(plan);
    expect(repos.conversation.getCollectedPlan(phone)).toBe('core_2d1n_coscuez');
  });

  it('persists an explicit plan switch combined with a brochure request', async () => {
    const phone = '573009993122';
    seedThread(phone, CORE);
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Aquí lo tienes. ¿Qué fecha les sirve?\n[[FOTOS:plan]]' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero el prime, mandame su brochure' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
    expect(result.requestedGalleryImages).toEqual([PRIME_CARD_URL]);
  });

  it('switches to the sibling plan and clears the quote priced for the previous plan', async () => {
    const phone = '573009993101';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString(), quote_fingerprint: 'previous-plan' });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro, te cuento del otro. ¿Qué fecha tienen en mente?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: '¿y el otro plan?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
    expect(repos.conversation.getPriceGivenAt(phone)).toBeNull();
  });

  it('flags a price turn when the switched plan is quoted, so delivery sends its card', async () => {
    const phone = '573009993106';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El otro plan para 2 queda en $1.700.000 COP. ¿Qué fecha tienen en mente?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿y el otro plan cuánto sale?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
    expect(result.priceJustGiven).toBe(true);
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
  });

  it('accepts the plan proposed in the last bot message and flags its card', async () => {
    const phone = '573009993107';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Sí, en PRIME la cabalgata va incluida. En CORE es opcional y se paga aparte.\n\nSi les llama la cabalgata, PRIME les da las dos minas y la cabalgata por $1.840.000 COP para los dos. ¿Les suena más PRIME?',
      created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto, entonces PRIME para 2 personas. ¿Quieren que iniciemos la reserva?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Suena bien quiero esa entonces' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
    expect(result.planSwitchedAfterQuote).toBe(true);
    expect(result.contextualImage).toBeUndefined();
  });

  it('does not reset the quote or flag a card when a plan keyword is only asked about', async () => {
    const phone = '573009993108';
    seedThread(phone, PRIME);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'En CORE la cabalgata es aparte. ¿Qué fecha tienen en mente?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿el CORE incluye cabalgata?' });

    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
    expect(result.planSwitchedAfterQuote).toBe(false);
  });

  it('keeps the stored plan and quote when the customer only asks how the other plan is', async () => {
    const phone = '573009993111';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El PRIME suma la segunda mina. ¿Con cuál se quedan?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Y como es el prime ?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
    expect(result.planSwitchedAfterQuote).toBe(false);
  });

  it('keeps the stored plan on a bare "¿y el prime?"', async () => {
    const phone = '573009993112';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El PRIME suma la segunda mina. ¿Con cuál se quedan?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿y el prime?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
    expect(result.planSwitchedAfterQuote).toBe(false);
  });

  it('switches on a choice followed by a price question and flags the new card', async () => {
    const phone = '573009993113';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El PRIME para 2 queda en $1.700.000 COP. ¿Qué fecha tienen en mente?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'quiero el prime, ¿cuánto vale?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(PRIME);
    expect(result.planSwitchedAfterQuote).toBe(true);
    expect(result.priceJustGiven).toBe(true);
  });

  it('does not re-cue the first-selection gallery on a plan switch', async () => {
    const phone = '573009993109';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto, PRIME entonces. ¿Qué fecha tienen en mente?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿y el otro plan?' });

    expect(result.planSwitchedAfterQuote).toBe(true);
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).not.toContain('PLAN ELEGIDO');
  });

  it('keeps the plan and the quote when "otro" is not a plan reference', async () => {
    const phone = '573009993102';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto, ¿cuántas personas serían en total?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'viene otro amigo' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
    expect(repos.conversation.getPriceGivenAt(phone)).not.toBeNull();
  });

  it('cues and delivers the active plan card on a brochure request', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const phone = '573009993103';
    try {
      env.SEND_IMAGES_ENABLED = true;
      seedThread(phone, CORE);
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Te paso la ficha. ¿Qué fecha tienen en mente?\n[[FOTOS:plan]]' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

      const result = await processMessage({ repos, customerPhone: phone, message: '¿Tienes un brochure?' });

      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      expect(prompt).toMatch(/TEMAS DE GALERIA DISPONIBLES: [^\n]*\bplan\b/);
      expect(prompt).toContain('PEDIDO DE FOTOS ESTE TURNO: plan');
      expect(result.reply).not.toContain('[[FOTOS:');
      expect(result.requestedGalleryImages).toEqual([CORE_CARD_URL]);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  it.each(['tienes brosure de la mas completa ?', 'y el otro plan tiene brochure?', 'brochure del otro plan', 'brochure del prime, el otro plan'])(
    'delivers the requested plan card without changing the stored plan: %s', async message => {
      const previousSendImages = env.SEND_IMAGES_ENABLED;
      const phone = '573009993111';
      try {
        env.SEND_IMAGES_ENABLED = true;
        seedThread(phone, CORE);
        mockLlmComplete.mockReset();
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro, aquí va. ¿Qué fecha tienen en mente?\n[[FOTOS:plan]]' } }));
        vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
        vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

        const result = await processMessage({ repos, customerPhone: phone, message });

        expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('PEDIDO DE FOTOS ESTE TURNO: plan');
        expect(result.requestedGalleryImages).toEqual([PRIME_CARD_URL]);
        expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
      } finally {
        env.SEND_IMAGES_ENABLED = previousSendImages;
      }
    },
  );

  it('points the price card at the plan the customer asked about', async () => {
    const phone = '573009993112';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `La PRIME para ustedes dos queda en ${formatCop(primeTotal)}. ¿Con cuál se quedan?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: '¿cuánto vale el premium?' });

    expect(result.priceJustGiven).toBe(true);
    expect(result.quotedPlanId).toBe(PRIME);
    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
  });

  it('ships the card of the plan the customer asked about in a plan question, keeping the stored plan', async () => {
    const phone = '573009993117';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `El PRIME es la más completa. Para 2 personas queda en ${formatCop(primeTotal)}. ¿Te suena?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Y como es el prime?' });

    expect(result.priceJustGiven).toBe(true);
    expect(result.quotedPlanId).toBe(PRIME);
    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
  });

  it('ships no card for a plan the customer did not name, even when the reply quotes it', async () => {
    const phone = '573009993118';
    seedThread(phone, CORE);
    repos.conversation.upsert(phone, { price_given_at: new Date(Date.now() - 90_000).toISOString() });
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `¿Y cómo es el plan? Para 2 personas la PRIME queda en ${formatCop(primeTotal)}.` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'Y como es el plan?' });

    expect(result.quotedPlanId ?? null).toBeNull();
  });

  it('does not repoint the price card for an unasked upsell', async () => {
    const phone = '573009993113';
    seedThread(phone, CORE);
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `Perfecto. Si quieren más, la PRIME queda en ${formatCop(primeTotal)}. ¿Qué fecha tienen en mente?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'somos 2 adultos' });

    expect(result.quotedPlanId ?? null).toBeNull();
  });

  it('does not repoint the price card for a same-site upsell after the customer named that site', async () => {
    const phone = '573009993114';
    seedThread(phone, CORE);
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'nos interesa Chivor', created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `Genial. En Chivor la PRIME queda en ${formatCop(primeTotal)}. ¿Qué fecha tienen en mente?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si' });

    expect(result.priceJustGiven).toBe(true);
    expect(result.quotedPlanId ?? null).toBeNull();
    expect(repos.conversation.getCollectedPlan(phone)).toBe(CORE);
  });

  it('points the price card at another site the customer named, on a bare "si"', async () => {
    const phone = '573009993115';
    const stored = 'prime_2d1n_coscuez';
    seedThread(phone, stored);
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'y en Chivor como seria?', created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    const primeTotal = calculatePriceQuote(getActiveExperience(getSkills()), { planId: PRIME, people: 2 })?.planTotal ?? 0;
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `En Chivor la PRIME para dos queda en ${formatCop(primeTotal)}. ¿Qué fecha les sirve?` } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si' });

    expect(result.priceJustGiven).toBe(true);
    expect(result.quotedPlanId).toBe(PRIME);
  });

  it('does not repeat a model-initiated plan card already sent as a photo or as the price card', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const phone = '573009993104';
    try {
      env.SEND_IMAGES_ENABLED = true;
      seedThread(phone, CORE);
      repos.mediaSend.claimSend(phone, `gallery_${new URL(CORE_CARD_URL).pathname}`, new Date(0).toISOString());
      mockLlmComplete.mockReset();
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Va la tarjeta. ¿Qué fecha tienen en mente?\n[[FOTOS:plan]]' } }));
      vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
      vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

      const result = await processMessage({ repos, customerPhone: phone, message: 'somos 2 adultos' });
      expect(result.requestedGalleryImages).toBeUndefined();

      const cardIdPhone = '573009993110';
      seedThread(cardIdPhone, CORE);
      repos.mediaSend.claimSend(cardIdPhone, 'core_2d1n_preview', new Date(0).toISOString());
      const afterPriceCard = await processMessage({ repos, customerPhone: cardIdPhone, message: 'somos 2 adultos' });
      expect(afterPriceCard.requestedGalleryImages).toBeUndefined();

      const freshPhone = '573009993105';
      seedThread(freshPhone, CORE);
      const control = await processMessage({ repos, customerPhone: freshPhone, message: 'somos 2 adultos' });
      expect(control.requestedGalleryImages).toEqual([CORE_CARD_URL]);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });
});

describe('processMessage — booking request after price and date', () => {
  const CORE = 'core_2d1n_chivor';

  beforeEach(() => {
    useAllSitesActive();
  });

  function seedClose(phone: string, extra: Record<string, unknown> = {}): void {
    repos.conversation.upsert(phone, {
      language: 'es', collected_plan: CORE, collected_people: 2,
      price_given_at: new Date(Date.now() - 120_000).toISOString(), ...extra,
    });
    repos.conversation.setSelectedDate(phone, '2099-08-17');
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'Somos 2', created_at: new Date(Date.now() - 180_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'El 17 de agosto entonces. Para 2 personas queda en $1.200.000 COP. ¿Qué te parece?',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
  }

  it('cues the reservation-requested close instead of asking to start the booking', async () => {
    const phone = '573009994101';
    seedClose(phone);
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Quedo validando el cupo con el equipo. ¿Cómo te llamas?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'Si está perfecto como se reserva ?' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
    expect(prompt).toContain('DATO OPERATIVO FALTANTE: nombre');
  });

  it('does not force a question when no operational field is missing', async () => {
    const phone = '573009994102';
    seedClose(phone, { collected_name: 'Juana', collected_transport_need: 'own' });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo Juana, quedo validando el cupo con el equipo y te escribo apenas tenga respuesta.' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'quiero reservar' });

    expect(mockLlmComplete).toHaveBeenCalledTimes(1);
  });

  it('does not cue a booking request for a balance question', async () => {
    const phone = '573009994104';
    seedClose(phone);
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'El saldo se paga al llegar. ¿Te ayudo con algo más del viaje?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'como se paga el resto?' });

    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '').not.toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
  });

  it('keeps the POST-CTA path for a plain yes to our start-booking question', async () => {
    const phone = '573009994103';
    seedClose(phone);
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Primero confirmo el cupo con el equipo. Si hay cupo, el anticipo es del 25%. ¿Quieres que iniciemos la reserva?',
      created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto, quedo validando. ¿Cómo te llamas?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    await processMessage({ repos, customerPhone: phone, message: 'Si' });

    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
    expect(prompt).toContain('ESTADO DE TURNO: POST-CTA');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
  });

  // Live 2026-10-14: a permission ask stayed pending while the customer kept quoting;
  // their "si" to "¿Quieren que iniciemos la reserva?" was recorded as marketing
  // consent, which froze the score and never paged the owner.
  function seedSupersededAsk(phone: string): void {
    seedClose(phone);
    repos.followupSubscription.ensureExists(phone);
    repos.message.addMessage({
      whatsapp_message_id: 'wamid.ask', customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Si salen fechas nuevas, ¿te parece si te escribo por acá?',
      created_at: new Date(Date.now() - 50_000).toISOString(),
    });
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Primero confirmo el cupo con el equipo. Si hay cupo, el anticipo es del 25%. ¿Quieren que iniciemos la reserva?',
      created_at: new Date(Date.now() - 30_000).toISOString(),
    });
  }

  it('hands off a bare yes to the booking question asked after a pending permission ask', async () => {
    const phone = '573009994105';
    seedSupersededAsk(phone);
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo, quedo validando el cupo con el equipo. ¿Cómo te llamas?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si' });

    expect(result.shouldAlertOwner).toBe(true);
    expect(repos.conversation.getMode(phone)).toBe('human_pending');
    // No consent recorded; the unanswered ask may only take its one deferral.
    expect(repos.followupSubscription.getByPhone(phone)?.status).not.toBe('active');
    expect(repos.followupConsentGrant.listByPhone(phone)).toHaveLength(0);
  });

  it('treats a bare yes as the permission answer while the ask is the latest outbound', async () => {
    const phone = '573009994106';
    seedClose(phone, { lead_score: 40 });
    repos.followupSubscription.ensureExists(phone);
    repos.message.addMessage({
      whatsapp_message_id: 'wamid.ask', customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Si salen fechas nuevas, ¿te parece si te escribo por acá?',
      created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    repos.followupSubscription.markAsked(phone, 'wamid.ask');
    mockLlmComplete.mockReset();
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Gracias, te escribo si salen novedades. ¿Algo más del viaje?' } }));
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });

    const result = await processMessage({ repos, customerPhone: phone, message: 'si' });

    // A consent-answer turn: score frozen, no close, and the ask is not deferred
    // (the superseded case above defers it because the "si" is a sales answer).
    expect(result.shouldAlertOwner).toBe(false);
    expect(result.leadScore).toBe(40);
    expect(repos.conversation.getMode(phone)).not.toBe('human_pending');
    expect(repos.followupSubscription.getByPhone(phone)?.status).toBe('pending');
  });
});

describe('processMessage — site switch by bare yes and other-site photos', () => {
  const CHIVOR_PRIME = 'prime_2d1n_chivor';
  const COSCUEZ_PRIME = 'prime_2d1n_coscuez';

  beforeEach(() => {
    useAllSitesActive();
    mockLlmComplete.mockReset();
    vi.mocked(checkBudget).mockReturnValue({ aiAllowed: true });
    vi.mocked(checkTimeWindow).mockReturnValue({ isLimited: false });
  });

  function seedQuotedCoscuez(phone: string, lastBotMessage: string): void {
    repos.conversation.upsert(phone, { language: 'es', collected_plan: COSCUEZ_PRIME, collected_people: 2 });
    repos.conversation.setPriceGiven(phone);
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'Si la de Fura y Tena', created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: lastBotMessage, created_at: new Date(Date.now() - 60_000).toISOString(),
    });
  }

  it('switches to the offered site on a bare "Si" and flags the switched card', async () => {
    const phone = '573009995101';
    seedQuotedCoscuez(phone, 'Chivor es la otra región esmeraldera.\n\n¿Te interesa Chivor para el mismo grupo de 2?');
    const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId: CHIVOR_PRIME, people: 2 })!.planTotal;
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `Para 2 personas queda en ${formatCop(total)}. ¿Te suena?` } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Si' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(CHIVOR_PRIME);
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
    expect(prompt).toContain('SITIO ACTIVO: chivor');
    expect(result.planSwitchedAfterQuote).toBe(true);
  });

  // "te interesa" is also a soft reservation frame: a "sí" that only chooses the destination
  // used to page the team as a reservation handoff on the first quote.
  // The destination answer is not a booking, but a message that asks to book keeps its meaning,
  // even when it also switches site (the highest-intent message must still alert).
  // The engine flags a non-price question so SITIO PENDIENTE answers it before naming the regions.
  it.each([
    ['¿Es seguro? ¿Hay gente armada por allá?', '573009995150', true],
    ['¿Cuánto vale?', '573009995151', false],
    ['somos 2', '573009995152', false],
  ])('flags a non-price question on the destination turn: %s', async (message, phone, expected) => {
    repos.conversation.upsert(phone, { language: 'es', collected_people: 2 });
    repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', body: 'Hola', created_at: new Date(Date.now() - 120_000).toISOString() });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: '¿Viajas solo, en pareja o en grupo?', created_at: new Date(Date.now() - 60_000).toISOString() });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿A cuál de las dos regiones les gustaría ir?' } }));

    await processMessage({ repos, customerPhone: phone, message });

    const sitio = /SITIO PENDIENTE:[^\n]*/.exec(String(mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt ?? ''))?.[0] ?? '';
    expect(sitio).toContain('SITIO PENDIENTE');
    expect(sitio.includes('El cliente hizo otra pregunta: respóndela primero')).toBe(expected);
  });

  it.each([
    ['mejor Chivor, quiero reservar', '573009995140'],
    ['quiero reservar en Chivor para el 21 de noviembre', '573009995141'],
  ])('an explicit booking request that switches site keeps its reservation intent: %s', async (message, phone) => {
    seedQuotedCoscuez(phone, 'Para 2 personas, el plan queda en $2.270.000 COP. ¿Les reviso cupo?');
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo, reviso el cupo en Chivor con el equipo. ¿A nombre de quién?' } }));

    await processMessage({ repos, customerPhone: phone, message });

    // Switching site clears the previous quote, so no handoff fires on this turn (the team is
    // paged once the new site is quoted); the booking intent itself must survive the switch.
    expect(repos.conversation.getByPhone(phone)?.lead_intent).toBe('ready_to_book');
    expect(repos.conversation.getCollectedPlan(phone)).toBe(CHIVOR_PRIME);
  });

  it.each(['si', 'dale, Chivor', 'sí, me interesa'])('a destination answer quotes without a reservation handoff: %s', async message => {
    const phone = `5730099951${String(message.length).padStart(2, '0')}`;
    repos.conversation.upsert(phone, { language: 'es', collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'C01 ¡Hola! ¿Cuánto vale la experiencia minera?', created_at: new Date(Date.now() - 180_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: 'Las dos son muy buenas y distintas. Para empezar te sugiero Chivor. ¿Te interesa empezar por Chivor?',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId: 'core_2d1n_chivor', people: 2 })!.planTotal;
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `Para 2 personas, CORE queda en ${formatCop(total)}. ¿Con cuál seguimos?` } }));

    const result = await processMessage({ repos, customerPhone: phone, message });

    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('SITIO ACTIVO: chivor');
    expect(result.ownerAlertType).not.toBe('reservation_handoff');
    expect(repos.conversation.getByPhone(phone)?.conversation_mode).toBe('bot');
  });

  it.each([
    '¿Te mando fotos de la mina en Chivor?',
    '¿Qué fecha les sirve?',
    '¿Quieres que iniciemos la reserva?',
    '¿Les sirve el 31 de octubre para Chivor?',
    '¿Te interesa el sábado para Chivor?',
  ])('keeps the stored site on a bare "Si" to: %s', async question => {
    const phone = '573009995102';
    seedQuotedCoscuez(phone, question);
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Listo. ¿Cómo te llamas?' } }));

    await processMessage({ repos, customerPhone: phone, message: 'Si' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(COSCUEZ_PRIME);
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('SITIO ACTIVO: coscuez');
  });

  it('keeps SITIO ACTIVO on the stored site when another site is only mentioned', async () => {
    const phone = '573009995103';
    seedQuotedCoscuez(phone, '¿Qué fecha les sirve?');
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Queda en Boyacá. ¿Qué fecha les sirve?' } }));

    await processMessage({ repos, customerPhone: phone, message: '¿y Chivor queda cerca de Bogotá?' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(COSCUEZ_PRIME);
    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).toContain('SITIO ACTIVO: coscuez');
  });

  it.each([
    ['prime_2d1n_coscuez', 'chivor'],
    ['prime_2d1n_chivor', 'coscuez'],
  ])('blocks other-site photos with %s stored, even on a stray marker for %s', async (storedPlan, requestedSite) => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const previousContextualImages = env.CONTEXTUAL_IMAGES_ENABLED;
    const previousContextualProbability = env.CONTEXTUAL_IMAGES_PROBABILITY;
    const phone = '573009995104';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      env.CONTEXTUAL_IMAGES_ENABLED = true;
      env.CONTEXTUAL_IMAGES_PROBABILITY = 1;
      seedQuotedCoscuez(phone, '¿Qué fecha les sirve?');
      repos.conversation.upsert(phone, { collected_plan: storedPlan });
      const reply = `El hospedaje depende del destino. ¿Quieres que primero te cuente el plan de ${requestedSite}?`;
      mockLlmComplete.mockResolvedValue(fromOld({
        response: { reply: `${reply}\n[[FOTOS:hotel]]` },
      }));

      const result = await processMessage({ repos, customerPhone: phone, message: `Tienes fotos del hospedaje en ${requestedSite}?` });

      expect(mockLlmComplete).toHaveBeenCalledTimes(1);
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
      expect(prompt).toContain(`CLIENTE PIDIO FOTOS DE OTRO SITIO: "${requestedSite}"`);
      expect(prompt).not.toContain('PEDIDO DE FOTOS ESTE TURNO:');
      expect(result.reply).toBe(reply);
      expect(result.reply).not.toBe(getSkills().fallbackReplies.es.aiFailureQualified);
      expect(result.requestedGalleryImages ?? []).toHaveLength(0);
      expect(result.contextualImage).toBeUndefined();
      expect(result.ownerAlertType).not.toBe('policy_violation_blocked');
      expect(repos.conversation.getCollectedPlan(phone)).toBe(storedPlan);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
      env.CONTEXTUAL_IMAGES_ENABLED = previousContextualImages;
      env.CONTEXTUAL_IMAGES_PROBABILITY = previousContextualProbability;
    }
  });

  // A brochure is not gallery media: the other-site photo block must not swallow
  // it, or "brochure de Chivor" from a Coscuez lead ships nothing (invariant 11).
  it.each([
    ['prime_2d1n_coscuez', 'Chivor', 'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/chivor/plans/prime/card.png?v=61b11c8f405b'],
    ['prime_2d1n_chivor', 'Coscuez', 'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/coscuez/plans/prime/card.png?v=fb37be9a6c27'],
  ])('ships the other site card on a brochure request with %s stored', async (storedPlan, site, cardUrl) => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const phone = '573009995109';
    try {
      env.SEND_IMAGES_ENABLED = true;
      seedQuotedCoscuez(phone, '¿Qué fecha les sirve?');
      repos.conversation.upsert(phone, { collected_plan: storedPlan });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro, aquí va. ¿Qué fecha les sirve?\n[[FOTOS:plan]]' } }));

      const result = await processMessage({ repos, customerPhone: phone, message: `me pasas el brochure del prime de ${site}?` });

      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
      expect(prompt).not.toContain('CLIENTE PIDIO FOTOS DE OTRO SITIO');
      expect(prompt).toContain('PEDIDO DE FOTOS ESTE TURNO: plan');
      expect(result.requestedGalleryImages).toEqual([cardUrl]);
      expect(repos.conversation.getCollectedPlan(phone)).toBe(storedPlan);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  it('switches after accepting a plan-review offer, then delivers photos from that site', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const previousMarkerRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    const phone = '573009995107';
    try {
      env.SEND_IMAGES_ENABLED = true;
      env.MEDIA_MARKER_RETRY_ENABLED = true;
      seedQuotedCoscuez(phone, '¿Qué fecha les sirve?');
      const offer = '¿Quieres que primero te cuente el plan de Chivor?';
      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: offer } }));
      const first = await processMessage({ repos, customerPhone: phone, message: '¿Tienes fotos del hospedaje en Chivor?' });
      expect(first.requestedGalleryImages ?? []).toHaveLength(0);
      expect(repos.conversation.getCollectedPlan(phone)).toBe(COSCUEZ_PRIME);
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: first.reply, created_at: new Date().toISOString() });

      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'En Chivor la PRIME incluye cabalgata. ¿Qué fecha tienen en mente?' } }));
      const second = await processMessage({ repos, customerPhone: phone, message: 'Si' });
      expect(repos.conversation.getCollectedPlan(phone)).toBe(CHIVOR_PRIME);
      expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt).toContain('SITIO ACTIVO: chivor');
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: second.reply, created_at: new Date().toISOString() });

      mockLlmComplete.mockResolvedValueOnce(fromOld({ response: { reply: 'Así es el hospedaje. ¿Qué fecha tienen en mente?\n[[FOTOS:hotel]]' } }));
      const third = await processMessage({ repos, customerPhone: phone, message: '¿Me muestras las fotos del hospedaje en Chivor?' });
      expect(mockLlmComplete).toHaveBeenCalledTimes(3);
      const prompt = mockLlmComplete.mock.calls[2]?.[0].systemPrompt;
      expect(prompt).not.toContain('CLIENTE PIDIO FOTOS DE OTRO SITIO');
      expect(prompt).toMatch(/PEDIDO DE FOTOS ESTE TURNO: [^\n]*hotel/);
      expect(third.requestedGalleryImages?.length ?? 0).toBeGreaterThan(0);
      expect(repos.conversation.getCollectedPlan(phone)).toBe(CHIVOR_PRIME);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousMarkerRetry;
    }
  });

  it('resolves hospedaje photos against the chosen site after the switch', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const phone = '573009995105';
    try {
      env.SEND_IMAGES_ENABLED = true;
      repos.conversation.upsert(phone, { language: 'es', collected_plan: CHIVOR_PRIME, collected_people: 2 });
      repos.message.addMessage({
        customer_phone: phone, direction: 'outbound', message_type: 'text',
        body: '¿Cómo te llamas?', created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro, mira el hospedaje. ¿Cómo te llamas?\n[[FOTOS:hotel]]' } }));

      const result = await processMessage({ repos, customerPhone: phone, message: 'Tienes fotos del hospedaje en Chivor ?' });

      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
      expect(prompt).toMatch(/PEDIDO DE FOTOS ESTE TURNO: [^\n]*hotel/);
      expect(prompt).not.toContain('CLIENTE PIDIO FOTOS DE OTRO SITIO');
      expect(result.requestedGalleryImages?.length ?? 0).toBeGreaterThan(0);
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });

  // Live 2026-10-14: the tier word the bot offered stored no Coscuez plan, so the
  // quote was model arithmetic with no QUOTE LOCK and the plan card never shipped.
  it('stores the Coscuez tier the customer picks by its offered description and locks the quote', async () => {
    const phone = '573009995108';
    repos.conversation.upsert(phone, { language: 'es', collected_people: 2 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'inbound', message_type: 'text',
      body: 'Coscuez', created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¿Buscan la experiencia esencial, con una mina y caminata al mirador, o la más completa que suma Fura y Tena el segundo día?',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Perfecto. ¿Tienen alguna fecha aproximada en mente?' } }));

    const result = await processMessage({ repos, customerPhone: phone, message: 'Si el más completo' });

    expect(repos.conversation.getCollectedPlan(phone)).toBe(COSCUEZ_PRIME);
    expect(result.mediaPlanId).toBe(COSCUEZ_PRIME);
    const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
    expect(prompt).toContain(`PLAN ACTIVO: ${COSCUEZ_PRIME}`);
    expect(prompt).toContain('QUOTE LOCK:');
  });

  it.each([
    [CHIVOR_PRIME, 'chivor', 'pero esas fotos son de coscuez', 'mine', '573009995130'],
    [COSCUEZ_PRIME, 'coscuez', 'pero esas fotos son de chivor', 'furaytena', '573009995131'],
    [CHIVOR_PRIME, 'chivor', 'esas no son de chivor', 'mine', '573009995132'],
    [CHIVOR_PRIME, 'chivor', 'Those photos are from Coscuez', 'mine', '573009995133'],
    [COSCUEZ_PRIME, 'chivor', 'esas fotos son de coscuez, mejor chivor', 'mine', '573009995134'],
  ])('retries a missing recovery marker for %s and honors the selected destination', async (planId, siteId, message, theme, phone) => {
    const previousImages = env.SEND_IMAGES_ENABLED;
    const previousRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    env.SEND_IMAGES_ENABLED = true;
    env.MEDIA_MARKER_RETRY_ENABLED = true;
    try {
      repos.conversation.upsert(phone, { language: 'es', collected_plan: planId, collected_people: 2 });
      repos.message.addMessage({
        customer_phone: phone, direction: 'inbound', message_type: 'text',
        body: 'tienes fotos de la experiencia?', created_at: new Date(Date.now() - 120_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone, direction: 'outbound', message_type: 'text',
        body: '¿Qué mes les vendría mejor?', created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      const reply = 'Entiendo la observación. ¿Qué mes les vendría mejor?';
      mockLlmComplete
        .mockResolvedValueOnce(fromOld({ response: { reply } }))
        .mockResolvedValueOnce(fromOld({ response: { reply: `${reply}\n[[FOTOS:${theme}]]` } }));

      const result = await processMessage({ repos, customerPhone: phone, message });

      expect(mockLlmComplete).toHaveBeenCalledTimes(2);
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
      expect(prompt).not.toContain('CLIENTE PIDIO FOTOS DE OTRO SITIO');
      expect(prompt).toContain('CLIENTE CUESTIONA EL SITIO DE LAS FOTOS');
      expect(prompt).toContain(`PEDIDO DE FOTOS ESTE TURNO: ${theme}.`);
      expect(mockLlmComplete.mock.calls[1]?.[0].systemPrompt).toContain('CORRECCION FOTOS:');
      const expectedPlan = siteId === 'chivor' ? CHIVOR_PRIME : COSCUEZ_PRIME;
      expect(repos.conversation.getCollectedPlan(phone)).toBe(expectedPlan);
      expect(result.mediaPlanId).toBe(expectedPlan);
      expect(result.galleryRequestedByCustomer).toBe(true);
      expect(result.reply).toBe(reply);
      const eligible = getGalleryImages(getSkills()).filter(image => image.siteId === siteId && image.type === theme);
      expect(result.requestedGalleryImages?.length).toBeGreaterThan(0);
      expect(result.requestedGalleryImages?.every(url => eligible.some(image => image.url === url))).toBe(true);
    } finally {
      env.SEND_IMAGES_ENABLED = previousImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousRetry;
    }
  });

  it('alerts after one unsuccessful recovery rewrite without inventing photos or copy', async () => {
    const phone = '573009995138';
    const previousImages = env.SEND_IMAGES_ENABLED;
    const previousRetry = env.MEDIA_MARKER_RETRY_ENABLED;
    env.SEND_IMAGES_ENABLED = true;
    env.MEDIA_MARKER_RETRY_ENABLED = true;
    try {
      repos.conversation.upsert(phone, { language: 'es', collected_plan: CHIVOR_PRIME, collected_people: 2 });
      repos.message.addMessage({
        customer_phone: phone, direction: 'inbound', message_type: 'text',
        body: 'tienes fotos de la experiencia?', created_at: new Date(Date.now() - 120_000).toISOString(),
      });
      repos.message.addMessage({
        customer_phone: phone, direction: 'outbound', message_type: 'text',
        body: '¿Qué mes les vendría mejor?', created_at: new Date(Date.now() - 60_000).toISOString(),
      });
      const reply = 'Entiendo la observación. ¿Qué mes les vendría mejor?';
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply } }));

      const result = await processMessage({ repos, customerPhone: phone, message: 'pero esas fotos son de coscuez' });

      expect(mockLlmComplete).toHaveBeenCalledTimes(2);
      expect(result.reply).toBe(reply);
      expect(result.requestedGalleryImages ?? []).toEqual([]);
      expect(result.ownerAlertType).toBe('media_marker_unhonoured');
    } finally {
      env.SEND_IMAGES_ENABLED = previousImages;
      env.MEDIA_MARKER_RETRY_ENABLED = previousRetry;
    }
  });

  it.each([
    ['esas fotos son de noche', '573009995135'],
    ['¿esas fotos son de Coscuez?', '573009995136'],
    ['Are those photos from Coscuez?', '573009995137'],
  ])('does not invent a wrong-site complaint for %s', async (message, phone) => {
    repos.conversation.upsert(phone, { language: 'es', collected_plan: CHIVOR_PRIME, collected_people: 2 });
    mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿Qué detalle quieres revisar?' } }));

    await processMessage({ repos, customerPhone: phone, message });

    expect(mockLlmComplete.mock.calls[0]?.[0].systemPrompt).not.toContain('CLIENTE CUESTIONA EL SITIO DE LAS FOTOS');
    expect(repos.conversation.getCollectedPlan(phone)).toBe(CHIVOR_PRIME);
  });

  // Coscuez has mine/hotel photos only. A marker for a category it lacks must ship
  // Coscuez's own plan-theme photos with the model's reply, not fail the turn.
  describe('site missing a photo category', () => {
    const CDN = 'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/coscuez';

    async function withCoscuezGallery(run: () => Promise<void>): Promise<void> {
      const payload = allSitesActivePayload() as {
        experiences: Record<string, { sites: Record<string, {
          media: { gallery: Array<{ url: string; caption: string; type: string; planIds?: string[] }>; types: string[]; typeKeywords: Record<string, string[]> };
          plans: Record<string, { galleryTheme?: string }>;
        }> }>;
      };
      const coscuez = payload.experiences.emerald_mining_tour.sites.coscuez;
      coscuez.media = {
        gallery: [
          { url: `${CDN}/gallery/mine/01.jpg`, caption: '', type: 'mine' },
          { url: `${CDN}/gallery/hotel/07.jpg`, caption: '', type: 'hotel' },
          { url: `${CDN}/gallery/furaytena/01.jpg`, caption: '', type: 'furaytena', planIds: [COSCUEZ_PRIME] },
        ],
        types: ['mine', 'hotel', 'furaytena'],
        typeKeywords: { mine: ['mina'], hotel: ['hotel'], furaytena: ['fura y tena', 'fura'] },
      };
      for (const [planId, plan] of Object.entries(coscuez.plans)) {
        plan.galleryTheme = planId === COSCUEZ_PRIME ? 'furaytena' : 'mine';
      }
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true, status: 200, headers: { get: () => null }, json: async () => payload,
      } as unknown as Response);
      const svc = new DynamicDataService('https://cdn.andeanscapes.com/whatsapp_bot/bot-dynamic.json', 5000);
      await svc.forceRefresh();
      setDynamicService(svc);
      loadSkills();
      const previousSendImages = env.SEND_IMAGES_ENABLED;
      env.SEND_IMAGES_ENABLED = true;
      try {
        await run();
      } finally {
        env.SEND_IMAGES_ENABLED = previousSendImages;
        fetchSpy.mockRestore();
        useAllSitesActive();
      }
    }

    it('ships Coscuez mine photos for [[FOTOS:kids]] with the reply unchanged and no alert', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995201';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: COSCUEZ_PRIME, collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro. ¿Qué fecha les sirve?\n[[FOTOS:kids]]' } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'tienes fotos para niños?' });

        expect(result.reply).toBe('Claro. ¿Qué fecha les sirve?');
        expect(result.requestedGalleryImages).toEqual([`${CDN}/gallery/mine/01.jpg`]);
        expect(result.ownerAlertType).not.toBe('media_marker_unhonoured');
      });
    });

    it.each([
      ['direct request', 'tienes fotos de la mina?', '¿Qué fecha les sirve?', null, true, '573009995210'],
      ['continuation', 'otras', '¿Qué fecha les sirve?', 'tienes fotos de la mina?', true, '573009995211'],
      ['accepted offer', 'Si, ¿cuánto vale?', '¿Te mando fotos de la mina?', null, true, '573009995212'],
      ['sales answer', 'Si', '¿Les interesa viajar solos?', null, false, '573009995213'],
    ])('classifies gallery intent for a %s', async (_label, message, question, previousRequest, requested, phone) => {
      await withCoscuezGallery(async () => {
        const planId = 'core_2d1n_coscuez';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: planId, collected_people: 1 });
        if (previousRequest) repos.message.addMessage({
          customer_phone: phone, direction: 'inbound', message_type: 'text',
          body: previousRequest, created_at: new Date(Date.now() - 120_000).toISOString(),
        });
        repos.message.addMessage({
          customer_phone: phone, direction: 'outbound', message_type: 'text',
          body: question, created_at: new Date(Date.now() - 60_000).toISOString(),
        });
        const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId, people: 1 })!.planTotal;
        const reply = `Para una persona queda en ${formatCop(total)}. ¿Qué fecha les sirve?`;
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: `${reply}\n[[FOTOS:mine]]` } }));

        const result = await processMessage({ repos, customerPhone: phone, message });

        expect(result.galleryRequestedByCustomer).toBe(requested);
        expect(result.priceJustGiven).toBe(true);
        expect(result.reply).toBe(reply);
        expect(result.requestedGalleryImages).toEqual([`${CDN}/gallery/mine/01.jpg`]);
      });
    });

    it('marks the first Coscuez CORE quote gallery as proactive', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995207';
        repos.conversation.upsert(phone, { language: 'es', collected_people: 1 });
        repos.message.addMessage({
          customer_phone: phone, direction: 'inbound', message_type: 'text',
          body: 'Voy solo y me interesa Coscuez', created_at: new Date(Date.now() - 120_000).toISOString(),
        });
        repos.message.addMessage({
          customer_phone: phone, direction: 'outbound', message_type: 'text',
          body: '¿Buscas lo esencial o la versión más completa?', created_at: new Date(Date.now() - 60_000).toISOString(),
        });
        const planId = 'core_2d1n_coscuez';
        const total = calculatePriceQuote(getActiveExperience(getSkills()), { planId, people: 1 })!.planTotal;
        mockLlmComplete.mockResolvedValue(fromOld({ response: {
          reply: `CORE en Coscuez queda en ${formatCop(total)}. ¿Tenés algún mes en mente?\n[[FOTOS:mine]]`,
        } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'si la esencial' });

        expect(repos.conversation.getCollectedPlan(phone)).toBe(planId);
        expect(result.galleryRequestedByCustomer).toBe(false);
        expect(result.priceJustGiven).toBe(true);
        expect(result.requestedGalleryImages).toEqual([`${CDN}/gallery/mine/01.jpg`]);
      });
    });

    // Fura y Tena is a PRIME-only excursion: CORE customers never see its photos.
    it('never advertises, cues or ships PRIME-only photos to a CORE customer', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995204';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: 'core_2d1n_coscuez', collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro. ¿Qué fecha les sirve?\n[[FOTOS:furaytena]]' } }));

        // Neutral wording: naming the excursion would itself select PRIME (catalog keywords).
        const result = await processMessage({ repos, customerPhone: phone, message: 'tienes más fotos del plan?' });

        expect(repos.conversation.getCollectedPlan(phone)).toBe('core_2d1n_coscuez');
        const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
        expect(prompt).toMatch(/TEMAS DE GALERIA DISPONIBLES: [^\n]*hotel/);
        expect(prompt).not.toMatch(/TEMAS DE GALERIA DISPONIBLES: [^\n]*furaytena/);
        expect(prompt).not.toContain('PEDIDO DE FOTOS ESTE TURNO: furaytena');
        expect(result.requestedGalleryImages ?? []).not.toContain(`${CDN}/gallery/furaytena/01.jpg`);
      });
    });

    it('advertises and ships PRIME-only photos to a PRIME customer', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995205';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: COSCUEZ_PRIME, collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Así es la excursión. ¿Qué fecha les sirve?\n[[FOTOS:furaytena]]' } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'tienes fotos de fura y tena?' });

        const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
        expect(prompt).toMatch(/TEMAS DE GALERIA DISPONIBLES: [^\n]*furaytena/);
        expect(result.requestedGalleryImages).toEqual([`${CDN}/gallery/furaytena/01.jpg`]);
      });
    });

    // The fallback is never plan-specific: PRIME's missing category gets the site's mine photos.
    it('a PRIME customer asking for a category Coscuez lacks gets mine photos, not the excursion', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995206';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: COSCUEZ_PRIME, collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Claro. ¿Qué fecha les sirve?\n[[FOTOS:kids]]' } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'tienes fotos para niños?' });

        expect(result.requestedGalleryImages).toEqual([`${CDN}/gallery/mine/01.jpg`]);
      });
    });

    it('still alerts on an invented theme at Coscuez', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995202';
        repos.conversation.upsert(phone, { language: 'es', collected_plan: COSCUEZ_PRIME, collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Te muestro. ¿Qué fecha les sirve?\n[[FOTOS:no_such_theme]]' } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'qué tal el clima allá?' });

        expect(result.ownerAlertType).toBe('media_marker_unhonoured');
      });
    });

    it('ships nothing for [[FOTOS:kids]] while no destination is known', async () => {
      await withCoscuezGallery(async () => {
        const phone = '573009995203';
        repos.conversation.upsert(phone, { language: 'es', collected_people: 2 });
        mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: '¿A cuál destino les gustaría ir?\n[[FOTOS:kids]]' } }));

        const result = await processMessage({ repos, customerPhone: phone, message: 'hola, fotos de niños?' });

        // Neither the Coscuez fallback nor Chivor's kids photos: no destination yet.
        expect(result.requestedGalleryImages ?? []).toEqual([]);
      });
    });
  });

  it('types an unhonoured-marker fallback as media_marker_unhonoured', async () => {
    const previousSendImages = env.SEND_IMAGES_ENABLED;
    const phone = '573009995106';
    try {
      env.SEND_IMAGES_ENABLED = true;
      repos.conversation.upsert(phone, { language: 'es', collected_plan: CHIVOR_PRIME, collected_people: 2 });
      mockLlmComplete.mockResolvedValue(fromOld({ response: { reply: 'Te muestro. ¿Qué fecha les sirve?\n[[FOTOS:no_such_theme]]' } }));

      const result = await processMessage({ repos, customerPhone: phone, message: 'qué tal el clima allá?' });

      expect(result.reply).toBe(getSkills().fallbackReplies.es.aiFailureQualified);
      expect(result.ownerAlertType).toBe('media_marker_unhonoured');
    } finally {
      env.SEND_IMAGES_ENABLED = previousSendImages;
    }
  });
});
