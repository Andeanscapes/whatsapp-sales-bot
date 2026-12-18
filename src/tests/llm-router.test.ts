import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/whatsapp-operational-health.js', () => ({
  reportDeepSeekFailure: vi.fn(async () => undefined),
  reportDeepSeekSuccess: vi.fn(async () => undefined),
  reportOpenAiFailure: vi.fn(async () => undefined),
  reportOpenAiSuccess: vi.fn(async () => undefined),
  reportLlmCircuitChange: vi.fn(async () => undefined),
  reportLlmBudgetThreshold: vi.fn(async () => undefined),
}));

import { env } from '../config/env.js';
import { runLeadAnalysis } from '../services/lead-analysis-runner.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { RoutedLlmClient } from '../services/llm/routed-llm-client.js';
import { getLlmCircuitSnapshot, isLlmModelAvailable, recordLlmModelFailure, resetLlmCircuits } from '../services/llm/llm-health.js';
import { defaultLlmRoute, runRoutedCompletion, type LlmRoute } from '../services/llm/llm-router.js';
import { armForBucket, experimentBucket, initLlmRouting, resolveLlmRoute } from '../services/llm/llm-routing.js';
import { recordLlmAttempt } from '../services/llm/llm-usage.js';
import { estimateLlmCost } from '../services/llm/llm-cost.js';
import { requestOpenAiCompletion } from '../services/llm/openai-completion.js';
import { reportLlmCircuitChange } from '../services/whatsapp-operational-health.js';

type EnvKey = keyof typeof env;
const saved = new Map<EnvKey, unknown>();
function setEnv<K extends EnvKey>(key: K, value: (typeof env)[K]): void {
  if (!saved.has(key)) saved.set(key, env[key]);
  env[key] = value;
}

function deepSeekResponse(content: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    model: 'deepseek-v4.1-flash',
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 80, completion_tokens: 10 },
    ...extra,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function openAiResponse(text: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    model: 'gpt-6-luna-2026-11-01',
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text }] },
    ],
    usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 150 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 } },
    ...extra,
  }), { status: 200, headers: { 'Content-Type': 'application/json', 'x-request-id': 'req_123' } });
}

function errorResponse(status: number, code: string | null = null): Response {
  return new Response(JSON.stringify({ error: { code, type: code } }), { status, headers: { 'Content-Type': 'application/json' } });
}

function body(fetchMock: ReturnType<typeof vi.fn>, index: number): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function url(fetchMock: ReturnType<typeof vi.fn>, index: number): string {
  return String(fetchMock.mock.calls[index]?.[0]);
}

const request = {
  messages: [{ role: 'system' as const, content: 'sys' }, { role: 'user' as const, content: 'hola' }],
  maxTokens: 100,
  temperature: 0.2,
  timeoutMs: 5_000,
  logTag: '[TEST]',
};

function route(primary: LlmRoute['primary'], fallback: LlmRoute['fallback']): LlmRoute {
  return { purpose: 'reply', primary, fallback, source: 'default', experimentId: null, assignedModel: null };
}

let repos: Repositories;

beforeEach(() => {
  resetLlmCircuits();
  vi.mocked(reportLlmCircuitChange).mockClear();
  setEnv('OPENAI_API_KEY', 'sk-test');
  setEnv('LLM_AUTO_FAILOVER_ENABLED', true);
  setEnv('LLM_FALLBACK_MODEL', 'deepseek');
  setEnv('LLM_PRIMARY_MODEL', 'deepseek');
  setEnv('LLM_EXPERIMENT_ENABLED', false);
  setEnv('LLM_EXPERIMENT_DEEPSEEK_PERCENT', 100);
  setEnv('LLM_EXPERIMENT_LUNA_PERCENT', 0);
  setEnv('LLM_EXPERIMENT_TERRA_PERCENT', 0);
  setEnv('LLM_EXPERIMENT_NEW_CUSTOMERS_ONLY', true);
  setEnv('LLM_FAILURE_THRESHOLD', 3);
  setEnv('OPENAI_REASONING_EFFORT', 'none');
  const db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
});

afterEach(() => {
  for (const [key, value] of saved) (env as Record<string, unknown>)[key] = value;
  saved.clear();
  vi.unstubAllGlobals();
});

