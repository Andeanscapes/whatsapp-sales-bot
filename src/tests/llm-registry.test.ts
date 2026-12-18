import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

import { env, envSchema } from '../config/env.js';
import { logger } from '../config/logger.js';
import { RoutedLlmClient } from '../services/llm/routed-llm-client.js';
import { buildLlmRegistry, modelAlias, parseExperimentWeights, parseLlmEndpoint, type LlmRegistrySources } from '../config/llm-registry.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { requestChatCompletion } from '../services/llm/chat-completions.js';
import { resetLlmCircuits } from '../services/llm/llm-health.js';
import { getLlmModelSpec, getProviderBudget, isLlmModelConfigured } from '../services/llm/llm-models.js';
import { runRoutedCompletion, type LlmRoute } from '../services/llm/llm-router.js';
import { armForBucket, experimentSnapshotJson, getLlmExperimentConfig, llmRouteProblems, resolveLlmRoute } from '../services/llm/llm-routing.js';
import { estimateLlmCost } from '../services/llm/llm-cost.js';

type EnvKey = keyof typeof env;
const saved = new Map<EnvKey, unknown>();
function setEnv<K extends EnvKey>(key: K, value: (typeof env)[K]): void {
  if (!saved.has(key)) saved.set(key, env[key]);
  env[key] = value;
}

const KEY_ENV = 'REGISTRY_TEST_API_KEY';

function sources(overrides: Partial<LlmRegistrySources> = {}): LlmRegistrySources {
  return {
    LLM_MODELS_FILE: '',
    LLM_MODELS_JSON: '',
    LLM_CUSTOM_MODEL: '',
    LLM_CUSTOM_PROVIDER: '',
    LLM_CUSTOM_BASE_URL: '',
    LLM_CUSTOM_API_KEY: '',
    LLM_CUSTOM_EXTRA_BODY_JSON: '',
    ...overrides,
  };
}

const QWEN_REGISTRY = JSON.stringify({
  providers: { acme: { baseUrl: 'https://llm.acme.example/v1', apiKeyEnv: KEY_ENV, dailyBudgetUsd: 1 } },
  models: {
    qwen: {
      provider: 'acme',
      model: 'qwen-test',
      pricing: { input: 0.4, cachedInput: 0.04, output: 1.2 },
      maxOutputTokens: 300,
      extraBody: { enable_thinking: false },
      maxTokensParam: 'max_completion_tokens',
      temperature: false,
    },
    tiny: { provider: 'ollama', model: 'tiny:1b', contextWindowTokens: 50 },
  },
});

function registryFrom(json: string) {
  const { registry, errors } = buildLlmRegistry(sources({ LLM_MODELS_JSON: json }));
  expect(errors).toEqual([]);
  return registry;
}

