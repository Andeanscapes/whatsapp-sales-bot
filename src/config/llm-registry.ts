import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Configurable LLM catalog. The three built-in aliases (deepseek, luna, terra) keep
 * their legacy env variables; any other model is declared as data, either through
 * `LLM_CUSTOM_*` (one quick slot, alias `custom`) or a registry JSON
 * (`LLM_MODELS_FILE` / `LLM_MODELS_JSON`). Every non-OpenAI provider speaks the
 * OpenAI-compatible Chat Completions protocol, so a new model needs no TypeScript.
 *
 * Pure module: no env import, so `env.ts` can validate the catalog at startup.
 */

export const BUILT_IN_LLM_ALIASES = ['deepseek', 'luna', 'terra'] as const;
export const CUSTOM_LLM_ALIAS = 'custom';
// No `_`: aliases are printed inside Telegram Markdown.
export const LLM_ALIAS_PATTERN = /^[a-z][a-z0-9.-]{0,31}$/;
const identifier = z.string().regex(LLM_ALIAS_PATTERN).refine(id => id !== 'none' && !Object.hasOwn(Object.prototype, id));
const providerId = identifier.brand<'ProviderId'>();
export const modelAlias = identifier.brand<'ModelAlias'>();
export type ModelAlias = typeof BUILT_IN_LLM_ALIASES[number] | typeof CUSTOM_LLM_ALIAS | z.infer<typeof modelAlias>;
export type ProviderId = 'openai' | 'deepseek' | typeof CUSTOM_LLM_ALIAS | z.infer<typeof providerId>;
/** Built-in providers whose endpoint and key stay pinned to their own env variables. */
export const PINNED_LLM_PROVIDERS = new Set(['deepseek', 'openai', CUSTOM_LLM_ALIAS]);

/** DeepSeek runs with thinking disabled, as it always has: the sales prompt does the reasoning. */
export const DEEPSEEK_DEFAULT_EXTRA_BODY: Readonly<Record<string, unknown>> = Object.freeze({ thinking: { type: 'disabled' } });

export type LlmMaxTokensParam = 'max_tokens' | 'max_completion_tokens';

export interface LlmProviderConfig {
  id: string;
  baseUrl: string;
  /** Env variable holding the key; null when the endpoint needs none (local server). */
  apiKeyEnv: string | null;
  local: boolean;
  dailyBudgetUsd: number | null;
  monthlyBudgetUsd: number | null;
}

export interface LlmRegistryPricing {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface LlmRegistryModel {
  alias: ModelAlias;
  provider: ProviderId;
  model: string;
  pricing: LlmRegistryPricing;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  extraBody: Readonly<Record<string, unknown>>;
  maxTokensParam: LlmMaxTokensParam;
  sendTemperature: boolean;
}

export interface LlmRegistry {
  providers: Readonly<Record<string, LlmProviderConfig>>;
  models: readonly LlmRegistryModel[];
}

/**
 * OpenAI-compatible endpoints known at the time of writing. A preset only saves typing:
 * check the provider's docs and override `baseUrl` in `providers` if it moved.
 */
const PRESETS: Readonly<Record<string, Omit<LlmProviderConfig, 'id' | 'local' | 'dailyBudgetUsd' | 'monthlyBudgetUsd'>>> = {
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
  qwen: { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  moonshot: { baseUrl: 'https://api.moonshot.ai/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
  zhipu: { baseUrl: 'https://api.z.ai/api/paas/v4', apiKeyEnv: 'ZHIPU_API_KEY' },
  minimax: { baseUrl: 'https://api.minimax.io/v1', apiKeyEnv: 'MINIMAX_API_KEY' },
  ollama: { baseUrl: 'http://localhost:11434/v1', apiKeyEnv: null },
  lmstudio: { baseUrl: 'http://localhost:1234/v1', apiKeyEnv: null },
  vllm: { baseUrl: 'http://localhost:8000/v1', apiKeyEnv: null },
};

export const LLM_PROVIDER_PRESETS: readonly string[] = Object.keys(PRESETS);

/** Body fields the transport owns; `extraBody` may never override them. */
const RESERVED_BODY_KEYS = new Set(['model', 'messages', 'max_tokens', 'max_completion_tokens', 'temperature', 'stream', 'n', 'tools', 'tool_choice']);

/** Secrets that must never be sent to a configurable endpoint. */
const FORBIDDEN_KEY_ENVS = new Set(['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'LLM_CUSTOM_API_KEY']);
const API_KEY_ENV_PATTERN = /^[A-Z][A-Z0-9_]*_API_KEY$/;

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a = 0, b = 0] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Loopback, Docker host and RFC 1918 addresses: the only hosts allowed over plain HTTP. */
export function isLocalLlmHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || host === 'host.docker.internal' || isPrivateIpv4(host);
}

/** Validates an endpoint: HTTPS anywhere, HTTP only to a local host, never credentials in the URL. */
export function parseLlmEndpoint(value: string): { baseUrl: string; local: boolean } | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'invalid URL';
  }
  if (url.username || url.password || url.search || url.hash) return 'URL must not carry credentials, a query or a fragment';
  const local = isLocalLlmHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return 'URL must use https:// (plain http:// is allowed only for localhost, host.docker.internal or a private network address)';
  }
  return { baseUrl: url.toString().replace(/\/+$/, ''), local };
}

