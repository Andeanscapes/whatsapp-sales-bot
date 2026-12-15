import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { loadSkills } from '../services/skill-loader.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { env } from '../config/env.js';
import { resetRoutingConfigCache, type RoutingConfig } from '../services/lead-routing.js';

const { mockSendTelegram } = vi.hoisted(() => ({
  mockSendTelegram: vi.fn<(_chatId: string, _text: string) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('../services/telegram-bot.js', () => ({
  sendTelegramMessage: mockSendTelegram,
  startTelegramBot: vi.fn(),
}));

const { sendAlert } = await import('../services/alert-service.js');

const PHONE = '573009997777';

const config: RoutingConfig = {
  salesLines: [
    { id: 'line1_bridge', type: 'bridge', label: 'Booking', weight: 30, telegramChatId: '111', agentName: 'AgentA' },
    { id: 'line2_referral', type: 'referral', label: 'Booking', weight: 70, telegramChatId: '222', agentName: 'AgentB', displayNumber: '+57000' },
  ],
};

let repos: Repositories;
let db: Database.Database;
let previousRoutingJson: string;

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
  mockSendTelegram.mockReset();
});

afterEach(() => {
  env.LEAD_ROUTING_JSON = previousRoutingJson;
  resetRoutingConfigCache();
  db.close();
});

describe('sendAlert — per-line delivery', () => {
  function pinBridgeLine(): void {
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
  }

  it('sends to the assigned line and records the alert on success', async () => {
    pinBridgeLine();
    mockSendTelegram.mockResolvedValue(undefined);

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
      name: 'David',
      date: '5 sep',
      people: '2',
      transport: 'own',
    }, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(String(mockSendTelegram.mock.calls[0][0])).toBe('111');
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(true);
  });

  it('includes stored qualification and acquisition context', async () => {
    pinBridgeLine();
    repos.conversation.upsert(PHONE, {
      collected_plan: 'core_2d1n_chivor',
      collected_adults: 2,
      collected_children: 1,
      collected_child_ages_json: '[9]',
      collected_travel_origin: 'Medellin',
      entry_marker: 'R01',
      entry_temperature: 'retargeting',
      ad_referral_json: JSON.stringify({ headline: 'Tour', source_type: 'ad', source_id: 'campaign-1', ctwa_clid: 'private' }),
    });

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
    }, repos);

    const body = String(mockSendTelegram.mock.calls[0]?.[1]);
    expect(body).toContain('Plan: core_2d1n_chivor');
    expect(body).toContain('Adultos: 2');
    expect(body).toContain('Ninos: 1');
    expect(body).toContain('Edades ninos: 9');
    expect(body).toContain('Origen viaje: Medellin');
    expect(body).toContain('Entrada: R01 (retargeting)');
    expect(body).toContain('campaign-1');
    expect(body).not.toContain('private');
  });

  it('caps alert text below Telegram limits', async () => {
    pinBridgeLine();

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'x'.repeat(5_000),
    }, repos);

    expect(String(mockSendTelegram.mock.calls[0]?.[1]).length).toBeLessThanOrEqual(4_000);
  });

  it('does not record the alert when both line and fallback fail — allows retry', async () => {
    pinBridgeLine();
    mockSendTelegram.mockRejectedValue(new Error('chat not found'));

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
      name: 'David',
      date: '5 sep',
      people: '2',
    }, repos);

    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(false);
  });

  it('falls back to owner chat when assigned-line delivery fails and records on fallback success', async () => {
    pinBridgeLine();
    mockSendTelegram.mockRejectedValueOnce(new Error('chat not found'));

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
      name: 'David',
    }, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(2);
    const [, fallbackCall] = mockSendTelegram.mock.calls;
    expect(fallbackCall[0]).toBe('999');
    expect(fallbackCall[1]).toContain('[FALLBACK]');
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(true);
  });

  it('does not dedupe unsafe_reservation_blocked against a prior hot alert', async () => {
    pinBridgeLine();
    mockSendTelegram.mockResolvedValue(undefined);

    // Prior low-score hot alert already recorded today.
    await sendAlert({ customerPhone: PHONE, score: 16, intent: 'hot_lead', message: 'me interesa' }, repos);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'hot')).toBe(true);
    mockSendTelegram.mockClear();

    // Unsafe reservation block at the same low score must still deliver.
    await sendAlert({ customerPhone: PHONE, score: 16, intent: 'unsafe_reservation_blocked', message: 'si quiero reservar' }, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'unsafe_reservation_blocked')).toBe(true);
  });

  it('preserves and dedupes media failures independently of hot alerts', async () => {
    pinBridgeLine();
    mockSendTelegram.mockResolvedValue(undefined);
    await sendAlert({ customerPhone: PHONE, score: 16, intent: 'hot_lead', message: 'me interesa' }, repos);
    mockSendTelegram.mockClear();

    const request = { customerPhone: PHONE, score: 16, intent: 'media_marker_unhonoured', message: 'fotos del hospedaje' };
    await sendAlert(request, repos);
    await sendAlert(request, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'media_marker_unhonoured')).toBe(true);
  });

  it('does not fall back when the failing chat IS the owner chat', async () => {
    pinBridgeLine();
    env.TELEGRAM_CHAT_ID = '111';
    mockSendTelegram.mockRejectedValue(new Error('chat not found'));

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
    }, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'reservation_handoff')).toBe(false);
  });

  it('dedupes a delivered availability check by plan and departure, not by general handoff', async () => {
    pinBridgeLine();
    mockSendTelegram.mockResolvedValue(undefined);
    const request = { customerPhone: PHONE, score: 95, intent: 'reservation_handoff', message: '¿Hay cupo?', date: '2027-02-20' };
    const check = { ...request, availabilityRequest: { planId: 'core_2d1n_chivor', date: '2027-02-27', published: true } };
    await sendAlert(request, repos);
    await sendAlert(check, repos);
    await sendAlert(check, repos);
    await sendAlert({ ...check, availabilityRequest: { ...check.availabilityRequest, date: '2027-03-06' } }, repos);
    expect(mockSendTelegram).toHaveBeenCalledTimes(3);
    expect(mockSendTelegram.mock.calls[1]?.[1]).toContain('core_2d1n_chivor · 2027-02-27');
    expect(mockSendTelegram.mock.calls[2]?.[1]).toContain('core_2d1n_chivor · 2027-03-06');
  });

  it('dedupes reservation_handoff within cooldown window', async () => {
    pinBridgeLine();
    mockSendTelegram.mockResolvedValue(undefined);

    await sendAlert({
      customerPhone: PHONE,
      score: 90,
      intent: 'reservation_handoff',
      message: 'Quiero reservar',
    }, repos);
    mockSendTelegram.mockClear();

    await sendAlert({
      customerPhone: PHONE,
      score: 95,
      intent: 'reservation_handoff',
      message: 'Quiero reservar ya',
    }, repos);

    expect(mockSendTelegram).not.toHaveBeenCalled();
  });
});