describe('OpenAI Responses adapter', () => {
  it('sends a stateless Responses request and normalizes text, usage and served model', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('Hola, ¿cuántos viajan?'));
    vi.stubGlobal('fetch', fetchMock);

    const result = await requestOpenAiCompletion('gpt-6-luna', { ...request, cacheKey: 'andean-reply' });

    expect(url(fetchMock, 0)).toBe('https://api.openai.com/v1/responses');
    const sent = body(fetchMock, 0);
    expect(sent).toMatchObject({
      model: 'gpt-6-luna',
      max_output_tokens: 100,
      store: false,
      reasoning: { effort: 'none' },
      temperature: 0.2,
      prompt_cache_key: 'andean-reply',
    });
    expect(sent.input).toEqual(request.messages);
    expect(result).toMatchObject({
      provider: 'openai',
      requestedModel: 'gpt-6-luna',
      servedModel: 'gpt-6-luna-2026-11-01',
      content: 'Hola, ¿cuántos viajan?',
      promptTokens: 200,
      cachedPromptTokens: 150,
      completionTokens: 20,
      httpStatus: 200,
      requestId: 'req_123',
      failure: null,
    });
  });

  it('omits temperature when reasoning is enabled', async () => {
    setEnv('OPENAI_REASONING_EFFORT', 'low');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('ok ok'));
    vi.stubGlobal('fetch', fetchMock);
    await requestOpenAiCompletion('gpt-6.1-terra', request);
    expect(body(fetchMock, 0).temperature).toBeUndefined();
    expect(body(fetchMock, 0).reasoning).toEqual({ effort: 'low' });
  });

  it('classifies a max_output_tokens stop as truncated', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('partial', {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    })));
    const result = await requestOpenAiCompletion('gpt-6-luna', request);
    expect(result.failure).toBe('truncated');
    expect(result.finishReason).toBe('length');
  });

  it.each([
    [401, null, 'auth'],
    [429, 'credit_balance_exhausted', 'credits'],
    [429, 'insufficient_quota', 'credits'],
    [429, 'rate_limit_exceeded', 'rate_limit'],
    [404, 'model_not_found', 'model_unavailable'],
    [503, null, 'server'],
    [400, 'invalid_request_error', 'bad_request'],
  ] as const)('classifies HTTP %i (%s) as %s', async (status, code, expected) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(errorResponse(status, code)));
    const result = await requestOpenAiCompletion('gpt-6-luna', request);
    expect(result.failure).toBe(expected);
    expect(result.httpStatus).toBe(status);
  });

  it('classifies a timeout', async () => {
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(timeout));
    const result = await requestOpenAiCompletion('gpt-6-luna', request);
    expect(result.failure).toBe('timeout');
  });
});