const priceSchema = z.number().nonnegative();
const budgetSchema = z.number().nonnegative();

const providerFileSchema = z.object({
  baseUrl: z.string().min(1).optional(),
  apiKeyEnv: z.string().nullable().optional(),
  dailyBudgetUsd: budgetSchema.optional(),
  monthlyBudgetUsd: budgetSchema.optional(),
}).strict();

const modelFileSchema = z.object({
  provider: providerId,
  model: z.string().trim().min(1),
  pricing: z.object({ input: priceSchema, cachedInput: priceSchema.optional(), output: priceSchema }).strict().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
  maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  temperature: z.boolean().optional(),
}).strict();

const registryFileSchema = z.object({
  providers: z.record(identifier, providerFileSchema).optional(),
  models: z.record(z.string(), modelFileSchema),
}).strict();

export type LlmRegistryFile = z.infer<typeof registryFileSchema>;

export interface LlmCustomEnv {
  LLM_CUSTOM_MODEL: string;
  LLM_CUSTOM_PROVIDER: string;
  LLM_CUSTOM_BASE_URL: string;
  LLM_CUSTOM_API_KEY: string;
  LLM_CUSTOM_INPUT_COST_PER_MILLION_USD?: number | undefined;
  LLM_CUSTOM_CACHED_INPUT_COST_PER_MILLION_USD?: number | undefined;
  LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD?: number | undefined;
  LLM_CUSTOM_CONTEXT_WINDOW_TOKENS?: number | undefined;
  LLM_CUSTOM_MAX_OUTPUT_TOKENS?: number | undefined;
  LLM_CUSTOM_EXTRA_BODY_JSON: string;
  LLM_CUSTOM_DAILY_BUDGET_USD?: number | undefined;
  LLM_CUSTOM_MONTHLY_BUDGET_USD?: number | undefined;
}

export interface LlmRegistrySources extends LlmCustomEnv {
  LLM_MODELS_FILE: string;
  LLM_MODELS_JSON: string;
}

function checkExtraBody(extraBody: Record<string, unknown>, where: string, errors: string[]): void {
  for (const key of Object.keys(extraBody)) {
    if (RESERVED_BODY_KEYS.has(key)) errors.push(`${where}: extraBody must not set "${key}"`);
  }
}

function resolvePricing(
  pricing: { input: number; cachedInput?: number | undefined; output: number } | undefined,
  local: boolean,
  where: string,
  errors: string[],
): LlmRegistryPricing {
  if (!pricing) {
    // A paid route with no price would let the budget guard count it as free.
    if (!local) errors.push(`${where}: pricing is required for a non-local endpoint (input, cachedInput, output USD per million tokens)`);
    return { inputPerMillionUsd: 0, cachedInputPerMillionUsd: 0, outputPerMillionUsd: 0 };
  }
  if (!local && pricing.input === 0 && pricing.output === 0) errors.push(`${where}: remote models require a nonzero input or output price`);
  return { inputPerMillionUsd: pricing.input, cachedInputPerMillionUsd: pricing.cachedInput ?? pricing.input, outputPerMillionUsd: pricing.output };
}

