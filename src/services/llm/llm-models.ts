import { env, LLM_MODEL_ALIAS_VALUES } from '../../config/env.js';
import { CUSTOM_LLM_ALIAS, DEEPSEEK_DEFAULT_EXTRA_BODY, llmRegistryAliases, parseExperimentWeights, type LlmMaxTokensParam, type LlmRegistryModel, type ModelAlias, type ProviderId } from '../../config/llm-registry.js';

/**
 * The model catalog the bot can route to. Business code only ever sees an alias;
 * the provider, the concrete model id, endpoint, limits and price list live here.
 * Built-in aliases read their legacy env variables on every call; any other model
 * comes from the validated registry (`LLM_CUSTOM_*`, `LLM_MODELS_FILE`/`_JSON`), so
 * adding a model is configuration only.
 */
export const BUILT_IN_LLM_MODEL_ALIASES = LLM_MODEL_ALIAS_VALUES;
export function getLlmModelAliases(): readonly ModelAlias[] {
  return llmRegistryAliases(env.LLM_REGISTRY);
}
export type LlmModelAlias = ModelAlias;
export type LlmProvider = ProviderId;
/** `responses` = OpenAI Responses API; every other provider speaks Chat Completions. */
export type LlmProtocol = 'chat_completions' | 'responses';

