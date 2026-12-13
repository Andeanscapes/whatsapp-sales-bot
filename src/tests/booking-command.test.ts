import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { env } from '../config/env.js';
import { resetRoutingConfigCache, type RoutingConfig } from '../services/lead-routing.js';
import { bridgeMessages } from '../services/bridge-messages.js';
import { bookingHandler } from '../commands/booking.command.js';
import { stopbotHandler } from '../commands/stopbot.command.js';
import { endHandler } from '../commands/end.command.js';
import { returnbotHandler } from '../commands/returnbot.command.js';

const { mockSendTelegram } = vi.hoisted(() => ({
  mockSendTelegram: vi.fn<(_chatId: string, _text: string) => Promise<void>>(() => Promise.resolve()),
}));

const { mockReportPurchase } = vi.hoisted(() => ({ mockReportPurchase: vi.fn(() => Promise.resolve()) }));

vi.mock('../services/meta-conversions.js', () => ({ reportPurchase: mockReportPurchase }));

vi.mock('../services/telegram-bot.js', () => ({
  sendTelegramMessage: mockSendTelegram,
  startTelegramBot: vi.fn(),
}));

const PHONE = '573001112233';

const config: RoutingConfig = {
  salesLines: [
    { id: 'line1_bridge', type: 'bridge', label: 'BK', weight: 50, telegramChatId: '111', agentName: 'AgentA' },
    { id: 'line2_referral', type: 'referral', label: 'BK', weight: 50, telegramChatId: '222', agentName: 'AgentB', displayNumber: '+57000' },
  ],
};

let repos: Repositories;
let db: Database.Database;
let previousRoutingJson: string;

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  previousRoutingJson = env.LEAD_ROUTING_JSON;
  env.LEAD_ROUTING_JSON = JSON.stringify(config);
  resetRoutingConfigCache();
  mockSendTelegram.mockReset();
  mockReportPurchase.mockClear();
});

afterEach(() => {
  env.LEAD_ROUTING_JSON = previousRoutingJson;
  resetRoutingConfigCache();
  db.close();
});

