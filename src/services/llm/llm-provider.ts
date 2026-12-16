import type { LlmProvider } from './llm-models.js';

export type LlmMessageRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
}

/**
 * Why a provider attempt produced no usable text. `empty`, `refused` and `truncated` are
 * content outcomes (the provider is healthy); everything else is a provider fault
 * and counts toward the circuit breaker.
 */
export type LlmFailureKind =
  | 'timeout'
  | 'network'
  | 'auth'
  | 'credits'
  | 'rate_limit'
  | 'model_unavailable'
  | 'bad_request'
  | 'server'
  | 'invalid_response'
  | 'empty'
  | 'refused'
  | 'truncated';

export const CONTENT_FAILURES: ReadonlySet<LlmFailureKind> = new Set(['empty', 'truncated', 'refused']);

export function isPolicyError(code: string | null | undefined): boolean {
  return code === 'content_filter' || code === 'content_policy_violation' || code === 'safety_violation'
    || code === 'invalid_prompt' || code === 'refusal';
}

export function providerErrorCode(error?: { code?: string | null; type?: string | null } | null): string | null {
  return isPolicyError(error?.type) ? 'refusal' : error?.code ?? error?.type ?? null;
}

/** Failures that will not heal by retrying in a few minutes (bad key, no credits). */
export const PROVIDER_WIDE_FAILURES: ReadonlySet<LlmFailureKind> = new Set(['auth', 'credits']);

export interface LlmCompletionRequest {
  messages: LlmMessage[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  logTag: string;
  /** Stable key so the provider routes requests sharing a prompt prefix to the same cache. */
  cacheKey?: string;
}

/** One provider attempt, normalized across providers. Never carries prompt text or secrets. */
export interface LlmProviderResult {
  provider: LlmProvider;
  requestedModel: string;
  servedModel: string | null;
  content: string;
  finishReason: string | null;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  latencyMs: number;
  httpStatus: number | null;
  requestId: string | null;
  failure: LlmFailureKind | null;
}

export function classifyHttpFailure(status: number, errorCode: string | null): LlmFailureKind {
  if (isPolicyError(errorCode)) return 'refused';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'credits';
  if (status === 429) {
    return errorCode === 'credit_balance_exhausted' || errorCode === 'insufficient_quota' ? 'credits' : 'rate_limit';
  }
  if (status === 404) return 'model_unavailable';
  if (status >= 500) return 'server';
  return 'bad_request';
}

export function classifyThrownFailure(error: unknown): LlmFailureKind {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  return 'network';
}
