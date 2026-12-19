import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { reportLlmCircuitChange } from '../whatsapp-operational-health.js';
import { getLlmModelAliases, getLlmModelSpec, type LlmModelAlias, type LlmProvider } from './llm-models.js';
import { CONTENT_FAILURES, PROVIDER_WIDE_FAILURES, type LlmFailureKind } from './llm-provider.js';

/**
 * In-memory circuit breaker. Model faults (timeouts, 5xx, 429) open one model after
 * `LLM_FAILURE_THRESHOLD` consecutive faults; account faults (bad key, no credits)
 * open the whole provider at once with a longer cooldown, because retrying them every
 * few minutes only burns requests. After the cooldown the next request is the probe:
 * success closes the circuit, failure re-opens it. Content outcomes (empty/truncated)
 * never count — the provider answered.
 *
 * Process-local on purpose: a restart is a fresh probe, and state is cheap to rebuild.
 */

const PROVIDER_COOLDOWN_MULTIPLIER = 12;

interface CircuitState {
  consecutiveFailures: number;
  openUntil: number;
  lastFailure: LlmFailureKind | null;
}

const modelCircuits = new Map<LlmModelAlias, CircuitState>();
const providerCircuits = new Map<LlmProvider, CircuitState>();
const probes = new Set<CircuitState>();

function stateFor<K>(map: Map<K, CircuitState>, key: K): CircuitState {
  let state = map.get(key);
  if (!state) {
    state = { consecutiveFailures: 0, openUntil: 0, lastFailure: null };
    map.set(key, state);
  }
  return state;
}

export function isLlmModelAvailable(alias: LlmModelAlias, now = Date.now()): boolean {
  const provider = getLlmModelSpec(alias).provider;
  return [stateFor(modelCircuits, alias), stateFor(providerCircuits, provider)]
    .every(state => state.openUntil <= now && !probes.has(state));
}

/** Claim expired circuits synchronously. An older in-flight success cannot close a newer outage. */
export function claimLlmAttempt(alias: LlmModelAlias): ((failure: LlmFailureKind | null) => void) | null {
  if (!isLlmModelAvailable(alias)) return null;
  const model = stateFor(modelCircuits, alias);
  const account = stateFor(providerCircuits, getLlmModelSpec(alias).provider);
  const states = [model, account];
  const deadlines = states.map(state => state.openUntil);
  const claimed = states.filter(state => state.openUntil > 0);
  for (const state of claimed) probes.add(state);
  return failure => {
    for (const state of claimed) probes.delete(state);
    if (failure && !CONTENT_FAILURES.has(failure)) {
      recordLlmModelFailure(alias, failure);
      if (claimed.includes(account) && !PROVIDER_WIDE_FAILURES.has(failure)) {
        account.openUntil = Date.now() + env.LLM_RECOVERY_COOLDOWN_SECONDS * 1000;
      }
    } else if (states.every((state, index) => state.openUntil === deadlines[index])) {
      recordLlmModelSuccess(alias);
    }
  };
}

function recordLlmModelSuccess(alias: LlmModelAlias): void {
  const provider = getLlmModelSpec(alias).provider;
  const model = stateFor(modelCircuits, alias);
  const providerState = stateFor(providerCircuits, provider);
  const wasOpen = model.openUntil > 0 || providerState.openUntil > 0;
  model.consecutiveFailures = 0;
  model.openUntil = 0;
  model.lastFailure = null;
  providerState.consecutiveFailures = 0;
  providerState.openUntil = 0;
  providerState.lastFailure = null;
  if (wasOpen) {
    logger.info({ alias, provider }, '[LLM_CIRCUIT] closed after successful probe');
    void reportLlmCircuitChange(alias, false, 'La prueba de recuperacion respondio correctamente.');
  }
}

export function recordLlmModelFailure(alias: LlmModelAlias, failure: LlmFailureKind, now = Date.now()): void {
  if (CONTENT_FAILURES.has(failure)) return;
  const provider = getLlmModelSpec(alias).provider;
  const cooldownMs = env.LLM_RECOVERY_COOLDOWN_SECONDS * 1000;
  if (PROVIDER_WIDE_FAILURES.has(failure)) {
    const state = stateFor(providerCircuits, provider);
    state.consecutiveFailures += 1;
    state.lastFailure = failure;
    state.openUntil = now + cooldownMs * PROVIDER_COOLDOWN_MULTIPLIER;
    logger.error({ alias, provider, failure, reopenAt: new Date(state.openUntil).toISOString() }, '[LLM_CIRCUIT] provider opened');
    void reportLlmCircuitChange(provider, true, failure === 'auth' ? 'clave rechazada' : 'creditos agotados');
    return;
  }
  const state = stateFor(modelCircuits, alias);
  state.consecutiveFailures += 1;
  state.lastFailure = failure;
  if (state.consecutiveFailures < env.LLM_FAILURE_THRESHOLD) return;
  state.openUntil = now + cooldownMs;
  logger.warn({ alias, provider, failure, consecutiveFailures: state.consecutiveFailures, reopenAt: new Date(state.openUntil).toISOString() }, '[LLM_CIRCUIT] model opened');
  void reportLlmCircuitChange(alias, true, `${state.consecutiveFailures} fallos seguidos (${failure})`);
}

export interface LlmCircuitSnapshot {
  alias: LlmModelAlias;
  available: boolean;
  consecutiveFailures: number;
  lastFailure: LlmFailureKind | null;
  openUntil: string | null;
}

export function getLlmCircuitSnapshot(now = Date.now()): LlmCircuitSnapshot[] {
  return getLlmModelAliases().map(alias => {
    const model = stateFor(modelCircuits, alias);
    const providerState = stateFor(providerCircuits, getLlmModelSpec(alias).provider);
    const openUntil = Math.max(model.openUntil, providerState.openUntil);
    return {
      alias,
      available: isLlmModelAvailable(alias, now),
      consecutiveFailures: Math.max(model.consecutiveFailures, providerState.consecutiveFailures),
      lastFailure: model.lastFailure ?? providerState.lastFailure,
      openUntil: openUntil > now ? new Date(openUntil).toISOString() : null,
    };
  });
}

/** Test seam: forget all circuit state. */
export function resetLlmCircuits(): void {
  probes.clear();
  modelCircuits.clear();
  providerCircuits.clear();
}
