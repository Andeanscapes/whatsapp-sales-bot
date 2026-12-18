import type { Repositories } from '../db/repositories/index.js';
import { logger } from '../config/logger.js';
import { logSystemError } from './error-logger.js';
import { reportUnansweredInbound } from './whatsapp-operational-health.js';
import { recoverUnalertedHandoffs, retryQueuedAlerts } from './alert-service.js';

/** How long an inbound may wait before it counts as unanswered. */
export const UNANSWERED_GRACE_MS = 10 * 60 * 1000;
/** Older inbound is outside Meta's 24h window: nothing can be sent anyway. */
const UNANSWERED_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const WATCHDOG_EVERY_MS = 5 * 60 * 1000;
const WATCHDOG_BATCH = 50;
/** Quarantined raw items carry PII; keep them only long enough to ship a fix. */
export const QUARANTINE_RETENTION_DAYS = 7;

const CRASH_LOOP_WINDOW_MS = 15 * 60 * 1000;
const CRASH_LOOP_BOOTS = 3;
const BOOT_HISTORY_KEEP = 10;

/** Message rows already paged. In memory: a restart may re-page once, never silence. */
const alertedRows = new Set<number>();

/**
 * Pages the owner about customers the bot left unanswered. Read-only towards
 * customers: it never sends WhatsApp, so it adds no outbound path (invariant 10).
 */
export async function runUnansweredWatchdog(repos: Repositories, now: Date = new Date()): Promise<string[]> {
  if (repos.isPaused()) return [];
  const receivedBefore = new Date(now.getTime() - UNANSWERED_GRACE_MS).toISOString();
  const notBefore = new Date(now.getTime() - UNANSWERED_LOOKBACK_MS).toISOString();
  const fresh = repos.message
    .listUnansweredInbound(receivedBefore, notBefore, WATCHDOG_BATCH)
    .filter(row => !alertedRows.has(row.messageRowId));
  if (fresh.length === 0) return [];
  for (const row of fresh) alertedRows.add(row.messageRowId);
  const keys = [...new Set(fresh.map(row => row.customerPhone))];
  logger.warn({ count: keys.length }, '[WATCHDOG] unanswered inbound detected');
  await reportUnansweredInbound(keys);
  return keys;
}

export function pruneQuarantine(repos: Repositories): void {
  try {
    const deleted = repos.webhookQuarantine.pruneOlderThan(QUARANTINE_RETENTION_DAYS);
    if (deleted > 0) logger.info({ deleted }, '[QUARANTINE] pruned old items');
  } catch (err) {
    logSystemError('webhook_quarantine', 'warning', err, { flow: 'prune' });
  }
}

export function startReliabilityMonitor(repos: Repositories): ReturnType<typeof setInterval> {
  logger.info({ everyMs: WATCHDOG_EVERY_MS }, '[WATCHDOG] unanswered-inbound monitor started');
  return setInterval(() => {
    pruneQuarantine(repos);
    // Must never reject out of the timer: an unhandled rejection exits the process.
    void runUnansweredWatchdog(repos).catch(err => {
      logSystemError('watchdog', 'warning', err);
    });
  }, WATCHDOG_EVERY_MS);
}

const ALERT_RETRY_TICK_MS = 30_000;
let alertTickRunning = false;

/**
 * One pass of the alert safety loop: queued alerts, then human_pending leads the team
 * never heard about. A tick never overlaps the previous one, and never rejects.
 */
export async function runAlertRetryTick(repos: Repositories): Promise<void> {
  if (alertTickRunning) return;
  alertTickRunning = true;
  try {
    await retryQueuedAlerts(repos);
    await recoverUnalertedHandoffs(repos);
  } catch (err) {
    logSystemError('alert_retry', 'warning', err);
  } finally {
    alertTickRunning = false;
  }
}

/** Every 30s, plus once at boot (alerts left queued by the previous process). */
export function startAlertRetryLoop(repos: Repositories): ReturnType<typeof setInterval> {
  logger.info({ everyMs: ALERT_RETRY_TICK_MS }, '[ALERT_OUTBOX] retry loop started');
  void runAlertRetryTick(repos);
  return setInterval(() => {
    void runAlertRetryTick(repos);
  }, ALERT_RETRY_TICK_MS);
}

/**
 * Restart context for the startup notice: the last critical error before this
 * boot and whether the process is restarting in a loop. Shape only, no PII.
 */
export function buildRestartNotes(repos: Repositories, bootAt: Date = new Date()): string[] {
  const notes: string[] = [];
  try {
    const bootIso = bootAt.toISOString();
    const history = repos.recordBoot(bootIso, BOOT_HISTORY_KEEP);
    const recent = history.filter(at => bootAt.getTime() - new Date(at).getTime() <= CRASH_LOOP_WINDOW_MS);
    if (recent.length >= CRASH_LOOP_BOOTS) {
      notes.push(`🔁 ${recent.length} reinicios en 15 min: posible bucle de caidas. Revisa /errors.`);
    }
    const lastCritical = repos.systemErrors.getLastCriticalBefore(bootIso);
    const dayAgo = new Date(bootAt.getTime() - 24 * 60 * 60 * 1000).toISOString();
    if (lastCritical && lastCritical.created_at >= dayAgo) {
      notes.push(`🧯 Ultimo error critico: ${lastCritical.error_type} (${lastCritical.created_at.slice(0, 16)}Z) — ${lastCritical.message.slice(0, 120)}`);
    }
  } catch (err) {
    logSystemError('startup_notes', 'warning', err);
  }
  return notes;
}