function readRegistryFile(sources: LlmRegistrySources, errors: string[]): LlmRegistryFile[] {
  const raw: Array<[string, string]> = [];
  if (sources.LLM_MODELS_FILE.trim()) {
    try {
      raw.push(['LLM_MODELS_FILE', readFileSync(sources.LLM_MODELS_FILE.trim(), 'utf8')]);
    } catch (error) {
      errors.push(`LLM_MODELS_FILE: cannot read ${sources.LLM_MODELS_FILE.trim()} (${error instanceof Error ? error.message : 'unknown error'})`);
    }
  }
  if (sources.LLM_MODELS_JSON.trim()) raw.push(['LLM_MODELS_JSON', sources.LLM_MODELS_JSON]);
  const files: LlmRegistryFile[] = [];
  for (const [source, text] of raw) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      errors.push(`${source}: invalid JSON`);
      continue;
    }
    const parsed = registryFileSchema.safeParse(json);
    if (!parsed.success) {
      errors.push(`${source}: ${parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}`);
      continue;
    }
    files.push(parsed.data);
  }
  return files;
}

function buildProvider(id: string, override: z.infer<typeof providerFileSchema> | undefined, errors: string[]): LlmProviderConfig | null {
  const preset = PRESETS[id];
  const baseUrl = override?.baseUrl ?? preset?.baseUrl;
  if (!baseUrl) {
    errors.push(`provider "${id}": baseUrl is required (known presets: ${LLM_PROVIDER_PRESETS.join(', ')})`);
    return null;
  }
  const endpoint = parseLlmEndpoint(baseUrl);
  if (typeof endpoint === 'string') {
    errors.push(`provider "${id}": ${endpoint}`);
    return null;
  }
  const changedOrigin = preset && new URL(endpoint.baseUrl).origin !== new URL(preset.baseUrl).origin;
  if (changedOrigin && preset.apiKeyEnv && override?.apiKeyEnv === undefined) {
    errors.push(`provider "${id}": changing the preset origin requires an explicit apiKeyEnv`);
    return null;
  }
  const apiKeyEnv = override?.apiKeyEnv === undefined ? (preset?.apiKeyEnv ?? null) : override.apiKeyEnv;
  if (apiKeyEnv && Object.values(PRESETS).some(item =>
    item.apiKeyEnv === apiKeyEnv && new URL(item.baseUrl).origin !== new URL(endpoint.baseUrl).origin)) {
    errors.push(`provider "${id}": use a dedicated apiKeyEnv for this origin, not a preset key`);
    return null;
  }
  if (apiKeyEnv !== null && (!API_KEY_ENV_PATTERN.test(apiKeyEnv) || FORBIDDEN_KEY_ENVS.has(apiKeyEnv))) {
    errors.push(`provider "${id}": apiKeyEnv must be a dedicated *_API_KEY variable (got "${apiKeyEnv}")`);
    return null;
  }
  if (apiKeyEnv === null && !endpoint.local) {
    errors.push(`provider "${id}": apiKeyEnv is required for a non-local endpoint`);
    return null;
  }
  return {
    id,
    baseUrl: endpoint.baseUrl,
    apiKeyEnv,
    local: endpoint.local,
    dailyBudgetUsd: override?.dailyBudgetUsd ?? null,
    monthlyBudgetUsd: override?.monthlyBudgetUsd ?? null,
  };
}