describe('runRoutedCompletion', () => {
  it.each([
    openAiResponse('', { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }),
    openAiResponse('partial', { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }),
    errorResponse(400, 'content_policy_violation'),
  ])('never retries or switches provider on a refusal %#', async response => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    const onAttempt = vi.fn();
    expect(await runRoutedCompletion({ route: route('luna', 'deepseek'), request, retrySameModel: true, onAttempt })).toBeNull();
    expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ failure: 'refused', content: '' }) }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('blocks open circuits with no fallback and admits one provider probe after cooldown', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('healthy'));
    vi.stubGlobal('fetch', fetchMock);
    const run = (alias: 'luna' | 'terra') => runRoutedCompletion({ route: route(alias, null), request, retrySameModel: true });
    recordLlmModelFailure('luna', 'credits');
    expect(await run('terra')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    recordLlmModelFailure('luna', 'credits', Date.now() - 12_000 * env.LLM_RECOVERY_COOLDOWN_SECONDS - 1);
    const [probe, concurrent] = await Promise.all([run('terra'), run('luna')]);
    expect(probe?.usable).toBe(true);
    expect(concurrent).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rechecks provider spend on reused routes without silently switching a single-model eval', async () => {
    setEnv('LLM_PRIMARY_MODEL', 'luna');
    setEnv('LLM_AUTO_FAILOVER_ENABLED', false);
    setEnv('OPENAI_DAILY_BUDGET_USD', 1);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('first draft'));
    vi.stubGlobal('fetch', fetchMock);
    const customerPhone = '573001110001';
    const input = { customerPhone, purpose: 'reply' as const };
    const resolved = resolveLlmRoute(repos, input);
    expect((await runRoutedCompletion({ route: resolved, request, retrySameModel: false }))?.usable).toBe(true);
    repos.aiUsage.recordUsage({ phone: customerPhone, provider: 'openai', model: 'luna', purpose: 'reply', success: true,
      promptTokens: 1, cachedTokens: 0, completionTokens: 1, estimatedCost: 1 });
    for (const selected of [resolved, resolveLlmRoute(repos, input)]) {
      expect(await runRoutedCompletion({ route: selected, request, retrySameModel: true })).toBeNull();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps DeepSeek-only behaviour: same-model retry only when asked', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await runRoutedCompletion({ route: route('deepseek', 'deepseek'), request, retrySameModel: false })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await runRoutedCompletion({ route: route('deepseek', 'deepseek'), request, retrySameModel: true })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fails over from OpenAI to DeepSeek and labels both attempts', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(deepSeekResponse('Respuesta de respaldo.'));
    vi.stubGlobal('fetch', fetchMock);
    const attempts: Array<{ alias: string; kind: string; usable: boolean; reason: string | null }> = [];

    const result = await runRoutedCompletion({
      route: route('luna', 'deepseek'),
      request,
      retrySameModel: false,
      onAttempt: attempt => attempts.push({ alias: attempt.meta.alias, kind: attempt.meta.attemptKind, usable: attempt.usable, reason: attempt.meta.fallbackReason }),
    });

    expect(result?.result.content).toBe('Respuesta de respaldo.');
    expect(result?.meta.provider).toBe('deepseek');
    expect(url(fetchMock, 0)).toContain('api.openai.com');
    expect(url(fetchMock, 1)).toContain('api.deepseek.com');
    expect(attempts).toEqual([
      { alias: 'luna', kind: 'primary', usable: false, reason: null },
      { alias: 'deepseek', kind: 'fallback', usable: true, reason: 'server' },
    ]);
  });

  it('never makes more than two provider attempts', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(errorResponse(503));
    vi.stubGlobal('fetch', fetchMock);
    expect(await runRoutedCompletion({ route: route('luna', 'deepseek'), request, retrySameModel: true })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not fail over when failover is disabled', async () => {
    setEnv('LLM_AUTO_FAILOVER_ENABLED', false);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(errorResponse(503));
    vi.stubGlobal('fetch', fetchMock);
    expect(await runRoutedCompletion({ route: route('luna', 'deepseek'), request, retrySameModel: false })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips the second attempt when the budget guard says no', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(errorResponse(503));
    vi.stubGlobal('fetch', fetchMock);
    const canAttempt = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await runRoutedCompletion({ route: route('luna', 'deepseek'), request, retrySameModel: false, canAttempt })).toBeNull();
    expect(canAttempt).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts on the fallback while the primary circuit is open', async () => {
    for (let i = 0; i < env.LLM_FAILURE_THRESHOLD; i++) recordLlmModelFailure('terra', 'timeout');
    expect(isLlmModelAvailable('terra')).toBe(false);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(deepSeekResponse('Hola desde DeepSeek.'));
    vi.stubGlobal('fetch', fetchMock);

    const result = await runRoutedCompletion({ route: route('terra', 'deepseek'), request, retrySameModel: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(url(fetchMock, 0)).toContain('api.deepseek.com');
    expect(result?.meta).toMatchObject({ alias: 'deepseek', attemptKind: 'fallback', fallbackReason: 'circuit_open' });
  });
});

