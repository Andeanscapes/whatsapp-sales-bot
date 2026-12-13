import { describe, expect, it } from 'vitest';
import { env } from '../config/env.js';
import { estimateDeepSeekCost } from '../services/deepseek-cost.js';

describe('estimateDeepSeekCost', () => {
  it('prices a prompt with no cache data entirely at the cache-miss rate', () => {
    expect(estimateDeepSeekCost({ prompt: 1_000_000, completion: 1_000_000 })).toBeCloseTo(
      env.DEEPSEEK_INPUT_COST_PER_MILLION_USD + env.DEEPSEEK_OUTPUT_COST_PER_MILLION_USD,
    );
  });

  it('prices cache hits at the cache-hit rate and the rest as misses', () => {
    expect(estimateDeepSeekCost({ prompt: 1_000_000, completion: 0, cached: 750_000 })).toBeCloseTo(
      (250_000 * env.DEEPSEEK_INPUT_COST_PER_MILLION_USD + 750_000 * env.DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD) / 1_000_000,
    );
  });

  it('never treats more tokens as cached than were sent', () => {
    expect(estimateDeepSeekCost({ prompt: 100, completion: 0, cached: 500 }))
      .toBeCloseTo(100 * env.DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD / 1_000_000);
  });

  it('prices a cache hit below a cache miss', () => {
    expect(env.DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD).toBeLessThan(env.DEEPSEEK_INPUT_COST_PER_MILLION_USD);
  });
});