function buildCustomSlot(sources: LlmCustomEnv, errors: string[]): { provider: LlmProviderConfig; model: LlmRegistryModel } | null {
  const model = sources.LLM_CUSTOM_MODEL.trim();
  if (!model) return null;
  const presetId = sources.LLM_CUSTOM_PROVIDER.trim().toLowerCase();
  const preset = presetId ? PRESETS[presetId] : undefined;
  if (presetId && !preset) errors.push(`LLM_CUSTOM_PROVIDER: unknown preset "${presetId}" (known: ${LLM_PROVIDER_PRESETS.join(', ')})`);
  const baseUrl = sources.LLM_CUSTOM_BASE_URL.trim() || preset?.baseUrl;
  if (!baseUrl) {
    errors.push('LLM_CUSTOM_BASE_URL (or LLM_CUSTOM_PROVIDER) is required when LLM_CUSTOM_MODEL is set');
    return null;
  }
  const endpoint = parseLlmEndpoint(baseUrl);
  if (typeof endpoint === 'string') {
    errors.push(`LLM_CUSTOM_BASE_URL: ${endpoint}`);
    return null;
  }
  if (!endpoint.local && sources.LLM_CUSTOM_API_KEY.trim() === '') {
    errors.push('LLM_CUSTOM_API_KEY is required for a non-local LLM_CUSTOM_BASE_URL');
  }
  let extraBody: Record<string, unknown> = {};
  if (sources.LLM_CUSTOM_EXTRA_BODY_JSON.trim()) {
    const parsed = z.record(z.string(), z.unknown()).safeParse((() => {
      try { return JSON.parse(sources.LLM_CUSTOM_EXTRA_BODY_JSON); } catch { return null; }
    })());
    if (parsed.success) extraBody = parsed.data;
    else errors.push('LLM_CUSTOM_EXTRA_BODY_JSON must be a JSON object');
  }
  checkExtraBody(extraBody, 'LLM_CUSTOM_EXTRA_BODY_JSON', errors);
  const input = sources.LLM_CUSTOM_INPUT_COST_PER_MILLION_USD;
  const output = sources.LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD;
  const pricing = input === undefined || output === undefined
    ? undefined
    : { input, cachedInput: sources.LLM_CUSTOM_CACHED_INPUT_COST_PER_MILLION_USD, output };
  if (endpoint.local && sources.LLM_CUSTOM_CONTEXT_WINDOW_TOKENS === undefined) {
    errors.push('LLM_CUSTOM_CONTEXT_WINDOW_TOKENS is required for a local model (local servers often default to a small context)');
  }
  return {
    provider: {
      id: CUSTOM_LLM_ALIAS,
      baseUrl: endpoint.baseUrl,
      apiKeyEnv: 'LLM_CUSTOM_API_KEY',
      local: endpoint.local,
      dailyBudgetUsd: sources.LLM_CUSTOM_DAILY_BUDGET_USD ?? null,
      monthlyBudgetUsd: sources.LLM_CUSTOM_MONTHLY_BUDGET_USD ?? null,
    },
    model: {
      alias: CUSTOM_LLM_ALIAS,
      provider: CUSTOM_LLM_ALIAS,
      model,
      pricing: resolvePricing(pricing, endpoint.local, 'LLM_CUSTOM_*_COST_PER_MILLION_USD', errors),
      contextWindowTokens: sources.LLM_CUSTOM_CONTEXT_WINDOW_TOKENS ?? null,
      maxOutputTokens: sources.LLM_CUSTOM_MAX_OUTPUT_TOKENS ?? null,
      extraBody,
      maxTokensParam: 'max_tokens',
      sendTemperature: true,
    },
  };
}

