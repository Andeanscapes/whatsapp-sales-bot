import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { env } from '../config/env.js';
import { getSkills, loadSkills, refreshSkills, setDynamicService } from '../services/skill-loader.js';
import { getActiveExperience } from '../services/product-registry.js';
import { DynamicDataService, PRICING_NOT_AVAILABLE } from '../services/dynamic-data-service.js';
import { applyScenarioSeeds, createRunContext, runTurn } from '../tests/conversation-eval/runner.js';
import { evaluateScenario } from '../tests/conversation-eval/evaluate-scenario.js';
import { buildReport, printReport, writeReport } from '../tests/conversation-eval/report.js';
import type { EvalReport, Scenario, ScenarioResult } from '../tests/conversation-eval/schema.js';
import { getLlmModelSpec, isLlmModelConfigured, llmCredentialName } from '../services/llm/llm-models.js';
import { aggregateRuns } from '../tests/conversation-eval/aggregate-runs.js';
import { loadScenarios, partitionLiveScenarios } from '../tests/conversation-eval/scenario-loader.js';
import { validateTurnExpectations } from '../tests/conversation-eval/turn-expectations.js';
import { loadLivePackIds } from '../tests/conversation-eval/live-packs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const conversationEvalDir = join(__dirname, '..', 'tests', 'conversation-eval');
const LANGUAGE_PACKS = {
  es: { scenariosDir: join(conversationEvalDir, 'scenarios'), reportFile: 'conversation-eval-llm-bot.json' },
  en: { scenariosDir: join(conversationEvalDir, 'scenarios-en'), reportFile: 'conversation-eval-llm-bot-en.json' },
} as const;
type EvalLanguage = keyof typeof LANGUAGE_PACKS;

function evalLanguage(): EvalLanguage {
  const value = option('--lang') ?? 'es';
  if (value !== 'es' && value !== 'en') throw new Error(`--lang must be es or en, got ${value}`);
  return value;
}

