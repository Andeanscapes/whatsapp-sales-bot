import { createHash } from 'node:crypto';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { requestChatCompletion, type ChatCompletionDiagnostics, type ChatCompletionResult } from './chat-completions.js';
import { requestDeepSeekCompletion } from './deepseek-completion.js';
import { requestOpenAiCompletion } from './openai-completion.js';
import { claimLlmAttempt, isLlmModelAvailable } from './llm-health.js';
import { getLlmModelSpec, isLlmModelConfigured, llmCredential, type LlmModelAlias, type LlmModelSpec, type LlmProvider } from './llm-models.js';
import { isPolicyError, type LlmCompletionRequest, type LlmFailureKind, type LlmProviderResult } from './llm-provider.js';

/**
 * Provider-agnostic completion entry point. Every LLM call in the bot (customer
 * reply, corrective rewrite, lead analyzer, consent ask) goes through
 * `runRoutedCompletion`, so model choice, failover, circuit breaking and attempt
 * metadata live here and never in sales code.
 *
 * Attempt policy: at most two provider attempts per generation. The second is the
 * fallback model when the first failed and a different, healthy fallback exists;
 * otherwise a same-model retry only when the caller asked for one. The engine's own
 * single corrective rewrite is a separate generation with its own two-attempt cap.
 */

export type LlmPurpose = 'reply' | 'lead_analysis' | 'follow_up';
export type LlmRouteSource = 'default' | 'experiment' | 'override' | 'budget' | 'unconfigured';
export type LlmAttemptKind = 'primary' | 'fallback' | 'retry';

export interface LlmRoute {
  purpose: LlmPurpose;
  primary: LlmModelAlias;
  /** Null when failover is disabled. May equal `primary` (same-model retry only). */
  fallback: LlmModelAlias | null;
  source: LlmRouteSource;
  experimentId: string | null;
  /** The experiment arm, kept even when an override, budget or outage serves another model. */
  assignedModel: LlmModelAlias | null;
  withinBudget?: (provider: LlmProvider) => boolean;
}

export interface LlmAttemptMeta {
  alias: LlmModelAlias;
  provider: LlmProvider;
  requestedModel: string;
  servedModel: string | null;
  attemptNumber: number;
  attemptKind: LlmAttemptKind;
  fallbackReason: string | null;
  latencyMs: number;
  httpStatus: number | null;
  requestId: string | null;
  failure: LlmFailureKind | 'unusable_content' | null;
  finishReason: string | null;
  reasoningTokens: number;
  pricingVersion: string;
  promptFingerprint: string;
  route: LlmRoute;
}

export interface RoutedAttempt {
  result: LlmProviderResult;
  meta: LlmAttemptMeta;
  usable: boolean;
}

export interface LlmLogContext {
  turnId?: string | null;
  customerRef?: string | null;
}

export interface RunRoutedCompletionInput {
  route: LlmRoute;
  request: LlmCompletionRequest;
  /** Optional conversation turns between the system prompt and current customer message. */
  history?: readonly { role: 'user' | 'assistant'; content: string }[];
  retrySameModel: boolean;
  /** Extra content check on a provider-successful result (e.g. minimum length). */
  isUsable?: (result: LlmProviderResult) => boolean;
  /** Re-checked before each attempt (global AI budget). */
  canAttempt?: () => boolean;
  onAttempt?: (attempt: RoutedAttempt) => void;
  logContext?: LlmLogContext;
}

/** Stable, non-reversible customer reference for logs. The database keeps the real key. */
export function customerRefFor(phone: string | null | undefined): string | null {
  if (!phone) return null;
  return createHash('sha256').update(phone).digest('hex').slice(0, 10);
}

export function promptFingerprintOf(request: LlmCompletionRequest): string {
  const system = request.messages.find(message => message.role === 'system')?.content ?? '';
  return createHash('sha256').update(system).digest('hex').slice(0, 12);
}

function configuredPrimaryFor(purpose: LlmPurpose): LlmModelAlias {
  if (purpose === 'lead_analysis') return env.LLM_ANALYZER_MODEL;
  if (purpose === 'follow_up') return env.LLM_FOLLOWUP_MODEL;
  return env.LLM_PRIMARY_MODEL;
}

export function configuredFallback(): LlmModelAlias | null {
  if (!env.LLM_AUTO_FAILOVER_ENABLED || env.LLM_FALLBACK_MODEL === 'none') return null;
  return isLlmModelConfigured(env.LLM_FALLBACK_MODEL) ? env.LLM_FALLBACK_MODEL : null;
}