describe('circuit breaker', () => {
  it('opens a model after consecutive faults and ignores content outcomes', () => {
    recordLlmModelFailure('luna', 'empty');
    recordLlmModelFailure('luna', 'truncated');
    expect(isLlmModelAvailable('luna')).toBe(true);
    for (let i = 0; i < env.LLM_FAILURE_THRESHOLD; i++) recordLlmModelFailure('luna', 'server');
    expect(isLlmModelAvailable('luna')).toBe(false);
    expect(isLlmModelAvailable('terra')).toBe(true);
    expect(reportLlmCircuitChange).toHaveBeenCalledWith('luna', true, expect.stringContaining('server'));
  });

  it('opens the whole provider at once on exhausted credits', () => {
    recordLlmModelFailure('luna', 'credits');
    expect(isLlmModelAvailable('luna')).toBe(false);
    expect(isLlmModelAvailable('terra')).toBe(false);
    expect(isLlmModelAvailable('deepseek')).toBe(true);
  });

  it('closes again after the cooldown probe succeeds', async () => {
    const now = Date.now();
    for (let i = 0; i < env.LLM_FAILURE_THRESHOLD; i++) recordLlmModelFailure('luna', 'timeout', now);
    expect(isLlmModelAvailable('luna', now + env.LLM_RECOVERY_COOLDOWN_SECONDS * 1000 + 1)).toBe(true);
    vi.useFakeTimers({ now: now + env.LLM_RECOVERY_COOLDOWN_SECONDS * 1000 + 1, toFake: ['Date'] });
    try {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(openAiResponse('ya funciona')));
      const result = await runRoutedCompletion({ route: route('luna', 'deepseek'), request, retrySameModel: false });
      expect(result?.meta.alias).toBe('luna');
      expect(getLlmCircuitSnapshot().find(c => c.alias === 'luna')).toMatchObject({ available: true, consecutiveFailures: 0 });
      expect(reportLlmCircuitChange).toHaveBeenCalledWith('luna', false, expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('route resolution', () => {
  it('defaults to the env route per purpose', () => {
    setEnv('LLM_ANALYZER_MODEL', 'luna');
    expect(resolveLlmRoute(repos, { customerPhone: '573001110001', purpose: 'reply' })).toMatchObject({ primary: 'deepseek', source: 'default' });
    expect(resolveLlmRoute(repos, { customerPhone: '573001110001', purpose: 'lead_analysis' })).toMatchObject({ primary: 'luna', source: 'default' });
  });

  it('falls back to deepseek when an OpenAI model has no key', () => {
    setEnv('LLM_PRIMARY_MODEL', 'terra');
    setEnv('OPENAI_API_KEY', '');
    expect(defaultLlmRoute('reply')).toMatchObject({ primary: 'deepseek', source: 'unconfigured' });
  });

  it('assigns a sticky experiment arm once and keeps it when weights change', () => {
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    setEnv('LLM_EXPERIMENT_ID', 'sales-test');
    setEnv('LLM_EXPERIMENT_DEEPSEEK_PERCENT', 0);
    setEnv('LLM_EXPERIMENT_LUNA_PERCENT', 0);
    setEnv('LLM_EXPERIMENT_TERRA_PERCENT', 100);
    const phone = '573001110002';

    const first = resolveLlmRoute(repos, { customerPhone: phone, purpose: 'reply' });
    expect(first).toMatchObject({ primary: 'terra', source: 'experiment', experimentId: 'sales-test', assignedModel: 'terra' });

    setEnv('LLM_EXPERIMENT_TERRA_PERCENT', 0);
    setEnv('LLM_EXPERIMENT_LUNA_PERCENT', 100);
    expect(resolveLlmRoute(repos, { customerPhone: phone, purpose: 'reply' })).toMatchObject({ primary: 'terra', assignedModel: 'terra' });
    expect(resolveLlmRoute(repos, { customerPhone: '573001110003', purpose: 'reply' })).toMatchObject({ primary: 'luna', assignedModel: 'luna' });
    // The analyzer is never part of the reply experiment.
    expect(resolveLlmRoute(repos, { customerPhone: phone, purpose: 'lead_analysis' })).toMatchObject({ primary: 'deepseek', experimentId: null });
  });

  it('does not enroll a customer who already got AI replies when new-customers-only', () => {
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    setEnv('LLM_EXPERIMENT_DEEPSEEK_PERCENT', 0);
    setEnv('LLM_EXPERIMENT_TERRA_PERCENT', 100);
    const phone = '573001110004';
    repos.aiUsage.recordUsage({ phone, model: 'deepseek-flash', promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedCost: 0, purpose: 'reply', success: true });
    expect(resolveLlmRoute(repos, { customerPhone: phone, purpose: 'reply' })).toMatchObject({ primary: 'deepseek', experimentId: null });
    expect(repos.llm.getLatestAssignment(phone)).toBeNull();
  });

  it('owner override wins over the experiment but keeps the assigned arm', () => {
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    setEnv('LLM_EXPERIMENT_DEEPSEEK_PERCENT', 0);
    setEnv('LLM_EXPERIMENT_TERRA_PERCENT', 100);
    repos.llm.setOverride('luna', 'telegram:1');
    expect(resolveLlmRoute(repos, { customerPhone: '573001110005', purpose: 'reply' }))
      .toMatchObject({ primary: 'luna', source: 'override', assignedModel: 'terra' });
    repos.llm.setOverride(null, 'telegram:1');
    expect(resolveLlmRoute(repos, { customerPhone: '573001110005', purpose: 'reply' })).toMatchObject({ primary: 'terra', source: 'experiment' });
    expect(repos.llm.getOverrideHistory(10).map(entry => entry.alias)).toEqual(['luna', null]);
  });

  it('routes OpenAI traffic to DeepSeek once the OpenAI budget is spent', () => {
    setEnv('LLM_PRIMARY_MODEL', 'terra');
    setEnv('OPENAI_DAILY_BUDGET_USD', 0.5);
    repos.aiUsage.recordUsage({ phone: '573001110006', model: 'gpt-6.1-terra', provider: 'openai', promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedCost: 0.6, purpose: 'reply', success: true });
    expect(resolveLlmRoute(repos, { customerPhone: '573001110007', purpose: 'reply' })).toMatchObject({ primary: 'deepseek', source: 'budget' });
  });

  it('pins the first experiment snapshot', () => {
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    setEnv('LLM_EXPERIMENT_ID', 'sales-snapshot');
    initLlmRouting(repos);
    setEnv('LLM_EXPERIMENT_DEEPSEEK_PERCENT', 50);
    setEnv('LLM_EXPERIMENT_LUNA_PERCENT', 50);
    initLlmRouting(repos);
    const exported = repos.transcripts.getDayActivity('2000-01-01T00:00:00.000Z', null).totals.llmExperiments;
    expect(exported).toHaveLength(1);
    expect(JSON.parse(exported?.[0]?.configurationJson ?? '{}')).toMatchObject({ weights: { deepseek: 100, luna: 0, terra: 0 } });
  });

  it('buckets deterministically and maps weights to arms', () => {
    expect(experimentBucket('exp', '573001110008')).toBe(experimentBucket('exp', '573001110008'));
    expect(armForBucket(0, { deepseek: 34, luna: 33, terra: 33 })).toBe('deepseek');
    expect(armForBucket(34, { deepseek: 34, luna: 33, terra: 33 })).toBe('luna');
    expect(armForBucket(99, { deepseek: 34, luna: 33, terra: 33 })).toBe('terra');
  });
});

describe('attribution ledger', () => {
  it('charges only real analyzer attempts and checks the global limit before fallback', async () => {
    setEnv('AI_ENABLED', true);
    setEnv('LLM_ANALYZER_MODEL', 'luna');
    setEnv('MAX_AI_CALLS_GLOBAL_PER_DAY', 1);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(errorResponse(503));
    vi.stubGlobal('fetch', fetchMock);
    const customerPhone = '573001110009';
    const analyze = () => runLeadAnalysis(repos, {
      customerPhone, latestMessage: 'hola', history: [], currentScore: 0, salesPhase: null,
      collectedFields: {}, priceGiven: false, isFollowUpReply: false, isPainQuestionReply: false,
      lastAssistantQuestion: null, lang: 'es',
    });
    recordLlmModelFailure('luna', 'auth');
    setEnv('LLM_AUTO_FAILOVER_ENABLED', false);
    expect(await analyze()).toBeNull();
    expect(repos.llm.getCustomerModelUsage(customerPhone)).toEqual([]);
    resetLlmCircuits();
    setEnv('LLM_AUTO_FAILOVER_ENABLED', true);
    expect(await analyze()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(repos.llm.getCustomerModelUsage(customerPhone)).toMatchObject([{ purpose: 'lead_analysis', calls: 1, failures: 1 }]);
  });

  it('bounds arm outcomes to enrollment and actual replies, excluding other spend and future or excluded leads', () => {
    const phone = '573001110009';
    const experimentId = 'bounded';
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    setEnv('LLM_EXPERIMENT_ID', experimentId);
    initLlmRouting(repos);
    repos.conversation.upsert(phone, { collected_people: 2, lead_score: 0 });
    const inbound = () => repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: 'text', created_at: new Date().toISOString() });
    inbound();
    inbound();
    resolveLlmRoute(repos, { customerPhone: phone, purpose: 'reply' });
    const usage = { phone, provider: 'openai', modelAlias: 'luna', model: 'luna', experimentId, success: true,
      promptTokens: 1, cachedTokens: 0, completionTokens: 1, estimatedCost: 1, purpose: 'reply' as const };
    repos.aiUsage.recordUsage(usage);
    repos.aiUsage.recordUsage({ ...usage, purpose: 'lead_analysis', experimentId: null });
    const selected = repos.aiUsage.recordUsage(usage);
    const funnel = () => repos.llm.getAssignedModelFunnel(experimentId)[0];
    expect(funnel()).toMatchObject({ continued: 0, groupKnown: 0, servedByOtherModelTurns: 0, costUsd: 2 });
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text',
      created_at: new Date().toISOString(), reply_source: 'llm', llm_usage_id: selected });
    // Both photo captions come from the same generation, including on failover.
    repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text',
      body: '¿Les reviso cupo?', created_at: new Date().toISOString(), reply_source: 'llm', llm_usage_id: selected });
    inbound();
    repos.conversation.upsert(phone, { collected_people: 3, converted_at: '2099-01-01T00:00:00.000Z' });
    expect(funnel()).toMatchObject({ continued: 1, groupKnown: 1, servedByOtherModelTurns: 1 });
    const report = (until: string, excluded: string[] = []) => repos.transcripts.getDayActivity('2000-01-01', until, excluded);
    expect(report('2090-01-01').totals.llmExperiments?.[0]?.arms[0]?.booked).toBe(0);
    expect(report('2090-01-01', [phone]).totals).toMatchObject({ llmUsageByModel: [], llmExperiments: [{ arms: [] }] });
    expect(report('2001-01-01').totals.llmExperiments).toEqual([]);
  });

  it('records every attempt with provider, model, cache tokens and the turn id', async () => {
    const phone = '573001110009';
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(errorResponse(429, 'rate_limit_exceeded'))
      .mockResolvedValueOnce(deepSeekResponse('Hola, ¿cuántas personas viajan?'));
    vi.stubGlobal('fetch', fetchMock);
    const ids: Array<number | null> = [];

    const result = await new RoutedLlmClient(true).complete({
      systemPrompt: 'sys',
      message: 'hola',
      history: [],
      route: route('luna', 'deepseek'),
      onAttempt: attempt => ids.push(recordLlmAttempt(repos, { phone, purpose: 'reply', attempt, turnId: 'wamid.T1' })),
    });

    expect(result?.llm?.alias).toBe('deepseek');
    const usage = repos.llm.getCustomerModelUsage(phone);
    expect(usage).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'openai', model: 'gpt-6-luna', purpose: 'reply', calls: 1, failures: 1 }),
      expect.objectContaining({ provider: 'deepseek', model: env.DEEPSEEK_MODEL, purpose: 'reply', calls: 1, failures: 0, fallbackAttempts: 1 }),
    ]));

    repos.conversation.upsert(phone, { lead_score: 0 });
    repos.message.addMessage({
      customer_phone: phone, direction: 'outbound', message_type: 'text', body: 'Hola',
      created_at: new Date().toISOString(), llm_usage_id: ids[1] ?? null, reply_source: 'llm',
    });
    const day = repos.transcripts.getDayActivity('2000-01-01T00:00:00.000Z', null);
    const message = day.conversations[0]?.messages.find(m => m.direction === 'outbound');
    expect(message).toMatchObject({ replySource: 'llm', llm: { provider: 'deepseek', alias: 'deepseek', servedModel: 'deepseek-v4.1-flash', turnId: 'wamid.T1', attemptKind: 'fallback' } });
    expect(day.totals.llmUsageByModel?.find(row => row.provider === 'deepseek')).toMatchObject({ deliveredReplies: 1, cachedTokens: 80 });
  });

  it('prices each attempt with the model that ran', () => {
    const tokens = { prompt: 1_000_000, completion: 1_000_000, cached: 0 };
    expect(estimateLlmCost(tokens, 'luna')).toBeCloseTo(env.OPENAI_LUNA_INPUT_COST_PER_MILLION_USD + env.OPENAI_LUNA_OUTPUT_COST_PER_MILLION_USD, 6);
    expect(estimateLlmCost(tokens, 'terra')).toBeCloseTo(env.OPENAI_TERRA_INPUT_COST_PER_MILLION_USD + env.OPENAI_TERRA_OUTPUT_COST_PER_MILLION_USD, 6);
  });
});