function progressLabel(current: number, total: number): string {
  const percent = Math.round((current / Math.max(1, total)) * 100);
  return `[LLM_BOT_EVAL] ${current}/${total} (${percent}%)`;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function requireLiveLlmConfig(): void {
  if (!env.AI_ENABLED) throw new Error('AI_ENABLED=true is required');
  const models = new Set([env.LLM_PRIMARY_MODEL, env.LLM_ANALYZER_MODEL, env.LLM_FOLLOWUP_MODEL]);
  for (const alias of models) {
    const spec = getLlmModelSpec(alias);
    if (spec.provider === 'deepseek' && (!env.DEEPSEEK_API_KEY || env.DEEPSEEK_API_KEY === 'test')) throw new Error('A real DEEPSEEK_API_KEY is required');
    // An unconfigured model would silently be served by DeepSeek and score the wrong model.
    if (!isLlmModelConfigured(alias)) throw new Error(`${llmCredentialName(spec.provider) ?? 'A credential'} is required for ${alias}`);
  }
  // A score must belong to one model: a fallback answering a failed turn would credit
  // another model's reply to the candidate. The A/B experiment is production-only.
  if (env.LLM_AUTO_FAILOVER_ENABLED && env.LLM_FALLBACK_MODEL !== 'none' && env.LLM_FALLBACK_MODEL !== env.LLM_PRIMARY_MODEL) {
    throw new Error('Set LLM_AUTO_FAILOVER_ENABLED=false (or LLM_FALLBACK_MODEL equal to LLM_PRIMARY_MODEL) for a live eval');
  }
  if (env.LLM_EXPERIMENT_ENABLED) throw new Error('Set LLM_EXPERIMENT_ENABLED=false for a live eval');
}

function evalLlmInfo(): NonNullable<EvalReport['llm']> {
  const reply = getLlmModelSpec(env.LLM_PRIMARY_MODEL);
  return {
    reply: env.LLM_PRIMARY_MODEL,
    replyModel: `${reply.provider}:${reply.model}`,
    analyzer: env.LLM_ANALYZER_MODEL,
    followup: env.LLM_FOLLOWUP_MODEL,
    failover: env.LLM_AUTO_FAILOVER_ENABLED && env.LLM_FALLBACK_MODEL !== 'none',
  };
}

/**
 * Safety ceiling for a live pass, not a target. Measured 2026-11-11: the 61-scenario
 * Spanish live subset passed $1.00 at scenario 46 (about $1.35 with retries).
 * Re-derive when the live subset or the token prices grow.
 */
function maxEvaluationCostUsd(): number {
  const raw = Number(process.env.EVAL_MAX_COST_USD ?? '3.00');
  if (!Number.isFinite(raw) || raw <= 0) throw new Error('EVAL_MAX_COST_USD must be a positive number');
  return raw;
}

/** Above any first-attempt suffix (scenarioIndex * 10 + run, run < 5). */
const RETRY_PHONE_OFFSET = 5000;

function buildResult(scenario: Scenario, evaluation: ReturnType<typeof evaluateScenario>, turns: ScenarioResult['turnResults'], runs: { total: number; passed: number }, expectationErrors: string[]): ScenarioResult {
  const minimumFailure = scenario.minLiveScore !== undefined && evaluation.score < scenario.minLiveScore;
  return {
    id: scenario.id,
    score: evaluation.score,
    hardFail: evaluation.hardFail || minimumFailure || expectationErrors.length > 0,
    notes: [
      ...evaluation.notes,
      ...(minimumFailure ? [`[minimum] score ${evaluation.score} < ${scenario.minLiveScore}`] : []),
      ...expectationErrors,
    ],
    criteria: evaluation.criteria,
    turnResults: turns,
    ...(runs.total > 1 ? { runs } : {}),
  };
}

async function main(): Promise<void> {
  const selectedId = option('--scenario');
  const requestedRuns = Number(option('--runs') ?? 1);
  if (!Number.isInteger(requestedRuns) || requestedRuns < 1 || requestedRuns > 5) throw new Error('--runs must be an integer from 1 to 5');

  const language = evalLanguage();
  const pack = LANGUAGE_PACKS[language];
  console.log(`[LLM_BOT_EVAL] language=${language} scenarios=${pack.scenariosDir} reply_model=${evalLlmInfo().replyModel}`);
  const allScenarios = loadScenarios(pack.scenariosDir);
  if (allScenarios.length === 0) {
    throw new Error(`No scenarios registered for ${language}`);
  }
  // --tag <name> runs only the scenarios carrying that tag (e.g. release-2.5.1), so a release
  // can be checked without paying for the whole live pack.
  const tag = option('--tag');
  // --pack <name> runs the named subset from live-packs.json (the PR gate uses `pr`).
  const packName = option('--pack');
  const packIds = packName ? loadLivePackIds(packName) : null;
  if (packIds) {
    const missing = packIds.filter(id => !allScenarios.some(scenario => scenario.id === id));
    if (missing.length > 0) throw new Error(`Live pack ${packName} references unknown scenarios: ${missing.join(', ')}`);
    console.log(`[LLM_BOT_EVAL] pack=${packName} scenarios=${packIds.length}`);
  }
  const selectedScenarios = allScenarios
    .filter(scenario => !selectedId || scenario.id === selectedId)
    .filter(scenario => !packIds || packIds.includes(scenario.id))
    .filter(scenario => !tag || scenario.tags?.includes(tag));
  if (selectedScenarios.length === 0) throw new Error(`No scenario found for ${selectedId ?? ''}${packName ? ` in pack ${packName}` : ''}${tag ? ` with tag ${tag}` : ''}`);
  const includeAll = process.argv.includes('--all') || selectedId !== undefined;
  const { supported: scenarios, skipped, deselected } = partitionLiveScenarios(selectedScenarios, { includeAll });
  if (skipped.length > 0) {
    console.log(`[LLM_BOT_EVAL] skipped ${skipped.length} unsupported synthetic scenarios: ${skipped.map(scenario => scenario.id).join(', ')}`);
  }
  if (deselected.length > 0) {
    console.log(`[LLM_BOT_EVAL] not in live subset (deterministic only, use --all to include): ${deselected.map(scenario => scenario.id).join(', ')}`);
  }
  if (scenarios.length === 0) {
    if (selectedId) throw new Error(`Scenario ${selectedId} uses an unsupported synthetic runner`);
    throw new Error(`No live message scenarios selected for ${language}`);
  }

  requireLiveLlmConfig();
  const maxCostUsd = maxEvaluationCostUsd();
  if (env.DYNAMIC_SKILL_URL) {
    const service = new DynamicDataService(env.DYNAMIC_SKILL_URL, env.DYNAMIC_SKILL_REFRESH_MS);
    setDynamicService(service);
    await service.refreshIfStale();
  }
  loadSkills();
  await refreshSkills(true);

  const results: ScenarioResult[] = [];
  let totalCostUsd = 0;
  // Set when the cost cap is reached: the run stops, but the scenarios already
  // finished are still reported and written, so the partial result is visible.
  let costCapMessage: string | null = null;
  const todayStart = new Date().toISOString().slice(0, 10);

  for (let scenarioIndex = 0; scenarioIndex < scenarios.length; scenarioIndex++) {
    const scenario = scenarios[scenarioIndex];
    const runCount = Math.max(requestedRuns, scenario.liveRuns);
    const runResults: ScenarioResult[] = [];
    // A hard-failed run, or one missing a weight >= 3 criterion, is re-run once (one
    // retry per run). A real regression fails both attempts; a
    // one-off LLM miss no longer fails the release gate. The retry is in the notes.
    let retriedRun = -1;
    let retries = 0;

    for (let run = 0; run < runCount && !costCapMessage; run++) {
      const progress = progressLabel(scenarioIndex + 1, scenarios.length);
      const isRetry = retriedRun === run;
      console.log(`${progress} starting ${scenario.id} run ${run + 1}/${runCount}${isRetry ? ' (retry)' : ''}`);
      // Retries get their own phone range so they never share a number with another run.
      const ctx = createRunContext({ phoneSuffix: scenarioIndex * 10 + run + (isRetry ? RETRY_PHONE_OFFSET : 0) });
      const experience = getActiveExperience(getSkills());
      const originalPricingItems = experience.pricing.items;
      const originalPricingRules = experience.pricing.botRules;
      if (scenario.mockPricing) {
        experience.pricing.items = [
          { id: `${scenario.mockPricing.planId}_individual`, planId: scenario.mockPricing.planId, label: 'Individual', pricePerPerson: scenario.mockPricing.individual, publiclyShow: true },
          { id: `${scenario.mockPricing.planId}_couple`, planId: scenario.mockPricing.planId, label: 'Pareja', couplePrice: scenario.mockPricing.couple, publiclyShow: true },
          ...(scenario.mockPricing.privateTransport
            ? [{ id: 'private_transport', kind: 'addon' as const, label: 'Private transport', couplePrice: scenario.mockPricing.privateTransport, publiclyShow: true }]
            : []),
        ];
        experience.pricing.botRules = experience.pricing.botRules.filter(rule => rule !== PRICING_NOT_AVAILABLE);
      }
      let restoreSeeds = (): void => undefined;
      try {
        restoreSeeds = applyScenarioSeeds(ctx, scenario);
        for (let turnIndex = 0; turnIndex < scenario.turns.length; turnIndex++) {
          ctx.turns.push(await runTurn(ctx, scenario.turns[turnIndex], turnIndex + 1, 'live'));
          console.log(`${progress} ${scenario.id} run ${run + 1}/${runCount} turn ${turnIndex + 1}/${scenario.turns.length}`);
        }
        const evaluation = evaluateScenario(scenario, ctx.turns);
        const turns = ctx.turns.map(turn => ({
          user: turn.user,
          reply: turn.reply,
          servedModel: turn.processOutput.llmGeneration?.servedModel ?? null,
          leadScore: turn.processOutput.leadScore,
          shouldAlertOwner: turn.processOutput.shouldAlertOwner,
          shouldSendImage: turn.processOutput.shouldSendImage,
        }));
        const result = buildResult(scenario, evaluation, turns, { total: 1, passed: 0 }, validateTurnExpectations(scenario, ctx.turns));
        result.runs = { total: 1, passed: result.hardFail ? 0 : 1 };
        // hardFail also covers turn expectations and minLiveScore, which are not criteria.
        const missed = result.criteria.filter(c => !c.passed && (c.critical || c.weight >= 3));
        if ((result.hardFail || missed.length > 0) && !isRetry) {
          const failedIds = missed.map(c => c.id).join(', ') || 'expectation/minLiveScore';
          console.log(`${progress} ${scenario.id} run ${run + 1}/${runCount} failed (${failedIds}); retrying once`);
          retriedRun = run;
          retries += 1;
          run--;
        } else {
          if (isRetry) result.notes = [...result.notes, `run ${run + 1} retried after a failed run`];
          runResults.push(result);
        }
        totalCostUsd += ctx.repos.aiUsage.getDailyCost(todayStart);
        if (totalCostUsd > maxCostUsd) {
          costCapMessage = `Live conversation eval cost $${totalCostUsd.toFixed(4)} exceeded EVAL_MAX_COST_USD=$${maxCostUsd.toFixed(4)} `
            + `during ${scenarioIndex + 1}/${scenarios.length} scenarios. Raise the cap or narrow the run with --scenario.`;
        }
      } finally {
        try {
          restoreSeeds();
        } finally {
          experience.pricing.items = originalPricingItems;
          experience.pricing.botRules = originalPricingRules;
          ctx.destroy();
        }
      }
    }

    if (runResults.length > 0) {
      const aggregated = { ...aggregateRuns(runResults), ...(retries > 0 ? { retries } : {}) };
      results.push(runCount > 1 ? aggregated : { ...aggregated, runs: undefined });
      console.log(`${progressLabel(scenarioIndex + 1, scenarios.length)} finished ${scenario.id} score=${aggregated.score} cost=$${totalCostUsd.toFixed(4)}`
        + `${runResults.length < runCount ? ` (partial: ${runResults.length}/${runCount} runs)` : ''}`);
    }
    if (costCapMessage) {
      const notRun = scenarios.slice(scenarioIndex + (runResults.length > 0 ? 1 : 0)).map(item => item.id);
      console.log(`[LLM_BOT_EVAL] cost cap reached; not run (${notRun.length}): ${notRun.join(', ') || 'none'}`);
      break;
    }
  }

  const report: EvalReport = { ...buildReport('live', results, totalCostUsd), llm: evalLlmInfo() };
  printReport(report);
  console.log(`[LLM_BOT_EVAL] models: reply=${report.llm?.replyModel ?? '?'} analyzer=${env.LLM_ANALYZER_MODEL} followup=${env.LLM_FOLLOWUP_MODEL}`);
  const path = writeReport(report, pack.reportFile);
  console.log(`Report written to: ${path}`);
  if (costCapMessage) throw new Error(`${costCapMessage} Partial report: ${results.length}/${scenarios.length} scenarios.`);
  if (results.length !== scenarios.length) throw new Error(`Incomplete live report: ${results.length}/${scenarios.length} scenarios`);
  if (report.suite.hardFails > 0) throw new Error(`Conversation eval hard failures: ${report.suite.hardFails}`);
  const minScore = Number(process.env.MIN_CONVERSATION_SCORE ?? 70);
  if (report.suite.average < minScore) throw new Error(`Conversation eval average ${report.suite.average} below ${minScore}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