/** Env-only route: what a purpose uses with no override, experiment or budget pressure. */
export function defaultLlmRoute(purpose: LlmPurpose): LlmRoute {
  const configured = configuredPrimaryFor(purpose);
  const usable = isLlmModelConfigured(configured);
  return {
    purpose,
    primary: usable ? configured : 'deepseek',
    fallback: configuredFallback(),
    source: usable ? 'default' : 'unconfigured',
    experimentId: null,
    assignedModel: null,
  };
}

const CHARS_PER_TOKEN_ESTIMATE = 3;

/** Approximation for context planning, not a provider tokenizer. */
export function estimateRequestTokens(request: LlmCompletionRequest): number {
  return request.messages.reduce((total, message) => total + Math.ceil(message.content.length / CHARS_PER_TOKEN_ESTIMATE), 0);
}

function sendChatCompletion(spec: LlmModelSpec, request: LlmCompletionRequest, diagnostics: ChatCompletionDiagnostics): Promise<ChatCompletionResult | null> {
  const input = {
    messages: request.messages,
    maxTokens: request.maxTokens,
    temperature: request.temperature,
    timeoutMs: request.timeoutMs,
    logTag: request.logTag,
    diagnostics,
  };
  if (spec.provider === 'deepseek') return requestDeepSeekCompletion({ ...input, model: spec.model, extraBody: spec.extraBody });
  return requestChatCompletion({
    provider: spec.provider,
    baseUrl: spec.baseUrl,
    apiKey: llmCredential(spec.provider),
    model: spec.model,
    extraBody: spec.extraBody,
    maxTokensParam: spec.maxTokensParam,
    sendTemperature: spec.sendTemperature,
  }, input);
}

/** The request for one model: output capped at the model's limit; null when it cannot fit. */
function requestForModel(spec: LlmModelSpec, { request, history = [] }: RunRoutedCompletionInput): LlmCompletionRequest | null {
  const maxTokens = Math.min(request.maxTokens, spec.maxOutputTokens);
  let remaining = spec.contextWindowTokens - maxTokens - estimateRequestTokens(request);
  if (remaining < 0) return null;
  let chars = env.DEEPSEEK_HISTORY_MAX_CHARS;
  let start = history.length;
  while (start > 0) {
    const turn = history[start - 1];
    if (!turn) break;
    chars -= turn.content.length;
    remaining -= Math.ceil(turn.content.length / CHARS_PER_TOKEN_ESTIMATE);
    if (chars < 0 || remaining < 0) break;
    start--;
  }
  const messages = [...request.messages];
  messages.splice(-1, 0, ...history.slice(start).map(({ role, content }) => ({ role, content })));
  return { ...request, maxTokens, messages };
}

async function callProvider(spec: LlmModelSpec, request: LlmCompletionRequest): Promise<LlmProviderResult> {
  if (spec.protocol === 'responses') return requestOpenAiCompletion(spec.model, request);
  const startedAt = Date.now();
  const diagnostics: ChatCompletionDiagnostics = {};
  const completion = await sendChatCompletion(spec, request, diagnostics);
  const latencyMs = Date.now() - startedAt;
  const base: LlmProviderResult = {
    provider: spec.provider,
    requestedModel: spec.model,
    servedModel: completion?.servedModel ?? null,
    content: completion?.content ?? '',
    finishReason: completion?.finishReason ?? null,
    promptTokens: completion?.promptTokens ?? 0,
    cachedPromptTokens: completion?.cachedPromptTokens ?? 0,
    completionTokens: completion?.completionTokens ?? 0,
    reasoningTokens: completion?.reasoningTokens ?? 0,
    latencyMs,
    httpStatus: diagnostics.httpStatus ?? null,
    requestId: diagnostics.requestId ?? null,
    failure: null,
  };
  if (!completion) return { ...base, failure: diagnostics.failure ?? 'network' };
  if (isPolicyError(completion.finishReason)) return { ...base, content: '', failure: 'refused' };
  if (completion.finishReason === 'length') return { ...base, failure: 'truncated' };
  if (!completion.content) return { ...base, failure: 'empty' };
  return base;
}

function canUseFallback(route: LlmRoute, current: LlmModelAlias): route is LlmRoute & { fallback: LlmModelAlias } {
  return env.LLM_AUTO_FAILOVER_ENABLED && route.fallback !== null
    && route.fallback !== current
    && isLlmModelConfigured(route.fallback)
    && isLlmModelAvailable(route.fallback);
}

