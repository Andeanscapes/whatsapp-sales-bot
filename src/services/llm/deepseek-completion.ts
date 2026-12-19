import { env } from '../../config/env.js';
import { DEEPSEEK_DEFAULT_EXTRA_BODY } from '../../config/llm-registry.js';
import { reportDeepSeekFailure, reportDeepSeekSuccess } from '../whatsapp-operational-health.js';
import {
  requestChatCompletion,
  type ChatCompletionDiagnostics,
  type ChatCompletionInput,
  type ChatCompletionResult,
  type ChatMessage,
} from './chat-completions.js';

/**
 * DeepSeek on the generic Chat Completions transport: the pinned endpoint and key,
 * `thinking:{disabled}`, and the DeepSeek outage incident. The router calls it for
 * every `deepseek`-provider attempt. Never log the API key.
 */

export type DeepSeekMessage = ChatMessage;
export type DeepSeekDiagnostics = ChatCompletionDiagnostics;
export type DeepSeekCompletionResult = ChatCompletionResult;

export interface DeepSeekCompletionInput extends ChatCompletionInput {
  /** Defaults to DEEPSEEK_MODEL; a registry alias on the deepseek provider passes its own. */
  model?: string;
  /** Defaults to thinking disabled. */
  extraBody?: Readonly<Record<string, unknown>>;
}

export async function requestDeepSeekCompletion(input: DeepSeekCompletionInput): Promise<DeepSeekCompletionResult | null> {
  const { model, extraBody, ...request } = input;
  return requestChatCompletion({
    provider: 'deepseek',
    baseUrl: env.DEEPSEEK_BASE_URL,
    apiKey: env.DEEPSEEK_API_KEY,
    model: model ?? env.DEEPSEEK_MODEL,
    extraBody: extraBody ?? DEEPSEEK_DEFAULT_EXTRA_BODY,
    maxTokensParam: 'max_tokens',
    sendTemperature: true,
    onFailure: detail => { void reportDeepSeekFailure(detail); },
    onSuccess: () => { void reportDeepSeekSuccess(); },
  }, request);
}
