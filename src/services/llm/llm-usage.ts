import type { AiUsagePurpose, Repositories } from '../../db/repositories/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import type { LlmAttempt } from './llm-client.js';
import { estimateLlmCost } from './llm-cost.js';
import { customerRefFor } from './llm-router.js';

export interface RecordLlmAttemptInput {
  phone: string;
  purpose: AiUsagePurpose;
  attempt: LlmAttempt;
  turnId?: string | null;
  /** Error label for a failed attempt; defaults to the provider failure kind. */
  errorType?: string;
}

/**
 * One `ai_usage` row per provider attempt, priced with the model that actually ran.
 * Returns the row id so the delivered reply can reference its generation. Never
 * throws: an accounting failure must not cost the customer their reply.
 */
export function recordLlmAttempt(repos: Repositories, input: RecordLlmAttemptInput): number | null {
  const meta = input.attempt.llm;
  const alias = meta?.alias ?? 'deepseek';
  const tokens = input.attempt.tokens;
  const estimatedCost = estimateLlmCost(tokens, alias);
  try {
    const id = repos.aiUsage.recordUsage({
      phone: input.phone,
      model: meta?.requestedModel ?? env.DEEPSEEK_MODEL,
      promptTokens: tokens.prompt,
      completionTokens: tokens.completion,
      cachedTokens: tokens.cached ?? 0,
      estimatedCost,
      purpose: input.purpose,
      success: input.attempt.success,
      errorType: input.attempt.success ? null : (input.errorType ?? meta?.failure ?? 'completion_failed'),
      provider: meta?.provider ?? 'deepseek',
      modelAlias: alias,
      servedModel: meta?.servedModel ?? null,
      turnId: input.turnId ?? null,
      experimentId: meta?.route.experimentId ?? null,
      assignedModel: meta?.route.assignedModel ?? null,
      routeSource: meta?.route.source ?? null,
      attemptNumber: meta?.attemptNumber ?? null,
      attemptKind: meta?.attemptKind ?? null,
      fallbackReason: meta?.fallbackReason ?? null,
      latencyMs: meta?.latencyMs ?? null,
      httpStatus: meta?.httpStatus ?? null,
      reasoningTokens: meta?.reasoningTokens ?? null,
      providerRequestId: meta?.requestId ?? null,
      pricingVersion: meta?.pricingVersion ?? null,
      promptFingerprint: meta?.promptFingerprint ?? null,
    });
    logger.info({
      turnId: input.turnId ?? null,
      customerRef: customerRefFor(input.phone),
      purpose: input.purpose,
      provider: meta?.provider ?? 'deepseek',
      model: alias,
      attemptNumber: meta?.attemptNumber ?? null,
      success: input.attempt.success,
      promptTokens: tokens.prompt,
      cachedTokens: tokens.cached ?? 0,
      completionTokens: tokens.completion,
      estimatedCostUsd: Number(estimatedCost.toFixed(6)),
      usageId: id,
    }, '[LLM_USAGE]');
    return id;
  } catch (err) {
    logger.error({ err, customerRef: customerRefFor(input.phone), purpose: input.purpose }, '[LLM_USAGE] record failed');
    return null;
  }
}