export async function runRoutedCompletion(input: RunRoutedCompletionInput): Promise<RoutedAttempt | null> {
  const { route, request } = input;
  const promptFingerprint = promptFingerprintOf(request);
  const logBase = {
    turnId: input.logContext?.turnId ?? null,
    customerRef: input.logContext?.customerRef ?? null,
    purpose: route.purpose,
    experimentId: route.experimentId,
    assignedModel: route.assignedModel,
    routeSource: route.source,
  };

  let current: LlmModelAlias = route.primary;
  let kind: LlmAttemptKind = 'primary';
  let fallbackReason: string | null = null;
  let attemptNumber = 0;
  while (attemptNumber < 2) {
    if (input.canAttempt && !input.canAttempt()) {
      logger.warn({ ...logBase, model: current }, '[LLM_BUDGET] attempt skipped: budget guard');
      return null;
    }
    const allowed = (alias: LlmModelAlias): boolean => route.withinBudget?.(getLlmModelSpec(alias).provider) ?? true;
    if (!isLlmModelAvailable(current) || !allowed(current)) {
      if (!canUseFallback(route, current) || !allowed(route.fallback)) return null;
      fallbackReason = isLlmModelAvailable(current) ? 'budget' : 'circuit_open';
      logger.warn({ ...logBase, from: current, to: route.fallback, reason: fallbackReason }, '[LLM_FAILOVER]');
      current = route.fallback;
      kind = 'fallback';
    }
    const spec = getLlmModelSpec(current);
    const modelRequest = requestForModel(spec, input);
    if (!modelRequest) {
      logger.warn({ ...logBase, model: current, reason: 'context_overflow' }, '[LLM_REQUEST] skipped');
      if (!canUseFallback(route, current)) return null;
      current = route.fallback;
      kind = 'fallback';
      fallbackReason = 'context_overflow';
      continue;
    }
    const finish = claimLlmAttempt(current);
    if (!finish) return null;
    attemptNumber++;
    logger.debug({ ...logBase, provider: spec.provider, requestedModel: spec.model, attemptNumber, attemptKind: kind }, '[LLM_REQUEST]');
    let result: LlmProviderResult | undefined;
    try {
      result = await callProvider(spec, modelRequest);
    } finally {
      finish(result ? result.failure : 'network');
    }
    // Some servers report only one counter. Reserve the output limit when generated
    // tokens are unknown (reasoning tokens need not appear in the visible reply).
    if (result.httpStatus === 200 && !['invalid_response', 'network'].includes(result.failure ?? '')) {
      if (result.promptTokens <= 0) {
        result.promptTokens = estimateRequestTokens(modelRequest);
        result.cachedPromptTokens = 0;
      }
      if (result.completionTokens <= 0 && (result.content || result.reasoningTokens || result.failure === 'truncated')) {
        result.completionTokens = modelRequest.maxTokens;
      }
    }

    const usable = result.failure === null && (input.isUsable ? input.isUsable(result) : true);
    const failure: LlmAttemptMeta['failure'] = result.failure ?? (usable ? null : 'unusable_content');
    const meta: LlmAttemptMeta = {
      alias: current,
      provider: spec.provider,
      requestedModel: spec.model,
      servedModel: result.servedModel,
      attemptNumber,
      attemptKind: kind,
      fallbackReason,
      latencyMs: result.latencyMs,
      httpStatus: result.httpStatus,
      requestId: result.requestId,
      failure,
      finishReason: result.finishReason,
      reasoningTokens: result.reasoningTokens,
      pricingVersion: spec.pricingVersion,
      promptFingerprint,
      route,
    };
    const attempt: RoutedAttempt = { result, meta, usable };
    input.onAttempt?.(attempt);

    const logFields = {
      ...logBase,
      provider: spec.provider,
      requestedModel: spec.model,
      servedModel: result.servedModel,
      attemptNumber,
      attemptKind: kind,
      fallbackReason,
      latencyMs: result.latencyMs,
      httpStatus: result.httpStatus,
      promptTokens: result.promptTokens,
      cachedTokens: result.cachedPromptTokens,
      completionTokens: result.completionTokens,
      reasoningTokens: result.reasoningTokens,
      finishReason: result.finishReason,
      failure,
    };
    if (usable) {
      logger.info(logFields, '[LLM_RESPONSE]');
      return attempt;
    }
    logger.warn(logFields, '[LLM_RESPONSE] attempt failed');
    if (attemptNumber === 2 || failure === 'refused') break;

    if (canUseFallback(route, current)) {
      logger.warn({ ...logBase, from: current, to: route.fallback, reason: failure }, '[LLM_FAILOVER]');
      current = route.fallback;
      kind = 'fallback';
      fallbackReason = failure;
    } else if (input.retrySameModel) {
      logger.warn({ ...logBase, model: current, reason: failure }, '[LLM] retry');
      kind = 'retry';
      fallbackReason = failure;
    } else {
      break;
    }
  }
  logger.error({ ...logBase, lastModel: current }, '[LLM_RESPONSE] no usable completion');
  return null;
}