describe('/booking command', () => {
  it('reports the purchase to Meta once, only for a booking that goes through', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'Camila', language: 'es' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

    await bookingHandler({ repos, chatId: 111, args: [PHONE] });
    expect(mockReportPurchase).toHaveBeenCalledTimes(1);
    expect(mockReportPurchase).toHaveBeenCalledWith(repos, PHONE);

    const again = await bookingHandler({ repos, chatId: 111, args: [PHONE] });
    expect(again).toContain(bridgeMessages.alreadyBooked(repos.conversation.getBookedAt(PHONE)?.slice(0, 10) ?? ''));
    expect(mockReportPurchase).toHaveBeenCalledTimes(1);
  });

  it('never reports a refused booking (lead of another agent)', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'Camila', language: 'es' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
    await bookingHandler({ repos, chatId: 222, args: [PHONE] });
    expect(mockReportPurchase).not.toHaveBeenCalled();
  });

  it('marks converted_at and broadcasts to all lines', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David', language: 'es' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

    const result = await bookingHandler({ repos, chatId: 111, args: [PHONE] });

    expect(result).toContain('Reserva confirmada');
    expect(result).toContain('David');
    expect(repos.conversation.getBookedAt(PHONE)).toBeTruthy();
    expect(mockSendTelegram).toHaveBeenCalledTimes(2);
    const allChats = mockSendTelegram.mock.calls.map(c => String(c[0]));
    expect(allChats).toEqual(expect.arrayContaining(['111', '222']));
    expect(mockSendTelegram.mock.calls[0][1]).toContain('David');
    expect(mockSendTelegram.mock.calls[0][1]).toContain(PHONE);
  });

  it('broadcasts the caller agent name', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David', language: 'es' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

    await bookingHandler({ repos, chatId: 111, args: [PHONE] });

    expect(mockSendTelegram.mock.calls[0][1]).toContain('AgentA');
  });

  it('rejects non-owning line', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

    const result = await bookingHandler({ repos, chatId: 222, args: [PHONE] });

    expect(result).toBe(bridgeMessages.leadAssignedToOther);
    expect(repos.conversation.getBookedAt(PHONE)).toBeNull();
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });

  it('rejects an unassigned lead when routing is not configured', async () => {
    env.LEAD_ROUTING_JSON = '';
    resetRoutingConfigCache();
    repos.conversation.upsert(PHONE, { collected_name: 'David' });

    const result = await bookingHandler({ repos, chatId: 111, args: [PHONE] });

    expect(result).toBe(bridgeMessages.leadNotAssigned);
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });

  // Production 2026-12: /stopbot and /returnbot erased the sticky line, so leads the team
  // took over and closed could never be booked. The hashed line is restored on demand.
  it('restores the sticky line of an unassigned lead and books it for that line', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David' });
    const { pickSalesLine } = await import('../services/lead-routing.js');
    const line = pickSalesLine(PHONE);

    const result = await bookingHandler({ repos, chatId: Number(line?.telegramChatId), args: [PHONE] });

    expect(result).toContain('Reserva confirmada');
    expect(repos.conversation.getAssignment(PHONE)?.assignedLineId).toBe(line?.id);
  });

  it('a refused /booking writes nothing: an agent on another line\'s unassigned lead', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David' });
    const { pickSalesLine } = await import('../services/lead-routing.js');
    const otherChat = pickSalesLine(PHONE)?.telegramChatId === '111' ? 222 : 111;

    const result = await bookingHandler({ repos, chatId: otherChat, args: [PHONE] });

    expect(result).toBe(bridgeMessages.leadAssignedToOther);
    expect(repos.conversation.getAssignment(PHONE)).toBeNull();
    expect(repos.conversation.getBookedAt(PHONE)).toBeNull();
  });

  it('the owner books any lead, assigned to another line or not assigned at all', async () => {
    const previousOwner = env.TELEGRAM_CHAT_ID;
    env.TELEGRAM_CHAT_ID = '999';
    try {
      repos.conversation.upsert(PHONE, { collected_name: 'David' });
      repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
      expect(await bookingHandler({ repos, chatId: 999, args: [PHONE] })).toContain('Reserva confirmada');
      // The original line keeps the attribution.
      expect(repos.conversation.getAssignment(PHONE)?.assignedLineId).toBe('line1_bridge');

      const other = '573001112299';
      repos.conversation.upsert(other, { collected_name: 'Ana' });
      expect(await bookingHandler({ repos, chatId: 999, args: [other] })).toContain('Reserva confirmada');
    } finally {
      env.TELEGRAM_CHAT_ID = previousOwner;
    }
  });

  it('stores a past payment day at Bogotá noon and names it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T15:00:00Z'));
    try {
      repos.conversation.upsert(PHONE, { collected_name: 'Camila' });
      repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

      const result = await bookingHandler({ repos, chatId: 111, args: [PHONE, '2026-12-11'] });

      expect(result).toContain('pago del 2026-12-11');
      expect(repos.conversation.getBookedAt(PHONE)).toBe('2026-12-11T17:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['2026-13-01', '2026-02-30', '11-12-2026', '2027-01-05', '2026-05-01'])('rejects payment day %s', async (day) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T15:00:00Z'));
    try {
      repos.conversation.upsert(PHONE, { collected_name: 'David' });
      repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });

      expect(await bookingHandler({ repos, chatId: 111, args: [PHONE, day] })).toBe(bridgeMessages.bookingInvalidDate);
      expect(repos.conversation.getBookedAt(PHONE)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['stopbot', 'returnbot'] as const)('a lead taken over with /%s stays bookable by its line', async (command) => {
    repos.conversation.upsert(PHONE, { collected_name: 'Camila' });
    // What the first alert does in production.
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
    repos.conversation.setHandedOff(PHONE);

    if (command === 'stopbot') {
      await stopbotHandler({ repos, chatId: 111, args: [PHONE] });
      await endHandler({ repos, chatId: 111, args: [] });
    } else {
      await returnbotHandler({ repos, chatId: 111, args: [PHONE] });
    }

    expect(await bookingHandler({ repos, chatId: 111, args: [PHONE] })).toContain('Reserva confirmada');
  });

  it('rejects non-existent phone', async () => {
    const result = await bookingHandler({ repos, chatId: 111, args: [PHONE] });

    expect(result).toBe(bridgeMessages.leadNotFound(PHONE));
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });

  it('returns early when already booked', async () => {
    repos.conversation.upsert(PHONE, { collected_name: 'David' });
    repos.conversation.setAssignment(PHONE, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
    repos.conversation.setBooked(PHONE);

    const result = await bookingHandler({ repos, chatId: 111, args: [PHONE] });

    expect(result).toContain('Ya estaba confirmado');
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });
});