/** Builds the custom catalog. Returns the errors instead of throwing so env can report them. */
export function buildLlmRegistry(sources: LlmRegistrySources): { registry: LlmRegistry; errors: string[] } {
  const errors: string[] = [];
  const providers: Record<string, LlmProviderConfig> = {};
  const models: LlmRegistryModel[] = [];
  const aliases = new Set<string>([...BUILT_IN_LLM_ALIASES, CUSTOM_LLM_ALIAS]);

  const custom = buildCustomSlot(sources, errors);
  if (custom) {
    providers[CUSTOM_LLM_ALIAS] = custom.provider;
    models.push(custom.model);
  }

  for (const file of readRegistryFile(sources, errors)) {
    for (const [id, override] of Object.entries(file.providers ?? {})) {
      if (PINNED_LLM_PROVIDERS.has(id)) {
        errors.push(`provider "${id}" is built in and configured through its own env variables`);
        continue;
      }
      if (providers[id]) {
        errors.push(`provider "${id}" is declared twice`);
        continue;
      }
      const provider = buildProvider(id, override, errors);
      if (provider) providers[id] = provider;
    }
    for (const [alias, entry] of Object.entries(file.models)) {
      const where = `model "${alias}"`;
      const validatedAlias = modelAlias.safeParse(alias);
      if (!validatedAlias.success) {
        errors.push(`${where}: alias must be lowercase letters, digits, . - (max 32) and not "none"`);
        continue;
      }
      if (aliases.has(alias)) {
        errors.push(`${where}: alias already exists`);
        continue;
      }
      if (entry.provider === CUSTOM_LLM_ALIAS) {
        errors.push(`${where}: provider "custom" is reserved for LLM_CUSTOM_*`);
        continue;
      }
      const builtIn = entry.provider === 'deepseek' || entry.provider === 'openai';
      if (!builtIn && !providers[entry.provider]) {
        const provider = buildProvider(entry.provider, undefined, errors);
        if (!provider) continue;
        providers[entry.provider] = provider;
      }
      const local = builtIn ? false : (providers[entry.provider]?.local ?? false);
      if (entry.provider === 'openai' && (entry.extraBody || entry.maxTokensParam || entry.temperature !== undefined)) {
        errors.push(`${where}: extraBody, maxTokensParam and temperature apply to Chat Completions providers only`);
      }
      const extraBody = entry.extraBody ?? {};
      checkExtraBody(extraBody, where, errors);
      if (local && entry.contextWindowTokens === undefined) {
        errors.push(`${where}: contextWindowTokens is required for a local model (local servers often default to a small context)`);
      }
      aliases.add(alias);
      models.push({
        alias: validatedAlias.data,
        provider: entry.provider,
        model: entry.model,
        pricing: resolvePricing(entry.pricing, local, where, errors),
        contextWindowTokens: entry.contextWindowTokens ?? null,
        maxOutputTokens: entry.maxOutputTokens ?? null,
        extraBody,
        maxTokensParam: entry.maxTokensParam ?? 'max_tokens',
        sendTemperature: entry.temperature ?? true,
      });
    }
  }
  const origins = new Map<string, string>();
  for (const { apiKeyEnv, baseUrl } of Object.values(providers)) {
    if (!apiKeyEnv) continue;
    const origin = new URL(baseUrl).origin;
    if (origins.has(apiKeyEnv) && origins.get(apiKeyEnv) !== origin) errors.push('Different origins require dedicated apiKeyEnv variables');
    origins.set(apiKeyEnv, origin);
  }
  return { registry: { providers, models }, errors };
}

export function llmRegistryAliases(registry: LlmRegistry): ModelAlias[] {
  return [...BUILT_IN_LLM_ALIASES, ...registry.models.map(model => model.alias)];
}

/**
 * Experiment arms in declaration order (the order fixes each bucket's arm). Empty
 * `LLM_EXPERIMENT_WEIGHTS` keeps the legacy three percentages, so a running experiment
 * keeps its fingerprint and buckets.
 */
export function parseExperimentWeights(
  weights: string,
  legacy: { deepseek: number; luna: number; terra: number },
): Record<string, number> | string {
  if (weights.trim() === '') return { deepseek: legacy.deepseek, luna: legacy.luna, terra: legacy.terra };
  const result: Record<string, number> = {};
  for (const part of weights.split(',').map(item => item.trim()).filter(Boolean)) {
    const match = /^([a-z][a-z0-9.-]{0,31})\s*[:=]\s*(\d{1,3})$/.exec(part.toLowerCase());
    if (!match?.[1] || match[2] === undefined) return `invalid entry "${part}" (expected alias:percent)`;
    const percent = Number(match[2]);
    if (percent > 100) return `invalid percent in "${part}"`;
    if (match[1] in result) return `alias "${match[1]}" appears twice`;
    result[match[1]] = percent;
  }
  return result;
}
