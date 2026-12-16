import { createHash } from 'node:crypto';
import type { Repositories } from '../../db/repositories/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { reportLlmBudgetThreshold } from '../whatsapp-operational-health.js';
import { modelAlias, parseExperimentWeights } from '../../config/llm-registry.js';
import {
  getLlmModelAliases,
  getLlmModelSpec,
  getProviderBudget,
  isLlmModelConfigured,
  llmCredentialName,
  parseLlmModelAlias,
  type LlmModelAlias,
  type LlmProvider,
} from './llm-models.js';
import { customerRefFor, defaultLlmRoute, type LlmPurpose, type LlmRoute } from './llm-router.js';

/**
 * Decides which model serves a turn. Priority, highest first:
 *   1. provider budget (an exhausted provider share always routes to the fallback)
 *   2. owner override (`/llmuse`, customer replies only)
 *   3. sticky experiment arm (customer replies only)
 *   4. env default for the purpose (LLM_PRIMARY/ANALYZER/FOLLOWUP_MODEL)
 * The experiment assignment is recorded even when 1 or 2 serve another model, so
 * reports can tell "assigned to Terra" from "answered by Terra".
 *
 * Routing must never break a reply: any repository error falls back to the env route.
 */

export interface LlmExperimentConfig {
  enabled: boolean;
  experimentId: string;
  /** Arm → percent, in declaration order (the order fixes which bucket maps to which arm). */
  weights: Record<string, number>;
  newCustomersOnly: boolean;
}

export function getLlmExperimentConfig(): LlmExperimentConfig {
  const legacy = {
    deepseek: env.LLM_EXPERIMENT_DEEPSEEK_PERCENT,
    luna: env.LLM_EXPERIMENT_LUNA_PERCENT,
    terra: env.LLM_EXPERIMENT_TERRA_PERCENT,
  };
  const weights = parseExperimentWeights(env.LLM_EXPERIMENT_WEIGHTS, legacy);
  return {
    enabled: env.LLM_EXPERIMENT_ENABLED,
    experimentId: env.LLM_EXPERIMENT_ID,
    // Env validation already rejected an invalid string; legacy weights are the safe default.
    weights: typeof weights === 'string' ? legacy : weights,
    newCustomersOnly: env.LLM_EXPERIMENT_NEW_CUSTOMERS_ONLY,
  };
}

/** `deepseek 80% / qwen 20%`, for Telegram status lines. */
export function formatExperimentWeights(weights: LlmExperimentConfig['weights']): string {
  return Object.entries(weights).map(([alias, percent]) => `${alias} ${percent}%`).join(' / ');
}

/** Non-secret snapshot of the experiment: arms, weights and the concrete model ids. */
export function experimentSnapshotJson(config = getLlmExperimentConfig()): string {
  return JSON.stringify({
    experimentId: config.experimentId,
    weights: config.weights,
    newCustomersOnly: config.newCustomersOnly,
    // Arms only: adding an unrelated model to the catalog must not change a running experiment.
    models: Object.fromEntries(Object.keys(config.weights).map(alias => [alias, safeModelId(alias)])),
    fallback: env.LLM_AUTO_FAILOVER_ENABLED ? env.LLM_FALLBACK_MODEL : 'none',
    analyzer: env.LLM_ANALYZER_MODEL,
    followup: env.LLM_FOLLOWUP_MODEL,
  });
}

function safeModelId(alias: string): string {
  const parsed = parseLlmModelAlias(alias);
  return parsed ? getLlmModelSpec(parsed).model : alias;
}

export function experimentFingerprint(config = getLlmExperimentConfig()): string {
  return createHash('sha256').update(experimentSnapshotJson(config)).digest('hex').slice(0, 12);
}

/** Deterministic 0-99 bucket: the same customer lands in the same arm on every host. */
export function experimentBucket(experimentId: string, customerKey: string): number {
  const hex = createHash('sha256').update(`${experimentId}:${customerKey}`).digest('hex').slice(0, 8);
  return Number.parseInt(hex, 16) % 100;
}

export function armForBucket(bucket: number, weights: LlmExperimentConfig['weights']): LlmModelAlias {
  let cumulative = 0;
  for (const [alias, percent] of Object.entries(weights)) {
    cumulative += percent;
    if (bucket < cumulative) return modelAlias.parse(alias);
  }
  return 'deepseek';
}

