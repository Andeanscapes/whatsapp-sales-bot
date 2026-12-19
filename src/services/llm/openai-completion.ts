import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { reportOpenAiFailure, reportOpenAiSuccess } from '../whatsapp-operational-health.js';
import {
  classifyHttpFailure,
  classifyThrownFailure,
  isPolicyError,
  providerErrorCode,
  type LlmCompletionRequest,
  type LlmProviderResult,
} from './llm-provider.js';

/**
 * OpenAI Responses API transport (`POST /v1/responses`). Native fetch, no SDK.
 * `store: false` keeps customer conversations out of OpenAI's stored responses.
 * Never log the API key, the prompt or the response text.
 */

const outputContentSchema = z.object({
  type: z.string().catch(''),
  text: z.string().optional().catch(undefined),
});

const outputItemSchema = z.object({
  type: z.string().catch(''),
  content: z.array(outputContentSchema).optional().catch(undefined),
});

const openAiResponseSchema = z.object({
  error: z.object({ code: z.string().nullish().catch(undefined), type: z.string().nullish() }).nullish(),
  model: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  incomplete_details: z.object({ reason: z.string().optional().catch(undefined) }).nullable().optional().catch(undefined),
  output: z.array(outputItemSchema).catch([]),
  usage: z.object({
    input_tokens: z.number().int().optional().catch(undefined),
    input_tokens_details: z.object({ cached_tokens: z.number().int().optional().catch(undefined) }).optional().catch(undefined),
    output_tokens: z.number().int().optional().catch(undefined),
    output_tokens_details: z.object({ reasoning_tokens: z.number().int().optional().catch(undefined) }).optional().catch(undefined),
  }).optional().catch(undefined),
});

const openAiErrorSchema = z.object({
  error: z.object({ code: z.string().nullish().catch(undefined), type: z.string().nullish() }).optional(),
});

let lastServedModel: string | undefined;
function logServedModelChange(requested: string, served: string | undefined): void {
  if (!served || served === lastServedModel) return;
  lastServedModel = served;
  logger.info({ provider: 'openai', requested, served }, '[LLM_RESPONSE] model served');
}

async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const parsed = openAiErrorSchema.safeParse(await response.json());
    return parsed.success ? providerErrorCode(parsed.data.error) : null;
  } catch {
    return null;
  }
}

function extractText(output: z.infer<typeof outputItemSchema>[]): string {
  return output
    .filter(item => item.type === 'message')
    .flatMap(item => item.content ?? [])
    .filter(part => part.type === 'output_text' && typeof part.text === 'string')
    .map(part => part.text ?? '')
    .join('')
    .trim();
}

export async function requestOpenAiCompletion(model: string, request: LlmCompletionRequest): Promise<LlmProviderResult> {
  const startedAt = Date.now();
  const base: LlmProviderResult = {
    provider: 'openai',
    requestedModel: model,
    servedModel: null,
    content: '',
    finishReason: null,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    latencyMs: 0,
    httpStatus: null,
    requestId: null,
    failure: null,
  };
  // Sampling temperature is only accepted without reasoning on current OpenAI models.
  const reasoningOff = env.OPENAI_REASONING_EFFORT === 'none';
  try {
    const response = await fetch(`${env.OPENAI_BASE_URL}/responses`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(request.timeoutMs),
      headers: {
        'Authorization': `Bearer ${env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: request.messages.map(message => ({ role: message.role, content: message.content })),
        max_output_tokens: request.maxTokens,
        reasoning: { effort: env.OPENAI_REASONING_EFFORT },
        ...(reasoningOff ? { temperature: request.temperature } : {}),
        store: false,
        ...(request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
      }),
    });
    const httpStatus = response.status;
    const requestId = response.headers.get('x-request-id');
    if (!response.ok) {
      const errorCode = await readErrorCode(response);
      const failure = classifyHttpFailure(httpStatus, errorCode);
      logger.warn({ provider: 'openai', model, status: httpStatus, failure, requestId }, `${request.logTag} http error`);
      if (failure !== 'refused') void reportOpenAiFailure(`HTTP ${httpStatus}`);
      return { ...base, latencyMs: Date.now() - startedAt, httpStatus, requestId, failure };
    }

    const parsed = openAiResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      logger.warn({ provider: 'openai', model, requestId }, `${request.logTag} invalid api response`);
      void reportOpenAiFailure('respuesta invalida');
      return { ...base, latencyMs: Date.now() - startedAt, httpStatus, requestId, failure: 'invalid_response' };
    }

    const data = parsed.data;
    logServedModelChange(model, data.model);
    const refused = isPolicyError(data.incomplete_details?.reason) || isPolicyError(providerErrorCode(data.error))
      || data.output.some(item => item.type === 'refusal' || item.content?.some(part => part.type === 'refusal'));
    const truncated = data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens';
    const content = !refused && data.status === 'completed' && !data.error ? extractText(data.output) : '';
    const failure = refused ? 'refused' : truncated ? 'truncated'
      : data.status !== 'completed' || data.error ? 'invalid_response' : content ? null : 'empty';
    if (failure === 'invalid_response') void reportOpenAiFailure('respuesta incompleta');
    else void reportOpenAiSuccess();
    return {
      ...base,
      servedModel: data.model ?? null,
      content,
      finishReason: truncated ? 'length' : (data.status ?? null),
      promptTokens: data.usage?.input_tokens ?? 0,
      cachedPromptTokens: data.usage?.input_tokens_details?.cached_tokens ?? 0,
      completionTokens: data.usage?.output_tokens ?? 0,
      reasoningTokens: data.usage?.output_tokens_details?.reasoning_tokens ?? 0,
      latencyMs: Date.now() - startedAt,
      httpStatus,
      requestId,
      failure,
    };
  } catch (error) {
    const failure = classifyThrownFailure(error);
    logger.warn({ provider: 'openai', model, failure }, `${request.logTag} request failed`);
    void reportOpenAiFailure(failure);
    return { ...base, latencyMs: Date.now() - startedAt, failure };
  }
}
