import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { type LlmClient, type LlmClientInput, type LlmTurn, type LlmResult, type LlmTokens } from './llm-client.js';
import { defaultLlmRoute, runRoutedCompletion } from './llm-router.js';
import type { LlmMessage } from './llm-provider.js';

/**
 * Plain-text conversational client. It is
 * provider-agnostic: every request goes through `runRoutedCompletion`, which picks
 * the model from the route (env default, experiment, override, budget).
 */

function parsePlainTextContent(content: string): LlmTurn | null {
  const reply = content.trim();
  if (reply.length < 2) return null;
  return {
    reply,
    sales_phase: 'discovery',
    action: 'answer',
    collected_fields: { name: null, plan: null, people: null, date: null, transport_need: null, pet: null },
    lead: { intent: 'curious', buying_signals: [], blockers: [], score_delta: 0, confidence: 0.5 },
    img: false,
  };
}

export class RoutedLlmClient implements LlmClient {
  private readonly maxTokens: number;
  private readonly temperature: number;
  private readonly retryOnFail: boolean;

  constructor(retryOnFail = false) {
    this.maxTokens = env.DEEPSEEK_MAX_OUTPUT_TOKENS;
    this.temperature = env.DEEPSEEK_TEMPERATURE;
    this.retryOnFail = retryOnFail;
  }

  async complete(input: LlmClientInput): Promise<LlmResult | null> {
    const startTime = Date.now();
    const route = input.route ?? defaultLlmRoute('reply');
    const messages: LlmMessage[] = [{ role: 'system', content: input.systemPrompt }];
    messages.push({ role: 'user', content: `<customer_message>${input.message.replace(/<\/customer_message>/gi, '')}</customer_message>` });

    const attempt = await runRoutedCompletion({
      route,
      history: input.history,
      request: {
        messages,
        maxTokens: this.maxTokens,
        temperature: this.temperature,
        timeoutMs: env.LLM_FETCH_TIMEOUT_MS,
        logTag: '[LLM]',
        cacheKey: `andean-${route.purpose}`,
      },
      retrySameModel: this.retryOnFail,
      isUsable: result => parsePlainTextContent(result.content) !== null,
      canAttempt: input.canAttempt,
      logContext: input.logContext,
      onAttempt: routed => {
        const tokens: LlmTokens = {
          prompt: routed.result.promptTokens,
          completion: routed.result.completionTokens,
          cached: routed.result.cachedPromptTokens,
        };
        input.onAttempt?.({ tokens, success: routed.usable, llm: routed.meta });
      },
    });
    if (!attempt) return null;
    const turn = parsePlainTextContent(attempt.result.content);
    if (!turn) return null;
    const tokens: LlmTokens = { prompt: attempt.result.promptTokens, completion: attempt.result.completionTokens, cached: attempt.result.cachedPromptTokens };
    logger.info({ elapsed: Date.now() - startTime, tokens, model: attempt.meta.alias }, '[LLM] response');
    return { turn, tokens, llm: attempt.meta };
  }
}

