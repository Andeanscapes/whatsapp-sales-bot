import type { Repositories } from '../db/repositories/index.js';
import { logger } from '../config/logger.js';
import { analyzeLead, type LeadAnalysis } from './lead-analyzer.js';
import { checkBudget } from './budget-guard.js';
import { customerRefFor } from './llm/llm-router.js';
import { resolveLlmRoute } from './llm/llm-routing.js';
import { recordLlmAttempt } from './llm/llm-usage.js';

export interface RunLeadAnalysisInput {
  customerPhone: string;
  latestMessage: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  currentScore: number;
  salesPhase: string | null;
  collectedFields: Record<string, unknown>;
  priceGiven: boolean;
  isFollowUpReply: boolean;
  isPainQuestionReply: boolean;
  lastAssistantQuestion: string | null;
  lang: 'es' | 'en';
  /** Inbound WhatsApp id of the turn, shared with the reply attempts. */
  turnId?: string | null;
}

/**
 * Budget-gated lead analysis call, shared by the reply flow (`response-engine.ts`)
 * and the silent bridge scoring path (`bridge-lead-scoring.ts`). Always records an
 * `ai_usage` row per provider attempt (success or failure) so both call sites stay
 * accountable against the same budget guard.
 */
export async function runLeadAnalysis(repos: Repositories, input: RunLeadAnalysisInput): Promise<LeadAnalysis | null> {
  const budget = checkBudget(repos, input.customerPhone);
  if (!budget.aiAllowed) {
    logger.warn({ phone: input.customerPhone, reason: budget.reason }, '[LEAD_ANALYZER] skipped — budget guard');
    return null;
  }

  let usageRecorded = false;
  const analysis = await analyzeLead({
    latestMessage: input.latestMessage,
    history: input.history,
    currentScore: input.currentScore,
    salesPhase: input.salesPhase,
    collectedFields: input.collectedFields,
    priceGiven: input.priceGiven,
    isFollowUpReply: input.isFollowUpReply,
    isPainQuestionReply: input.isPainQuestionReply,
    lastAssistantQuestion: input.lastAssistantQuestion,
    lang: input.lang,
    route: resolveLlmRoute(repos, { customerPhone: input.customerPhone, purpose: 'lead_analysis' }),
    canAttempt: () => checkBudget(repos, input.customerPhone).aiAllowed,
    logContext: { turnId: input.turnId ?? null, customerRef: customerRefFor(input.customerPhone) },
    onAttempt: attempt => {
      usageRecorded = true;
      recordLlmAttempt(repos, {
        phone: input.customerPhone,
        purpose: 'lead_analysis',
        attempt,
        turnId: input.turnId ?? null,
        errorType: attempt.llm?.failure ?? 'analysis_failed',
      });
    },
  });

  if (analysis && !usageRecorded) {
    recordLlmAttempt(repos, {
      phone: input.customerPhone,
      purpose: 'lead_analysis',
      attempt: { tokens: { prompt: analysis.promptTokens, completion: analysis.completionTokens }, success: true },
      turnId: input.turnId ?? null,
    });
  }

  return analysis;
}