function periodStarts(now = new Date()): { day: string; month: string } {
  return {
    day: `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
    month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
  };
}

/**
 * Provider share of the AI budget. OpenAI and any registry provider with a cap have
 * their own; DeepSeek is the floor and is bounded by the global budget only.
 */
export function isProviderWithinBudget(repos: Repositories, provider: LlmProvider): boolean {
  const budget = getProviderBudget(provider);
  if (!budget) return true;
  const { day, month } = periodStarts();
  const checks: Array<[string, number, number]> = [];
  if (Number.isFinite(budget.dailyUsd)) checks.push(['dia', repos.llm.getProviderCost(provider, day), budget.dailyUsd]);
  if (Number.isFinite(budget.monthlyUsd)) checks.push(['mes', repos.llm.getProviderCost(provider, month), budget.monthlyUsd]);
  let allowed = true;
  for (const [period, spent, limit] of checks) {
    if (spent >= limit) {
      allowed = false;
      logger.warn({ provider, period, spentUsd: spent, limitUsd: limit }, '[LLM_BUDGET] provider budget exhausted; routing to fallback');
      void reportLlmBudgetThreshold(provider, spent, limit, period);
    } else if (limit > 0 && spent >= limit * (env.LLM_BUDGET_ALERT_PERCENT / 100)) {
      void reportLlmBudgetThreshold(provider, spent, limit, period);
    }
  }
  return allowed;
}

function resolveExperimentArm(repos: Repositories, customerPhone: string): { experimentId: string; assigned: LlmModelAlias } | null {
  const config = getLlmExperimentConfig();
  if (!config.enabled) return null;
  let assignment = repos.llm.getAssignment(config.experimentId, customerPhone);
  if (!assignment) {
    if (config.newCustomersOnly && repos.llm.hasPriorReplyUsage(customerPhone)) return null;
    const bucket = experimentBucket(config.experimentId, customerPhone);
    const arm = armForBucket(bucket, config.weights);
    assignment = repos.llm.createAssignment({
      experimentId: config.experimentId,
      customerPhone,
      assignedModel: arm,
      assignedProvider: getLlmModelSpec(arm).provider,
      bucket,
      source: 'experiment',
      configFingerprint: experimentFingerprint(config),
    });
    logger.info({
      customerRef: customerRefFor(customerPhone),
      experimentId: config.experimentId,
      assignedModel: assignment.assignedModel,
      bucket: assignment.bucket,
    }, '[LLM_ASSIGNMENT] customer assigned');
  }
  const assigned = parseLlmModelAlias(assignment.assignedModel);
  return assigned ? { experimentId: config.experimentId, assigned } : null;
}

export interface ResolveLlmRouteInput {
  customerPhone: string;
  purpose: LlmPurpose;
}

export function resolveLlmRoute(repos: Repositories, input: ResolveLlmRouteInput): LlmRoute {
  const route = defaultLlmRoute(input.purpose);
  const withinBudget = (provider: LlmProvider): boolean => {
    try {
      return isProviderWithinBudget(repos, provider);
    } catch (err) {
      logger.error({ err, provider }, '[LLM_BUDGET] cannot verify provider spend');
      return false;
    }
  };
  route.withinBudget = withinBudget;
  try {
    if (input.purpose === 'reply') {
      const arm = resolveExperimentArm(repos, input.customerPhone);
      if (arm) {
        route.experimentId = arm.experimentId;
        route.assignedModel = arm.assigned;
        if (isLlmModelConfigured(arm.assigned)) {
          route.primary = arm.assigned;
          route.source = 'experiment';
        }
      }
      const override = parseLlmModelAlias(repos.llm.getOverride()?.alias);
      if (override && isLlmModelConfigured(override)) {
        route.primary = override;
        route.source = 'override';
      }
    }
    if (route.fallback && getProviderBudget(getLlmModelSpec(route.fallback).provider) === null
      && !withinBudget(getLlmModelSpec(route.primary).provider)) {
      route.primary = route.fallback;
      route.source = 'budget';
    }
  } catch (err) {
    logger.error({ err, customerRef: customerRefFor(input.customerPhone), purpose: input.purpose }, '[LLM_ROUTE] resolution failed; env default used');
    return { ...defaultLlmRoute(input.purpose), withinBudget };
  }
  logger.debug({
    customerRef: customerRefFor(input.customerPhone),
    purpose: route.purpose,
    primary: route.primary,
    fallback: route.fallback,
    source: route.source,
    experimentId: route.experimentId,
    assignedModel: route.assignedModel,
  }, '[LLM_ROUTE]');
  return route;
}

/**
 * Routes that cannot work: a fallback or experiment arm without its key, or an
 * unconfigured purpose model while DeepSeek (the floor) has no key either.
 */
export function llmRouteProblems(): string[] {
  const problems: string[] = [];
  const missing = (alias: LlmModelAlias): string => llmCredentialName(getLlmModelSpec(alias).provider) ?? 'a credential';
  const floorReady = isLlmModelConfigured('deepseek');
  const purposes: Array<[string, LlmModelAlias]> = [
    ['LLM_PRIMARY_MODEL', env.LLM_PRIMARY_MODEL],
    ['LLM_ANALYZER_MODEL', env.LLM_ANALYZER_MODEL],
    ['LLM_FOLLOWUP_MODEL', env.LLM_FOLLOWUP_MODEL],
  ];
  for (const [key, alias] of purposes) {
    if (!isLlmModelConfigured(alias) && !floorReady) problems.push(`${key}=${alias} needs ${missing(alias)} (DeepSeek, the floor, has no key either)`);
  }
  const keyed: Array<[string, LlmModelAlias]> = [];
  if (env.LLM_FALLBACK_MODEL !== 'none') keyed.push(['LLM_FALLBACK_MODEL', env.LLM_FALLBACK_MODEL]);
  const config = getLlmExperimentConfig();
  if (config.enabled) {
    for (const [alias, percent] of Object.entries(config.weights)) if (percent > 0) keyed.push(['experiment arm', modelAlias.parse(alias)]);
  }
  for (const [key, alias] of keyed) {
    if (!isLlmModelConfigured(alias)) problems.push(`${missing(alias)} is required when ${key} uses ${alias}`);
  }
  return problems;
}

/** Startup: refuse a broken route, log the effective routing, pin the experiment's first configuration. */
export function initLlmRouting(repos: Repositories): void {
  if (env.AI_ENABLED) {
    const problems = llmRouteProblems();
    if (problems.length > 0) throw new Error(`[LLM_CONFIG] ${problems.join('; ')}`);
  }
  const config = getLlmExperimentConfig();
  logger.info({
    reply: env.LLM_PRIMARY_MODEL,
    analyzer: env.LLM_ANALYZER_MODEL,
    followup: env.LLM_FOLLOWUP_MODEL,
    fallback: env.LLM_AUTO_FAILOVER_ENABLED ? env.LLM_FALLBACK_MODEL : 'none',
    models: Object.fromEntries(getLlmModelAliases().map(alias => [alias, `${getLlmModelSpec(alias).provider}:${getLlmModelSpec(alias).model}`])),
    openaiConfigured: env.OPENAI_API_KEY.trim() !== '',
    override: repos.llm.getOverride()?.alias ?? null,
    experiment: config.enabled ? { id: config.experimentId, weights: config.weights, newCustomersOnly: config.newCustomersOnly } : null,
  }, '[LLM_CONFIG] routing');
  if (env.OPENAI_API_KEY.trim() === '') {
    logger.warn('[LLM_CONFIG] OPENAI_API_KEY is empty: OpenAI routes (terra/luna) are served by DeepSeek');
  }
  for (const alias of new Set([env.LLM_PRIMARY_MODEL, env.LLM_ANALYZER_MODEL, env.LLM_FOLLOWUP_MODEL])) {
    if (!isLlmModelConfigured(alias)) {
      logger.warn({ alias, credential: llmCredentialName(getLlmModelSpec(alias).provider) }, '[LLM_CONFIG] model has no credential: its purpose is served by DeepSeek');
    }
  }
  if (!config.enabled) return;
  const fingerprint = experimentFingerprint(config);
  const stored = repos.llm.recordExperimentSnapshot(config.experimentId, experimentSnapshotJson(config), fingerprint);
  if (stored !== fingerprint) {
    logger.warn({ experimentId: config.experimentId, stored, current: fingerprint },
      '[LLM_CONFIG] experiment configuration changed since it started; existing customers keep their arm. Use a new LLM_EXPERIMENT_ID for a clean comparison.');
  }
}
