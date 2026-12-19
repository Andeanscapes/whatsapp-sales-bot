import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { loadSkills } from '../services/skill-loader.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { env } from '../config/env.js';
import { resetRoutingConfigCache, type RoutingConfig } from '../services/lead-routing.js';

const { mockSendTelegram, mockLogSystemError } = vi.hoisted(() => ({
  mockSendTelegram: vi.fn<(_chatId: string, _text: string) => Promise<void>>(() => Promise.resolve()),
  mockLogSystemError: vi.fn(),
}));

vi.mock('../services/telegram-bot.js', () => ({
  sendTelegramMessage: mockSendTelegram,
  startTelegramBot: vi.fn(),
}));

vi.mock('../services/error-logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/error-logger.js')>();
  return { ...actual, logSystemError: mockLogSystemError };
});

const {
  sendAlert,
  retryQueuedAlerts,
  recoverUnalertedHandoffs,
  INLINE_RETRY_DELAY_MS,
  OUTBOX_RETRY_EVERY_MS,
  OUTBOX_MAX_AGE_MS,
  HANDOFF_ALERT_GRACE_MS,
} = await import('../services/alert-service.js');

const PHONE = '573009998888';

const config: RoutingConfig = {
  salesLines: [
    { id: 'line1_bridge', type: 'bridge', label: 'Booking', weight: 100, telegramChatId: '111', agentName: 'AgentA' },
  ],
};

let repos: Repositories;
let db: Database.Database;
let previousRoutingJson: string;

function timeout(): Error {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

function handoff(): Parameters<typeof sendAlert>[0] {
  return { customerPhone: PHONE, score: 95, intent: 'reservation_handoff', message: 'Ok', name: 'Ana', date: '9 ene', people: '2' };
}

interface OutboxDbRow { status: string; attempts: number; next_attempt_at: string; created_at: string }

function outboxRows(): OutboxDbRow[] {
  return db.prepare('SELECT status, attempts, next_attempt_at, created_at FROM owner_alert_outbox ORDER BY id').all() as OutboxDbRow[];
}

beforeEach(() => {
  loadSkills();
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  previousRoutingJson = env.LEAD_ROUTING_JSON;
  env.LEAD_ROUTING_JSON = JSON.stringify(config);
  resetRoutingConfigCache();
  env.ALERT_CHANNEL = 'telegram';
  env.TELEGRAM_BOT_TOKEN = 'test-token';
  env.TELEGRAM_CHAT_ID = '999';
  repos.conversation.upsert(PHONE, { lead_score: 95 });
  repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
  mockSendTelegram.mockReset();
  mockSendTelegram.mockResolvedValue(undefined);
  mockLogSystemError.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  env.LEAD_ROUTING_JSON = previousRoutingJson;
  resetRoutingConfigCache();
  db.close();
});

describe('sendAlert in-turn retry', () => {
  it('retries once after a transient Telegram failure and queues nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    // Line and owner fallback both time out, then Telegram is back.
    mockSendTelegram.mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout());

    const pending = sendAlert(handoff(), repos);
    await vi.advanceTimersByTimeAsync(INLINE_RETRY_DELAY_MS);

    expect(await pending).toBe(true);
    expect(mockSendTelegram).toHaveBeenCalledTimes(3);
    expect(String(mockSendTelegram.mock.calls[2]?.[0])).toBe('111');
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(true);
    expect(outboxRows()).toEqual([]);
  });

  it('does not wait on a permanent failure and queues the alert for the next minute', async () => {
    mockSendTelegram.mockRejectedValue(new Error('Telegram sendMessage failed: 400'));
    const before = Date.now();

    expect(await sendAlert(handoff(), repos)).toBe(false);

    expect(mockSendTelegram).toHaveBeenCalledTimes(2);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(false);
    const [row] = outboxRows();
    expect(row?.status).toBe('pending');
    expect(Date.parse(row?.next_attempt_at ?? '') - before).toBeGreaterThanOrEqual(OUTBOX_RETRY_EVERY_MS - 1_000);
  });

  it('retries a connection failure in-turn but never a code bug', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    mockSendTelegram.mockRejectedValueOnce(new TypeError('fetch failed')).mockRejectedValueOnce(new TypeError('fetch failed'));
    const pending = sendAlert(handoff(), repos);
    await vi.advanceTimersByTimeAsync(INLINE_RETRY_DELAY_MS);
    expect(await pending).toBe(true);

    db.prepare('DELETE FROM owner_alerts').run();
    mockSendTelegram.mockReset();
    mockSendTelegram.mockRejectedValue(new TypeError('body.trim is not a function'));
    expect(await sendAlert(handoff(), repos)).toBe(false);
    expect(mockSendTelegram).toHaveBeenCalledTimes(2);
  });

  it('keeps one open queue row per lead and alert type', async () => {
    mockSendTelegram.mockRejectedValue(new Error('Telegram sendMessage failed: 400'));
    repos.ownerAlertOutbox.enqueue({ phone: PHONE, alertType: 'reservation_handoff', score: 90, body: 'old', error: null, nextAttemptAt: new Date().toISOString() });

    await sendAlert(handoff(), repos);

    expect(outboxRows()).toHaveLength(1);
  });
});