export interface LlmPricing {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface LlmModelSpec {
  alias: LlmModelAlias;
  provider: LlmProvider;
  protocol: LlmProtocol;
  model: string;
  pricing: LlmPricing;
  /** Identifies the price list a cost estimate used, so old rows stay explainable. */
  pricingVersion: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  /** Chat Completions only. Never carries a secret: the key is read by `llmCredential`. */
  baseUrl: string;
  local: boolean;
  extraBody: Readonly<Record<string, unknown>>;
  maxTokensParam: LlmMaxTokensParam;
  sendTemperature: boolean;
}

export interface LlmProviderBudget {
  dailyUsd: number;
  monthlyUsd: number;
}

export function parseLlmModelAlias(value: string | null | undefined): LlmModelAlias | null {
  const normalized = value?.trim().toLowerCase();
  return getLlmModelAliases().find(alias => alias === normalized) ?? null;
}

function pricingVersion(pricing: LlmPricing): string {
  return `${pricing.inputPerMillionUsd}/${pricing.cachedInputPerMillionUsd}/${pricing.outputPerMillionUsd}`;
}

function builtInSpec(alias: LlmModelAlias, provider: LlmProvider, model: string, pricing: LlmPricing): LlmModelSpec {
  const openai = provider === 'openai';
  return {
    alias,
    provider,
    protocol: openai ? 'responses' : 'chat_completions',
    model,
    pricing,
    pricingVersion: pricingVersion(pricing),
    // Built-ins share the limits the bot has always used for every model.
    contextWindowTokens: env.DEEPSEEK_CONTEXT_WINDOW_TOKENS,
    maxOutputTokens: env.DEEPSEEK_MAX_OUTPUT_TOKENS,
    baseUrl: openai ? env.OPENAI_BASE_URL : env.DEEPSEEK_BASE_URL,
    local: false,
    extraBody: openai ? {} : DEEPSEEK_DEFAULT_EXTRA_BODY,
    maxTokensParam: 'max_tokens',
    sendTemperature: true,
  };
}

function registrySpec(entry: LlmRegistryModel): LlmModelSpec {
  const builtIn = entry.provider === 'deepseek' || entry.provider === 'openai';
  const provider = env.LLM_REGISTRY.providers[entry.provider];
  return {
    alias: entry.alias,
    provider: entry.provider,
    protocol: entry.provider === 'openai' ? 'responses' : 'chat_completions',
    model: entry.model,
    pricing: entry.pricing,
    pricingVersion: pricingVersion(entry.pricing),
    contextWindowTokens: entry.contextWindowTokens ?? env.DEEPSEEK_CONTEXT_WINDOW_TOKENS,
    maxOutputTokens: entry.maxOutputTokens ?? env.DEEPSEEK_MAX_OUTPUT_TOKENS,
    baseUrl: builtIn ? (entry.provider === 'openai' ? env.OPENAI_BASE_URL : env.DEEPSEEK_BASE_URL) : (provider?.baseUrl ?? ''),
    local: builtIn ? false : (provider?.local ?? false),
    extraBody: entry.provider === 'deepseek' && Object.keys(entry.extraBody).length === 0 ? DEEPSEEK_DEFAULT_EXTRA_BODY : entry.extraBody,
    maxTokensParam: entry.maxTokensParam,
    sendTemperature: entry.sendTemperature,
  };
}

export function getLlmModelSpec(alias: LlmModelAlias): LlmModelSpec {
  if (alias === 'luna') {
    return builtInSpec(alias, 'openai', env.OPENAI_LUNA_MODEL, {
      inputPerMillionUsd: env.OPENAI_LUNA_INPUT_COST_PER_MILLION_USD,
      cachedInputPerMillionUsd: env.OPENAI_LUNA_CACHED_INPUT_COST_PER_MILLION_USD,
      outputPerMillionUsd: env.OPENAI_LUNA_OUTPUT_COST_PER_MILLION_USD,
    });
  }
  if (alias === 'terra') {
    return builtInSpec(alias, 'openai', env.OPENAI_TERRA_MODEL, {
      inputPerMillionUsd: env.OPENAI_TERRA_INPUT_COST_PER_MILLION_USD,
      cachedInputPerMillionUsd: env.OPENAI_TERRA_CACHED_INPUT_COST_PER_MILLION_USD,
      outputPerMillionUsd: env.OPENAI_TERRA_OUTPUT_COST_PER_MILLION_USD,
    });
  }
  if (alias === 'deepseek') {
    return builtInSpec(alias, 'deepseek', env.DEEPSEEK_MODEL, {
      inputPerMillionUsd: env.DEEPSEEK_INPUT_COST_PER_MILLION_USD,
      cachedInputPerMillionUsd: env.DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD,
      outputPerMillionUsd: env.DEEPSEEK_OUTPUT_COST_PER_MILLION_USD,
    });
  }
  const entry = env.LLM_REGISTRY.models.find(model => model.alias === alias);
  if (!entry) throw new Error(`[LLM_CONFIG] unknown model alias "${alias}"`);
  return registrySpec(entry);
}

/** Name of the env variable holding a provider's key, or null when none is needed. */
export function llmCredentialName(provider: LlmProvider): string | null {
  if (provider === 'deepseek') return 'DEEPSEEK_API_KEY';
  if (provider === 'openai') return 'OPENAI_API_KEY';
  if (provider === CUSTOM_LLM_ALIAS) return 'LLM_CUSTOM_API_KEY';
  return env.LLM_REGISTRY.providers[provider]?.apiKeyEnv ?? null;
}

/** The provider key, read at call time. Never log the returned value. */
export function llmCredential(provider: LlmProvider): string {
  if (provider === 'deepseek') return env.DEEPSEEK_API_KEY;
  if (provider === 'openai') return env.OPENAI_API_KEY;
  if (provider === CUSTOM_LLM_ALIAS) return env.LLM_CUSTOM_API_KEY;
  const name = env.LLM_REGISTRY.providers[provider]?.apiKeyEnv;
  return name ? (process.env[name] ?? '') : '';
}

/** A model is routable only when its provider has a credential (a local server may need none). */
export function isLlmModelConfigured(alias: LlmModelAlias): boolean {
  const spec = getLlmModelSpec(alias);
  if (spec.local && llmCredentialName(spec.provider) === null) return true;
  if (spec.local && spec.provider === CUSTOM_LLM_ALIAS) return true;
  return llmCredential(spec.provider).trim() !== '';
}

/** Daily/monthly cap of a provider's spend, or null when only the global budget applies. */
export function getProviderBudget(provider: string): LlmProviderBudget | null {
  if (provider === 'openai') return { dailyUsd: env.OPENAI_DAILY_BUDGET_USD, monthlyUsd: env.OPENAI_MONTHLY_BUDGET_USD };
  const config = env.LLM_REGISTRY.providers[provider];
  if (!config || (config.dailyBudgetUsd === null && config.monthlyBudgetUsd === null)) return null;
  return { dailyUsd: config.dailyBudgetUsd ?? Number.POSITIVE_INFINITY, monthlyUsd: config.monthlyBudgetUsd ?? Number.POSITIVE_INFINITY };
}

/** Providers with their own cap, for reports. OpenAI first, as before. */
export function budgetedLlmProviders(): LlmProvider[] {
  const providers = new Set<LlmProvider>(['openai']);
  for (const alias of getLlmModelAliases()) {
    const provider = getLlmModelSpec(alias).provider;
    if (getProviderBudget(provider)) providers.add(provider);
  }
  return [...providers];
}

/** Aliases some route can reach: purposes, the fallback and enabled experiment arms. */
export function llmAliasesInUse(): LlmModelAlias[] {
  const aliases = new Set<string>([env.LLM_PRIMARY_MODEL, env.LLM_ANALYZER_MODEL, env.LLM_FOLLOWUP_MODEL]);
  if (env.LLM_AUTO_FAILOVER_ENABLED && env.LLM_FALLBACK_MODEL !== 'none') aliases.add(env.LLM_FALLBACK_MODEL);
  if (env.LLM_EXPERIMENT_ENABLED) {
    const weights = parseExperimentWeights(env.LLM_EXPERIMENT_WEIGHTS, {
      deepseek: env.LLM_EXPERIMENT_DEEPSEEK_PERCENT,
      luna: env.LLM_EXPERIMENT_LUNA_PERCENT,
      terra: env.LLM_EXPERIMENT_TERRA_PERCENT,
    });
    if (typeof weights !== 'string') {
      for (const [alias, percent] of Object.entries(weights)) if (percent > 0) aliases.add(alias);
    }
  }
  return getLlmModelAliases().filter(alias => aliases.has(alias));
}

/** Alias for a stored model id (`ai_usage.model`), or null for an unknown/legacy id. */
export function aliasForModelId(modelId: string | null | undefined, provider?: LlmProvider | null): LlmModelAlias | null {
  if (!modelId) return null;
  return getLlmModelAliases().find(alias => {
    const spec = getLlmModelSpec(alias);
    return spec.model === modelId && (!provider || spec.provider === provider);
  }) ?? null;
}