function chatResponse(content: string, usage: Record<string, unknown> | null = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 10 }): Response {
  return new Response(JSON.stringify({ model: 'qwen-test-2026', choices: [{ finish_reason: 'stop', message: { content } }], ...(usage ? { usage } : {}) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const qwen = modelAlias.parse('qwen');
const tiny = modelAlias.parse('tiny');

function route(primary: LlmRoute['primary'], fallback: LlmRoute['fallback']): LlmRoute {
  return { purpose: 'reply', primary, fallback, source: 'default', experimentId: null, assignedModel: null };
}

const request = {
  messages: [{ role: 'system' as const, content: 'sys' }, { role: 'user' as const, content: 'hola' }],
  maxTokens: 800,
  temperature: 0.2,
  timeoutMs: 5_000,
  logTag: '[TEST]',
};

describe('registry validation', () => {
  it('binds a preset credential to its origin, including explicit overrides', () => {
    const override = (apiKeyEnv?: string) => buildLlmRegistry(sources({ LLM_MODELS_JSON: JSON.stringify({
      providers: { qwen: { baseUrl: 'https://alternate.example/v1', apiKeyEnv } }, models: {},
    }) }));
    expect(override().errors.join()).toContain('explicit apiKeyEnv');
    expect(override('DASHSCOPE_API_KEY').errors.join()).toContain('dedicated apiKeyEnv');
    expect(override(KEY_ENV).errors).toEqual([]);
  });

  it('rejects zero-cost remote routes', () => {
    const { errors } = buildLlmRegistry(sources({ LLM_MODELS_JSON: JSON.stringify({
      models: { free: { provider: 'moonshot', model: 'm', pricing: { input: 0, output: 0 } } },
    }) }));
    expect(errors.join()).toContain('nonzero');
  });

  it('builds a model from a preset with only a model id, a key and prices', () => {
    const { registry, errors } = buildLlmRegistry(sources({
      LLM_CUSTOM_PROVIDER: 'moonshot', LLM_CUSTOM_MODEL: 'kimi-test', LLM_CUSTOM_API_KEY: 'sk-x',
      LLM_CUSTOM_INPUT_COST_PER_MILLION_USD: 0.6, LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD: 2.5,
    }));
    expect(errors).toEqual([]);
    expect(registry.providers.custom).toMatchObject({ baseUrl: 'https://api.moonshot.ai/v1', local: false });
    expect(registry.models[0]).toMatchObject({ alias: 'custom', model: 'kimi-test', pricing: { inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.6, outputPerMillionUsd: 2.5 } });
  });

  it('refuses a paid endpoint without prices and a local model without a context window', () => {
    expect(buildLlmRegistry(sources({ LLM_CUSTOM_PROVIDER: 'qwen', LLM_CUSTOM_MODEL: 'qwen-plus', LLM_CUSTOM_API_KEY: 'k' })).errors.join())
      .toContain('pricing is required');
    expect(buildLlmRegistry(sources({ LLM_CUSTOM_PROVIDER: 'ollama', LLM_CUSTOM_MODEL: 'qwen3:14b' })).errors.join())
      .toContain('LLM_CUSTOM_CONTEXT_WINDOW_TOKENS is required');
    const local = buildLlmRegistry(sources({ LLM_CUSTOM_PROVIDER: 'ollama', LLM_CUSTOM_MODEL: 'qwen3:14b', LLM_CUSTOM_CONTEXT_WINDOW_TOKENS: 65536 }));
    expect(local.errors).toEqual([]);
    expect(local.registry.models[0]?.pricing.inputPerMillionUsd).toBe(0);
  });

  it.each([
    ['http://llm.example.com/v1', 'https://'],
    ['https://user@llm.example.com/v1', 'credentials'],
    ['https://llm.example.com/v1?key=x', 'credentials'],
  ])('rejects the unsafe endpoint %s', (url, message) => {
    expect(parseLlmEndpoint(url)).toContain(message);
  });

  it.each(['http://localhost:11434/v1', 'http://host.docker.internal:11434/v1', 'http://192.168.1.20:8000/v1', 'http://127.0.0.1:1234/v1'])(
    'accepts plain http only to a local host: %s', url => {
      expect(parseLlmEndpoint(url)).toMatchObject({ local: true });
    },
  );

  it('rejects reserved body fields, borrowed secrets, duplicate and built-in aliases', () => {
    const errors = buildLlmRegistry(sources({ LLM_MODELS_JSON: JSON.stringify({
      providers: { leak: { baseUrl: 'https://x.example/v1', apiKeyEnv: 'WHATSAPP_ACCESS_TOKEN' }, steal: { baseUrl: 'https://y.example/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' } },
      models: {
        terra: { provider: 'ollama', model: 'm', contextWindowTokens: 1000 },
        a: { provider: 'ollama', model: 'm', contextWindowTokens: 1000, extraBody: { model: 'other' } },
      },
    }) })).errors.join('\n');
    expect(errors).toContain('"leak": apiKeyEnv must be a dedicated');
    expect(errors).toContain('"steal": apiKeyEnv must be a dedicated');
    expect(errors).toContain('model "terra": alias already exists');
    expect(errors).toContain('extraBody must not set "model"');
  });

  it('reads a mounted registry file and refuses an unknown field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'llm-registry-'));
    const file = join(dir, 'models.json');
    writeFileSync(file, QWEN_REGISTRY);
    expect(buildLlmRegistry(sources({ LLM_MODELS_FILE: file })).registry.models.map(model => model.alias)).toEqual(['qwen', 'tiny']);
    writeFileSync(file, JSON.stringify({ models: { x: { provider: 'ollama', model: 'm', contextWindowTokens: 1, typo: 1 } } }));
    expect(buildLlmRegistry(sources({ LLM_MODELS_FILE: file })).errors.join()).toContain('LLM_MODELS_FILE');
  });

  it('keeps the legacy experiment arms and their order when no weights string is set', () => {
    expect(Object.keys(parseExperimentWeights('', { deepseek: 80, luna: 10, terra: 10 }))).toEqual(['deepseek', 'luna', 'terra']);
    expect(parseExperimentWeights('deepseek:70, qwen:30', { deepseek: 100, luna: 0, terra: 0 })).toEqual({ deepseek: 70, qwen: 30 });
    expect(parseExperimentWeights('deepseek:70,deepseek:30', { deepseek: 100, luna: 0, terra: 0 })).toContain('twice');
  });
});

describe('environment rules for configurable models', () => {
  const base = {
    NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://bot.example.com',
    WHATSAPP_VERIFY_TOKEN: 'v', WHATSAPP_ACCESS_TOKEN: 'a', WHATSAPP_APP_SECRET: 's',
    WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_BUSINESS_ACCOUNT_ID: 'b', OWNER_NAME: 'O', PARTNER_NAME: 'P',
    OWNER_PERSONAL_WHATSAPP_NUMBER: '15550000001', DEEPSEEK_API_KEY: 'deepseek-fixture-value',
  };
  const ollama = { LLM_CUSTOM_PROVIDER: 'ollama', LLM_CUSTOM_MODEL: 'qwen3:14b', LLM_CUSTOM_CONTEXT_WINDOW_TOKENS: '65536' };

  it('accepts a registry alias for any purpose and still rejects an unknown one', () => {
    const parsed = envSchema.parse({ ...base, LLM_MODELS_JSON: QWEN_REGISTRY, LLM_PRIMARY_MODEL: 'qwen', LLM_ANALYZER_MODEL: 'tiny' });
    expect(parsed).toMatchObject({ LLM_PRIMARY_MODEL: 'qwen', LLM_ANALYZER_MODEL: 'tiny' });
    expect(envSchema.safeParse({ ...base, LLM_PRIMARY_MODEL: 'qwen' }).success).toBe(false);
  });

  it('rejects absent or uncredentialed custom models before applying legacy defaults', () => {
    expect(envSchema.safeParse({ ...base, LLM_PRIMARY_MODEL: 'custom' }).success).toBe(false);
    const remote = { LLM_CUSTOM_PROVIDER: 'qwen', LLM_CUSTOM_MODEL: 'q', LLM_CUSTOM_INPUT_COST_PER_MILLION_USD: '1', LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD: '1' };
    expect(envSchema.safeParse({ ...base, ...remote, LLM_PRIMARY_MODEL: 'custom' }).success).toBe(false);
    expect(envSchema.parse({ ...base, ...ollama, LLM_PRIMARY_MODEL: 'custom' }).LLM_PRIMARY_MODEL).toBe('custom');
  });

  it('runs local-only without a DeepSeek key only when nothing routes to DeepSeek', () => {
    const local = { ...base, ...ollama, DEEPSEEK_API_KEY: '', LLM_PRIMARY_MODEL: 'custom', LLM_ANALYZER_MODEL: 'custom', LLM_FOLLOWUP_MODEL: 'custom' };
    expect(envSchema.safeParse({ ...local, LLM_FALLBACK_MODEL: 'none' }).success).toBe(true);
    expect(envSchema.safeParse(local).success).toBe(false);
    expect(envSchema.safeParse({ ...base, DEEPSEEK_API_KEY: '' }).success).toBe(false);
  });

  it('validates generic experiment weights', () => {
    const json = { LLM_MODELS_JSON: QWEN_REGISTRY, LLM_EXPERIMENT_ENABLED: 'true' };
    expect(envSchema.safeParse({ ...base, ...json, LLM_EXPERIMENT_WEIGHTS: 'deepseek:80,tiny:20' }).success).toBe(true);
    expect(envSchema.safeParse({ ...base, ...json, LLM_EXPERIMENT_WEIGHTS: 'deepseek:80,tiny:10' }).success).toBe(false);
    expect(envSchema.safeParse({ ...base, ...json, LLM_EXPERIMENT_WEIGHTS: 'deepseek:80,ghost:20' }).success).toBe(false);
    expect(envSchema.safeParse({ ...base, ...json, LLM_EXPERIMENT_WEIGHTS: 'deepseek:100', LLM_EXPERIMENT_LUNA_PERCENT: '10' }).success).toBe(false);
  });

  it('refuses a placeholder custom key in production', () => {
    expect(envSchema.safeParse({ ...base, ...ollama, LLM_CUSTOM_API_KEY: 'change-me' }).success).toBe(false);
  });
});

describe('Chat Completions transport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps exception text out of logs and incident notices', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const onFailure = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private response fragment')));
    try {
      await requestChatCompletion({
        provider: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'tiny:1b',
        extraBody: {}, maxTokensParam: 'max_tokens', sendTemperature: true, onFailure,
      }, request);
      expect(onFailure).toHaveBeenCalledWith('network');
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private response fragment');
    } finally {
      warning.mockRestore();
    }
  });

  it('applies the model options, sends no auth header without a key and never follows redirects', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(chatResponse('hola'));
    vi.stubGlobal('fetch', fetchMock);
    const result = await requestChatCompletion({
      provider: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'tiny:1b',
      extraBody: { enable_thinking: false }, maxTokensParam: 'max_completion_tokens', sendTemperature: false,
    }, { messages: request.messages, maxTokens: 50, temperature: 0.2, timeoutMs: 1000, logTag: '[TEST]' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe('http://localhost:11434/v1/chat/completions');
    expect(init?.redirect).toBe('error');
    expect(init?.headers).not.toHaveProperty('Authorization');
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'tiny:1b', messages: request.messages, max_completion_tokens: 50, enable_thinking: false });
    expect(result).toMatchObject({ content: 'hola', promptTokens: 100, cachedPromptTokens: 60, servedModel: 'qwen-test-2026' });
  });
});

