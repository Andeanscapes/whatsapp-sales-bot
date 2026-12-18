import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { classifyHttpFailure, classifyThrownFailure, isPolicyError, providerErrorCode, type LlmFailureKind } from './llm-provider.js';
import type { LlmMaxTokensParam } from '../../config/llm-registry.js';

/**
 * OpenAI-compatible `POST {baseUrl}/chat/completions` transport. DeepSeek, Qwen, Kimi,
 * GLM, MiniMax, OpenRouter and local servers (Ollama, LM Studio, vLLM) all go through
 * here, so auth, timeout, redirects and envelope validation live in one audited place.
 * Never log the API key, the prompt or the response text.
 */

const errorEnvelope = z.object({ error: z.object({
  code: z.string().nullish().catch(undefined),
  type: z.string().nullish().catch(undefined),
}) });
const tokenCount = z.number().int().nonnegative().nullish().catch(undefined);
const chatCompletionResponseSchema = z.object({
  model: z.string().optional().catch(undefined),
  choices: z.array(z.object({
    finish_reason: z.string().nullish().catch(undefined),
    message: z.object({
      content: z.string().nullish().catch(undefined),
      refusal: z.string().nullish(),
      reasoning_content: z.string().nullish().catch(undefined),
    }).catch(() => ({ content: '' })),
  })).min(1),
  usage: z.object({
    prompt_tokens: tokenCount,
    // Cache hits: DeepSeek, the OpenAI-compatible standard, and Moonshot-style top level.
    prompt_cache_hit_tokens: z.number().int().optional().catch(undefined),
    prompt_tokens_details: z.object({
      cached_tokens: z.number().int().nullish().catch(undefined),
    }).nullish().catch(undefined),
    cached_tokens: z.number().int().nullish().catch(undefined),
    completion_tokens: tokenCount,
    completion_tokens_details: z.object({
      reasoning_tokens: z.number().int().nullish().catch(undefined),
    }).nullish().catch(undefined),
  }).nullish(),
});

export type ChatMessage = { role: string; content: string };

/** Filled in by the transport so the router can log and account a failed attempt. */
export interface ChatCompletionDiagnostics {
  httpStatus?: number;
  failure?: LlmFailureKind;
  requestId?: string;
}

export interface ChatCompletionEndpoint {
  provider: string;
  baseUrl: string;
  /** Empty = no Authorization header (local server). */
  apiKey: string;
  model: string;
  extraBody: Readonly<Record<string, unknown>>;
  maxTokensParam: LlmMaxTokensParam;
  sendTemperature: boolean;
  onFailure?: (detail: string) => void;
  onSuccess?: () => void;
}

export interface ChatCompletionInput {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  logTag: string;
  diagnostics?: ChatCompletionDiagnostics;
}

export interface ChatCompletionResult {
  content: string;
  finishReason: string | undefined;
  promptTokens: number;
  completionTokens: number;
  // Provider prompt-cache hits; priced at the cache-hit rate by `estimateLlmCost`.
  cachedPromptTokens?: number;
  reasoningTokens?: number;
  servedModel?: string;
}

// A floating model name can change weights with no API change (2026-10-17). Log the
// served version once per change and provider so an eval drift is traceable.
const lastServedModel = new Map<string, string>();
function logServedModelChange(endpoint: ChatCompletionEndpoint, served: string | undefined): void {
  if (!served || served === lastServedModel.get(endpoint.provider)) return;
  lastServedModel.set(endpoint.provider, served);
  logger.info({ provider: endpoint.provider, requested: endpoint.model, served }, '[LLM] model served');
}

/**
 * Sends a validated chat completion request. Returns null on transport, HTTP,
 * or envelope failure. Empty content is returned with its usage metadata so
 * callers can account for the billed attempt before applying their fallback.
 */
export async function requestChatCompletion(endpoint: ChatCompletionEndpoint, input: ChatCompletionInput): Promise<ChatCompletionResult | null> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
    const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(input.timeoutMs),
      // A redirect would forward the key to a host nobody configured.
      redirect: 'error',
      headers,
      body: JSON.stringify({
        model: endpoint.model,
        messages: input.messages,
        [endpoint.maxTokensParam]: input.maxTokens,
        ...(endpoint.sendTemperature ? { temperature: input.temperature } : {}),
        ...endpoint.extraBody,
      }),
    });

    if (input.diagnostics) {
      input.diagnostics.httpStatus = response.status;
      input.diagnostics.requestId = response.headers.get('x-request-id') ?? undefined;
    }
    const data: unknown = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const error = errorEnvelope.safeParse(data);
    const code = error.success ? providerErrorCode(error.data.error) : null;
    if (!response.ok || isPolicyError(code)) {
      logger.warn({ provider: endpoint.provider, status: response.status }, `${input.logTag} http error`);
      const failure = classifyHttpFailure(response.status, code);
      if (input.diagnostics) input.diagnostics.failure = failure;
      if (failure !== 'refused') endpoint.onFailure?.(`HTTP ${response.status}`);
      return null;
    }

    const parsed = chatCompletionResponseSchema.safeParse(data);
    if (!parsed.success) {
      logger.warn({ provider: endpoint.provider }, `${input.logTag} invalid api response`);
      if (input.diagnostics) input.diagnostics.failure = 'invalid_response';
      endpoint.onFailure?.('respuesta invalida');
      return null;
    }

    logServedModelChange(endpoint, parsed.data.model);
    const choice = parsed.data.choices[0];
    const content = choice?.message?.content?.trim();
    const usage = parsed.data.usage;
    const promptTokens = usage?.prompt_tokens ?? 0;
    const cachedPromptTokens = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? 0;
    const completionTokens = usage?.completion_tokens ?? 0;
    const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    const servedModel = parsed.data.model;
    const finishReason = choice?.finish_reason ?? undefined;

    // Transport OK even if content empty — do not treat as infra outage.
    endpoint.onSuccess?.();

    if (choice?.message.refusal) {
      return { content: '', finishReason: 'refusal', promptTokens, completionTokens, cachedPromptTokens, reasoningTokens, servedModel };
    }

    if (!content) {
      logger.warn({
        provider: endpoint.provider,
        finishReason,
        completionTokens,
        reasoningTokens,
        hasReasoningContent: Boolean(choice?.message?.reasoning_content),
      }, `${input.logTag} empty content`);
      return { content: '', finishReason, promptTokens, completionTokens, cachedPromptTokens, reasoningTokens, servedModel };
    }

    return { content, finishReason, promptTokens, completionTokens, cachedPromptTokens, reasoningTokens, servedModel };
  } catch (error) {
    const failure = classifyThrownFailure(error);
    logger.warn({ provider: endpoint.provider, failure }, `${input.logTag} request failed`);
    if (input.diagnostics) input.diagnostics.failure = failure;
    endpoint.onFailure?.(failure);
    return null;
  }
}
