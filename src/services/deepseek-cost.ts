import { env } from '../config/env.js';
import type { LlmTokens } from './llm/llm-client.js';

/**
 * Upper-bound cost of one DeepSeek call: cache-hit prompt tokens at the cache-hit rate,
 * the rest of the prompt at the cache-miss rate, completion at the output rate. The
 * default rates are DeepSeek's PEAK prices, so the estimate never under-counts; an
 * unknown cache count (0) prices the whole prompt as a miss.
 */
export function estimateDeepSeekCost(tokens: LlmTokens): number {
  const cached = Math.min(Math.max(tokens.cached ?? 0, 0), tokens.prompt);
  return (
    (tokens.prompt - cached) * env.DEEPSEEK_INPUT_COST_PER_MILLION_USD
    + cached * env.DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD
    + tokens.completion * env.DEEPSEEK_OUTPUT_COST_PER_MILLION_USD
  ) / 1_000_000;
}
