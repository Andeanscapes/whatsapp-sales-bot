import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getSkills, loadSkills } from '../../services/skill-loader.js';
import { getActiveExperience, getDynamicPlanImages, getEntrySegment } from '../../services/product-registry.js';
import { findPlanBrochureImage } from '../../services/media-service.js';
import { PRICING_NOT_AVAILABLE } from '../../services/dynamic-data-service.js';
import type { AnalyzerInput, LeadAnalysis } from '../../services/lead-analyzer.js';
import { applyScenarioSeeds, createRunContext, defaultMockResult, runTurn, type MockLlmFunction } from './runner.js';
import { runLifecycleScenario } from './lifecycle-runner.js';
import { evaluateScenario } from './evaluate-scenario.js';
import { buildReport, printReport, writeReport } from './report.js';
import type { Scenario, ScenarioResult } from './schema.js';
import { loadScenarios } from './scenario-loader.js';
import { validateTurnExpectations } from './turn-expectations.js';

const { mockLlmComplete } = vi.hoisted(() => ({
  mockLlmComplete: vi.fn<MockLlmFunction>(() => Promise.resolve(null)),
}));
const { mockAnalyzeLead } = vi.hoisted(() => ({
  mockAnalyzeLead: vi.fn<(input: AnalyzerInput) => Promise<LeadAnalysis | null>>(() => Promise.resolve(null)),
}));

vi.mock('../../services/llm/routed-llm-client.js', () => ({
  RoutedLlmClient: vi.fn().mockImplementation(function () {
    return { complete: mockLlmComplete };
  }),
}));
vi.mock('../../services/budget-guard.js', () => ({ checkBudget: vi.fn(() => ({ aiAllowed: true })) }));
vi.mock('../../services/time-window-policy.js', () => ({
  checkTimeWindow: vi.fn(() => ({ isLimited: false })),
  isWithinServiceWindow: vi.fn(() => true),
}));
vi.mock('../../services/lead-analyzer.js', () => ({ analyzeLead: mockAnalyzeLead }));
vi.mock('../../services/whatsapp-client.js', () => ({ sendText: vi.fn(() => Promise.resolve()) }));

const __dirname = dirname(fileURLToPath(import.meta.url));
const scenariosDir = join(__dirname, 'scenarios');

beforeAll(() => loadSkills());

// The mocked pack reads the frozen CI fixture, whose published dates expire with the
// real clock (2026-11-28 turned "unpublished" on 2026-11-29). Pin today to a day the
// fixture still covers; published dates are filtered when read, not when skills load.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-11-27T15:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

type RunContext = ReturnType<typeof createRunContext>;
type ActiveExperience = ReturnType<typeof getActiveExperience>;

async function runMockedScenario(
  scenario: Scenario,
  phoneSuffix: number,
  extraChecks?: (ctx: RunContext, experience: ActiveExperience) => void,
  results?: ScenarioResult[],
): Promise<void> {
  mockLlmComplete.mockReset();
  mockAnalyzeLead.mockReset();
  mockAnalyzeLead.mockImplementation(async input => {
    const analysis = scenario.turns.find(turn => turn.user === input.latestMessage)?.mockAnalysis;
    return analysis ? {
      ...analysis,
      buyingSignals: [],
      blockers: [],
      rationale: 'conversation eval fixture',
      promptTokens: 10,
      completionTokens: 10,
    } : null;
  });
  mockLlmComplete.mockImplementation(async input => {
    const turn = scenario.turns.find(candidate => candidate.user === input.message);
    return turn ? defaultMockResult(turn.mockReply) : null;
  });

  const ctx = createRunContext({ phoneSuffix });
  const experience = getActiveExperience(getSkills());
  const originalPricingItems = experience.pricing.items;
  const originalPricingRules = experience.pricing.botRules;
  if (scenario.mockPricing) {
    experience.pricing.items = [
      { id: `${scenario.mockPricing.planId}_individual`, planId: scenario.mockPricing.planId, label: 'Individual', pricePerPerson: scenario.mockPricing.individual, publiclyShow: true },
      { id: `${scenario.mockPricing.planId}_couple`, planId: scenario.mockPricing.planId, label: 'Pareja', couplePrice: scenario.mockPricing.couple, publiclyShow: true },
      ...(scenario.mockPricing.privateTransport
        ? [{ id: 'private_transport', kind: 'addon' as const, label: 'Private transport', couplePrice: scenario.mockPricing.privateTransport, publiclyShow: true }]
        : []),
    ];
    experience.pricing.botRules = experience.pricing.botRules.filter(rule => rule !== PRICING_NOT_AVAILABLE);
  }
  let restoreSeeds = (): void => undefined;
  try {
    restoreSeeds = applyScenarioSeeds(ctx, scenario);
    if (scenario.runner === 'lifecycle') {
      ctx.turns.push(...runLifecycleScenario(ctx, scenario));
    } else {
      for (let turnIndex = 0; turnIndex < scenario.turns.length; turnIndex++) {
        ctx.turns.push(await runTurn(ctx, scenario.turns[turnIndex], turnIndex + 1));
        const consentAnswer = scenario.turns[turnIndex].consentAnswer;
        if (consentAnswer === 'affirm' || consentAnswer === 'decline') {
          expect(ctx.repos.followupSubscription.getByPhone(ctx.customerPhone)?.status)
            .toBe(consentAnswer === 'affirm' ? 'active' : 'declined');
        }
      }
    }

    extraChecks?.(ctx, experience);
    expect(validateTurnExpectations(scenario, ctx.turns)).toEqual([]);

    const evaluation = evaluateScenario(scenario, ctx.turns);
    results?.push({
      id: scenario.id,
      score: evaluation.score,
      hardFail: evaluation.hardFail,
      notes: evaluation.notes,
      criteria: evaluation.criteria,
      turnResults: ctx.turns.map(turn => ({
        user: turn.user,
        reply: turn.reply,
        leadScore: turn.processOutput.leadScore,
        shouldAlertOwner: turn.processOutput.shouldAlertOwner,
        shouldSendImage: turn.processOutput.shouldSendImage,
      })),
    });

    expect(evaluation.hardFail, evaluation.notes.join('; ')).toBe(false);
    expect(evaluation.score, scenario.id).toBe(100);
  } finally {
    try {
      restoreSeeds();
    } finally {
      experience.pricing.items = originalPricingItems;
      experience.pricing.botRules = originalPricingRules;
      ctx.destroy();
    }
  }
}