describe('retryQueuedAlerts', () => {
  async function queueFailedAlert(): Promise<Date> {
    mockSendTelegram.mockRejectedValue(new Error('Telegram sendMessage failed: 400'));
    await sendAlert(handoff(), repos);
    mockSendTelegram.mockReset();
    mockSendTelegram.mockResolvedValue(undefined);
    return new Date(Date.parse(outboxRows()[0]?.created_at ?? ''));
  }

  it('waits a minute, then delivers to the lead line with the late prefix', async () => {
    const createdAt = await queueFailedAlert();

    expect(await retryQueuedAlerts(repos, new Date(createdAt.getTime() + 30_000))).toBe(0);
    expect(mockSendTelegram).not.toHaveBeenCalled();

    expect(await retryQueuedAlerts(repos, new Date(createdAt.getTime() + OUTBOX_RETRY_EVERY_MS + 1_000))).toBe(1);
    expect(String(mockSendTelegram.mock.calls[0]?.[0])).toBe('111');
    expect(String(mockSendTelegram.mock.calls[0]?.[1])).toMatch(/^⏰ Alerta retrasada \(\d{2}:\d{2}\)/);
    expect(outboxRows()[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(true);
  });

  it('retries every minute and abandons after 24h with a critical error', async () => {
    const createdAt = await queueFailedAlert();
    mockSendTelegram.mockRejectedValue(timeout());

    await retryQueuedAlerts(repos, new Date(createdAt.getTime() + OUTBOX_RETRY_EVERY_MS + 1_000));
    const [afterFirst] = outboxRows();
    expect(afterFirst?.status).toBe('pending');
    expect(Date.parse(afterFirst?.next_attempt_at ?? '') - createdAt.getTime()).toBe(2 * OUTBOX_RETRY_EVERY_MS + 1_000);

    await retryQueuedAlerts(repos, new Date(createdAt.getTime() + OUTBOX_MAX_AGE_MS + 1_000));
    expect(outboxRows()[0]?.status).toBe('abandoned');
    expect(mockLogSystemError).toHaveBeenCalledWith('alert_send', 'critical', expect.objectContaining({ message: 'Queued owner alert abandoned after 24h' }), expect.anything());
  });

  it('drops the queued alert when a person already holds the lead', async () => {
    const createdAt = await queueFailedAlert();
    repos.bridgeSession.open('111', PHONE);

    await retryQueuedAlerts(repos, new Date(createdAt.getTime() + OUTBOX_RETRY_EVERY_MS + 1_000));

    expect(mockSendTelegram).not.toHaveBeenCalled();
    expect(outboxRows()[0]?.status).toBe('superseded');
  });

  it('sends once when two ticks overlap', async () => {
    const createdAt = await queueFailedAlert();
    const at = new Date(createdAt.getTime() + OUTBOX_RETRY_EVERY_MS + 1_000);

    const results = await Promise.all([retryQueuedAlerts(repos, at), retryQueuedAlerts(repos, at)]);

    expect(results.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
  });
});

describe('recoverUnalertedHandoffs', () => {
  function enterHumanPending(minutesAgo: number): void {
    repos.conversation.setMode(PHONE, 'human_pending');
    db.prepare('UPDATE conversations SET human_pending_at = ? WHERE customer_phone = ?')
      .run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), PHONE);
  }

  it('records when a lead enters human_pending', () => {
    repos.conversation.setMode(PHONE, 'human_pending');
    expect(repos.conversation.getByPhone(PHONE)?.human_pending_at).toBeTruthy();
  });

  it('pages the team for a waiting lead that was never alerted, once', async () => {
    enterHumanPending(5);

    expect(await recoverUnalertedHandoffs(repos)).toEqual([PHONE]);
    expect(String(mockSendTelegram.mock.calls[0]?.[1])).toContain('Lead esperando al equipo');
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'handoff_unalerted')).toBe(true);
    expect(await recoverUnalertedHandoffs(repos)).toEqual([]);
    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
  });

  it('leaves the handoff turn time to send its own alert', async () => {
    enterHumanPending(HANDOFF_ALERT_GRACE_MS / 60_000 / 2);
    expect(await recoverUnalertedHandoffs(repos)).toEqual([]);
  });

  it('skips a lead whose alert was sent or is already queued', async () => {
    enterHumanPending(5);
    repos.ownerAlert.insert(PHONE, 'telegram', 95, 'reservation_handoff', 'sent');
    expect(await recoverUnalertedHandoffs(repos)).toEqual([]);

    db.prepare('DELETE FROM owner_alerts').run();
    repos.ownerAlertOutbox.enqueue({ phone: PHONE, alertType: 'reservation_handoff', score: 95, body: 'x', error: null, nextAttemptAt: new Date().toISOString() });
    expect(await recoverUnalertedHandoffs(repos)).toEqual([]);
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });
});