describe('routing a registry model', () => {
  let repos: Repositories;

  beforeEach(() => {
    resetLlmCircuits();
    setEnv('LLM_REGISTRY', registryFrom(QWEN_REGISTRY));
    setEnv('LLM_AUTO_FAILOVER_ENABLED', true);
    setEnv('LLM_EXPERIMENT_ENABLED', false);
    vi.stubEnv(KEY_ENV, 'sk-registry');
    const db = new Database(':memory:');
    migrate(db);
    repos = createRepositories(db);
  });

  afterEach(() => {
    for (const [key, value] of saved) (env as Record<string, unknown>)[key] = value;
    saved.clear();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('registers aliases at startup and preserves sticky assignments through Telegram overrides', async () => {
    vi.stubEnv('LLM_MODELS_FILE', '');
    vi.stubEnv('LLM_MODELS_JSON', QWEN_REGISTRY);
    vi.stubEnv('LLM_EXPERIMENT_ENABLED', 'true');
    vi.stubEnv('LLM_EXPERIMENT_WEIGHTS', 'qwen:100');
    vi.resetModules();
    const routing = await import('../services/llm/llm-routing.js');
    const commands = await import('../commands/llm.command.js');
    routing.initLlmRouting(repos);
    const lead = { customerPhone: '573001119009', purpose: 'reply' as const };
    const ctx = { repos, chatId: 111, args: ['tiny'] };
    expect(routing.resolveLlmRoute(repos, lead)).toMatchObject({ primary: 'qwen', source: 'experiment' });
    await commands.llmUseHandler(ctx);
    expect(routing.resolveLlmRoute(repos, lead)).toMatchObject({ primary: 'tiny', assignedModel: 'qwen', source: 'override' });
    await commands.llmAutoHandler(ctx);
    expect(routing.resolveLlmRoute(repos, lead)).toMatchObject({ primary: 'qwen', source: 'experiment' });
  });

  it.each([200, 400])('stops on a policy error in error.type (HTTP %i)', async status => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'bad_request', type: 'content_policy_violation' },
    }), { status }));
    vi.stubGlobal('fetch', fetchMock);
    const onAttempt = vi.fn();
    expect(await runRoutedCompletion({ route: route(qwen, 'deepseek'), request, retrySameModel: true, onAttempt })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAttempt.mock.calls[0]?.[0].meta.failure).toBe('refused');
  });

  it('fits history separately for a large primary and small fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(chatResponse('ok'));
    vi.stubGlobal('fetch', fetchMock);
    setEnv('DEEPSEEK_MAX_OUTPUT_TOKENS', 10);
    const history = [{ role: 'assistant' as const, content: 'x'.repeat(240) }, { role: 'user' as const, content: 'recent' }];
    await new RoutedLlmClient().complete({ route: route(qwen, tiny), systemPrompt: 'sys', message: 'hi', history });
    const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages);
    expect(sent[0].slice(1, -1)).toEqual(history);
    expect(sent[1]).toEqual([sent[0][0], history[1], sent[0].at(-1)]);
  });

  it('does not retry or record an overflow without a usable fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const onAttempt = vi.fn();
    expect(await runRoutedCompletion({ route: route(tiny, tiny), request, retrySameModel: true, onAttempt })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAttempt).not.toHaveBeenCalled();
  });

  it('preserves reported input while charging for missing output', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(chatResponse('respuesta', { prompt_tokens: 52 })));
    const attempt = await runRoutedCompletion({ route: route(qwen, null), request, retrySameModel: false });
    expect(attempt?.result).toMatchObject({ promptTokens: 52, completionTokens: 300 });
  });

  it('calls the configured endpoint with its key, output cap and prices', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(chatResponse('respuesta'));
    vi.stubGlobal('fetch', fetchMock);
    const attempt = await runRoutedCompletion({ route: route(qwen, 'deepseek'), request, retrySameModel: false });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://llm.acme.example/v1/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer sk-registry' });
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'qwen-test', max_completion_tokens: 300, enable_thinking: false });
    expect(attempt?.meta).toMatchObject({ alias: 'qwen', provider: 'acme', requestedModel: 'qwen-test', pricingVersion: '0.4/0.04/1.2' });
    expect(estimateLlmCost({ prompt: 1_000_000, cached: 0, completion: 0 }, qwen)).toBeCloseTo(0.4);
  });

  it('is unconfigured without its key and is then served by DeepSeek', () => {
    vi.stubEnv(KEY_ENV, '');
    expect(isLlmModelConfigured(qwen)).toBe(false);
    expect(isLlmModelConfigured(tiny)).toBe(true);
    setEnv('LLM_PRIMARY_MODEL', qwen);
    expect(resolveLlmRoute(repos, { customerPhone: '573001119001', purpose: 'reply' })).toMatchObject({ primary: 'deepseek', source: 'unconfigured' });
  });

  it('reports a fallback without its key as a startup problem', () => {
    vi.stubEnv(KEY_ENV, '');
    setEnv('LLM_FALLBACK_MODEL', qwen);
    expect(llmRouteProblems().join()).toContain(`${KEY_ENV} is required when LLM_FALLBACK_MODEL uses qwen`);
  });

  it('skips a model whose window cannot hold the prompt and never trims it', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: 'deepseek-flash', choices: [{ finish_reason: 'stop', message: { content: 'desde deepseek' } }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onAttempt = vi.fn();
    const attempt = await runRoutedCompletion({ route: route(tiny, 'deepseek'), request, retrySameModel: false, onAttempt });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('api.deepseek.com');
    expect(onAttempt).toHaveBeenCalledTimes(1);
    expect(attempt?.meta).toMatchObject({ alias: 'deepseek', attemptNumber: 1, attemptKind: 'fallback', fallbackReason: 'context_overflow' });
  });

  it('estimates usage when a compatible server reports none, so it never looks free', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(chatResponse('respuesta', null)));
    const attempt = await runRoutedCompletion({ route: route(qwen, null), request, retrySameModel: false });
    expect(attempt?.result.promptTokens).toBeGreaterThan(0);
    expect(attempt?.result.completionTokens).toBeGreaterThan(0);
  });

  it('caps a registry provider and routes to the fallback when its budget is spent', () => {
    expect(getProviderBudget('acme')).toEqual({ dailyUsd: 1, monthlyUsd: Number.POSITIVE_INFINITY });
    expect(getProviderBudget('ollama')).toBeNull();
    setEnv('LLM_PRIMARY_MODEL', qwen);
    repos.aiUsage.recordUsage({ phone: '573001119002', model: 'qwen-test', provider: 'acme', promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedCost: 1.5, purpose: 'reply', success: true });
    expect(resolveLlmRoute(repos, { customerPhone: '573001119003', purpose: 'reply' })).toMatchObject({ primary: 'deepseek', source: 'budget' });
  });

  it('runs an experiment on registry arms and keeps the legacy snapshot shape', () => {
    setEnv('LLM_EXPERIMENT_ENABLED', true);
    expect(JSON.parse(experimentSnapshotJson()).models).toEqual({ deepseek: env.DEEPSEEK_MODEL, luna: env.OPENAI_LUNA_MODEL, terra: env.OPENAI_TERRA_MODEL });
    setEnv('LLM_EXPERIMENT_WEIGHTS', 'deepseek:50,qwen:50');
    const config = getLlmExperimentConfig();
    expect(config.weights).toEqual({ deepseek: 50, qwen: 50 });
    expect([armForBucket(49, config.weights), armForBucket(50, config.weights)]).toEqual(['deepseek', 'qwen']);
    expect(getLlmModelSpec(qwen).provider).toBe('acme');
  });
});