describe('sendAlert — single-line mode', () => {
  it('records the alert when sent via ALERT_CHANNEL=telegram fallback', async () => {
    disableRouting();

    await sendAlert({
      customerPhone: PHONE,
      score: 88,
      intent: 'qualifying',
      message: 'hola',
    }, repos);

    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(repos.ownerAlert.wasAlertedToday(PHONE, 'hot')).toBe(true);
  });
});

function disableRouting(): void {
  env.LEAD_ROUTING_JSON = '';
  resetRoutingConfigCache();
}

// P0 2026-11-26: Mercado Pago repeats notifications for one payment; a payment on a
// replaced link alerts once per payment id, and a second payment still alerts.
describe('sendAlert — superseded payment', () => {
  it('alerts once per payment id, never on a cooldown', async () => {
    mockSendTelegram.mockResolvedValue(undefined);
    const alert = (paymentId: string) => sendAlert({ customerPhone: PHONE, score: 50, intent: 'payment_superseded', message: 'pago', paymentId }, repos);

    expect(await alert('777')).toBe(true);
    expect(await alert('777')).toBe(true);
    expect(mockSendTelegram).toHaveBeenCalledTimes(1);
    expect(await alert('778')).toBe(true);
    expect(mockSendTelegram).toHaveBeenCalledTimes(2);
  });
});

describe('sendAlert — daily dedupe restarts after a bridge', () => {
  const hot = { customerPhone: PHONE, score: 90, intent: 'lead', message: 'quiero reservar' };

  it('a lead alerted, bridged and hot again pages again; without a bridge it stays deduped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = (hour: number): void => { vi.setSystemTime(new Date(`2026-12-13T${String(hour).padStart(2, '0')}:00:00Z`)); };
    try {
      at(10);
      repos.conversation.upsert(PHONE, { language: 'es' });
      repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
      await sendAlert(hot, repos);
      at(11);
      await sendAlert(hot, repos);
      expect(mockSendTelegram).toHaveBeenCalledTimes(1);

      at(12);
      repos.bridgeSession.open('111', PHONE);
      at(13);
      repos.bridgeSession.close('111');
      at(14);
      await sendAlert(hot, repos);
      expect(mockSendTelegram).toHaveBeenCalledTimes(2);

      at(15);
      await sendAlert(hot, repos);
      expect(mockSendTelegram).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