describe('Conversation Quality Eval V2', () => {
  const scenarios = loadScenarios(scenariosDir);
  const results: ScenarioResult[] = [];

  it.each(['deterministic', 'live'] as const)('replays context only in live mode (%s)', async mode => {
    const ctx = createRunContext({ phoneSuffix: 900 });
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    mockLlmComplete.mockResolvedValue(defaultMockResult('¿Cuántas personas viajarían?'));
    try {
      await runTurn(ctx, { user: 'Hola', mockReply: '¿Cuántas personas viajarían?', replay: true }, 1, mode);
      expect(mockLlmComplete).toHaveBeenCalledTimes(mode === 'live' ? 0 : 1);
    } finally {
      ctx.destroy();
    }
  });

  it.each(['scenarios', 'scenarios-en'])('keeps a replay after the live opener across a return gap (%s)', async dir => {
    const scenario = loadScenarios(join(__dirname, dir)).find(item => item.id === 'returning-r01-after-c01')!;
    const [opener, group, returning] = scenario.turns;
    const ctx = createRunContext({ phoneSuffix: 902 });
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    mockLlmComplete.mockResolvedValueOnce(defaultMockResult(opener.mockReply))
      .mockResolvedValueOnce(defaultMockResult(returning.mockReply));
    try {
      await runTurn(ctx, opener, 1, 'live');
      await runTurn(ctx, group, 2, 'live');
      expect(ctx.repos.message.getLastOutboundTextBody(ctx.customerPhone)).toBe(group.mockReply);
      await runTurn(ctx, returning, 3, 'live');
      const prompt = mockLlmComplete.mock.calls.at(-1)?.[0].systemPrompt;
      expect(prompt).toMatch(/REGRESO: hace 78 días[^\n]*plan=CORE[^\n]*personas=4/);
    } finally {
      ctx.destroy();
    }
  });

  it.each(['deterministic', 'live'] as const)('supplies first-plan gallery state with %s setup', async mode => {
    const scenario = scenarios.find(item => item.id === 'plan-selection-gallery')!;
    const ctx = createRunContext({ phoneSuffix: 901 });
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    mockLlmComplete.mockImplementation(async input => {
      const turn = scenario.turns.find(item => item.user === input.message);
      return turn ? defaultMockResult(turn.mockReply) : null;
    });
    try {
      await runTurn(ctx, scenario.turns[0], 1, mode);
      await runTurn(ctx, scenario.turns[1], 2, mode);
      const prompt = mockLlmComplete.mock.calls.find(([input]) => input.message === scenario.turns[1].user)?.[0].systemPrompt;
      expect(ctx.repos.conversation.getByPhone(ctx.customerPhone)?.collected_plan).toBe('core_2d1n_chivor');
      expect(prompt).toContain('PLAN ACTIVO: core_2d1n_chivor');
      expect(prompt).toMatch(/TEMAS DE GALERIA DISPONIBLES: [^\n]*\bmine\b/);
      expect(prompt).toMatch(/CUPO_FOTOS_RESTANTE: [1-9]\d*\./);
      expect(prompt?.split('\nRUNTIME:').at(-1)).not.toContain('GALERIA_YA_MOSTRADA: true');
    } finally {
      ctx.destroy();
    }
  });

  it('cues the reservation-requested close when the customer asks how to book', async () => {
    const scenario = scenarios.find(item => item.id === 'reserve-request-skips-cta')!;
    const ctx = createRunContext({ phoneSuffix: 903 });
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    mockLlmComplete.mockResolvedValue(defaultMockResult(scenario.turns[0].mockReply));
    const restoreSeeds = applyScenarioSeeds(ctx, scenario);
    try {
      await runTurn(ctx, scenario.turns[0], 1, 'deterministic');
      const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt ?? '';
      expect(prompt).toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
      expect(prompt).not.toContain('ESTADO DE TURNO: T3b. Hay fecha concreta');
    } finally {
      restoreSeeds();
      ctx.destroy();
    }
  });

  it('switches plan by name and ships the new plan card on a brochure request', async () => {
    const scenario = scenarios.find(item => item.id === 'plan-switch-brochure')!;
    const ctx = createRunContext({ phoneSuffix: 902 });
    mockLlmComplete.mockReset();
    mockAnalyzeLead.mockReset();
    mockLlmComplete.mockImplementation(async input => {
      const turn = scenario.turns.find(item => item.user === input.message);
      return turn ? defaultMockResult(turn.mockReply) : null;
    });
    try {
      await runTurn(ctx, scenario.turns[0], 1, 'deterministic');
      expect(ctx.repos.conversation.getCollectedPlan(ctx.customerPhone)).toBe('core_2d1n_chivor');
      await runTurn(ctx, scenario.turns[1], 2, 'deterministic');
      expect(ctx.repos.conversation.getCollectedPlan(ctx.customerPhone)).toBe('prime_2d1n_chivor');
      const { processOutput } = await runTurn(ctx, scenario.turns[2], 3, 'deterministic');
      expect(ctx.repos.conversation.getCollectedPlan(ctx.customerPhone)).toBe('prime_2d1n_chivor');
      expect(processOutput.requestedGalleryImages).toEqual([
        'https://cdn.andeanscapes.com/whatsapp_bot/media/emerald_mining_tour/chivor/plans/prime/card.png?v=61b11c8f405b',
      ]);
    } finally {
      ctx.destroy();
    }
  });

  if (scenarios.length === 0) {
    it('no scenarios registered — harness idle', () => {
      expect(scenarios).toEqual([]);
    });
    afterAll(() => {
      const report = buildReport('deterministic', []);
      printReport(report);
      writeReport(report, 'conversation-eval.json');
    });
  }

  for (let index = 0; index < scenarios.length; index++) {
    const scenario = scenarios[index];
    it(`${scenario.id} (${scenario.turns.length} turns)`, async () => {
      await runMockedScenario(scenario, index, (ctx, experience) => {
        if (scenario.id === 'entry-funnel-H02-car') {
          const segment = getEntrySegment(getSkills(), experience.id, 'H02', 'chivor');
          expect(segment).not.toBeNull();
          const prompt = mockLlmComplete.mock.calls[0]?.[0].systemPrompt;
          expect(prompt).toContain('ENTRY_SEGMENT H02');
          expect(prompt).toContain('SEGMENT_DETECTED: H02');
          expect(prompt).toContain(segment!.segment.diagnosisQuestion);
          expect(prompt).toContain(segment!.segment.planMatch);
        }
        if (scenario.id === 'brochure-typo-after-price') {
          const brochure = findPlanBrochureImage(getDynamicPlanImages(getSkills()), experience.id, 'prime_2d1n_chivor');
          expect(brochure).toBeDefined();
          expect(ctx.turns[3]?.processOutput.requestedGalleryImages).toEqual([brochure?.url]);
          expect(ctx.repos.conversation.getCollectedPlan(ctx.customerPhone)).toBe('core_2d1n_chivor');
          expect(ctx.repos.conversation.getPriceGivenAt(ctx.customerPhone)).not.toBeNull();
          expect(ctx.turns[2]?.processOutput.quotedPlanId).toBe('prime_2d1n_chivor');
        }
      }, results);
    });
  }

  afterAll(() => {
    const report = buildReport('deterministic', results);
    printReport(report);
    writeReport(report, 'conversation-eval.json');
    const effectiveHardFails = report.suite.hardFails;
    const effectiveScores = report.scenarios.map(s => s.score);
    const effectiveAvg = effectiveScores.length === 0 ? 100 : Math.round(effectiveScores.reduce((a, b) => a + b, 0) / effectiveScores.length);
    expect(effectiveHardFails, `Hard fails (excluding pre-existing): ${effectiveHardFails}`).toBe(0);
    expect(effectiveAvg, `Average (excluding pre-existing) ${effectiveAvg} < 100`).toBe(100);
  });
});

// Curated English twins of the live Spanish subset. Mocked and free, and kept out of
// conversation-eval.json so the Spanish baseline and its average stay unchanged.
const englishScenariosDir = join(__dirname, 'scenarios-en');

describe('Curated English conversation pack (mocked)', () => {
  const englishScenarios = loadScenarios(englishScenariosDir);

  it.each(englishScenarios.map((scenario, index) => [scenario.id, scenario, index] as const))(
    '%s passes with English mock replies',
    async (_id, scenario, index) => {
      await runMockedScenario(scenario, 600 + index);
    },
  );
});
