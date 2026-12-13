import { createHmac } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { buildApp } from '../app.js';
import { env } from '../config/env.js';
import { migrate } from '../db/migrate.js';
import { createRepositories } from '../db/repositories/index.js';
import { loadSkills } from '../services/skill-loader.js';

const {
  paceMock,
  createTurnPacerMock,
  sendTextMock,
  processMessageMock,
  sendAlertMock,
  logSystemErrorMock,
  reportQualifiedLeadMock,
} = vi.hoisted(() => {
  const paceMock = vi.fn(() => Promise.resolve(true));
  const createTurnPacerMock = vi.fn(() => ({ pace: paceMock }));
  const sendTextMock = vi.fn(() => Promise.resolve());
  const processMessageMock = vi.fn(async () => ({
    reply: 'Listo, quedo validando con el equipo.',
    shouldSendReply: true,
    usedAi: true,
    leadScore: 95,
    shouldAlertOwner: true,
    shouldSendImage: false,
    shouldSendOwnerImage: false,
    shouldSendGalleryImages: false,
    priceJustGiven: false,
    outboundDateAction: null,
    ownerAlertType: 'reservation_handoff' as string,
  }));
  const sendAlertMock = vi.fn(async () => false);
  const logSystemErrorMock = vi.fn();
  const reportQualifiedLeadMock = vi.fn(() => Promise.resolve());
  return {
    reportQualifiedLeadMock,
    paceMock,
    createTurnPacerMock,
    sendTextMock,
    processMessageMock,
    sendAlertMock,
    logSystemErrorMock,
  };
});

vi.mock('../services/human-delay.js', () => ({
  createTurnPacer: createTurnPacerMock,
}));

vi.mock('../services/whatsapp-client.js', () => ({
  sendText: sendTextMock,
  sendImageUrl: vi.fn(() => Promise.resolve()),
  downloadMedia: vi.fn(),
  WhatsAppSendError: class WhatsAppSendError extends Error {
    deliveryUncertain = false;
  },
}));

vi.mock('../services/response-engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/response-engine.js')>();
  return {
    ...actual,
    processMessage: processMessageMock,
  };
});

vi.mock('../services/alert-service.js', () => ({
  sendAlert: sendAlertMock,
}));

vi.mock('../services/meta-conversions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/meta-conversions.js')>();
  return { ...actual, reportQualifiedLead: reportQualifiedLeadMock };
});

vi.mock('../services/error-logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/error-logger.js')>();
  return {
    ...actual,
    logSystemError: logSystemErrorMock,
  };
});

function sign(body: string): string {
  return `sha256=${createHmac('sha256', env.WHATSAPP_APP_SECRET).update(body).digest('hex')}`;
}

function inboundPayload(phone: string, text: string, id: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: 'biz',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          messages: [{ from: phone, id, type: 'text', text: { body: text } }],
        },
      }],
    }],
  });
}

describe('webhook reports commercial handoffs to Meta', () => {
  let db: Database.Database;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let previousWebhookOwnerOnly: boolean;
  let previousThreshold: number;

  beforeEach(async () => {
    loadSkills();
    previousWebhookOwnerOnly = env.WEBHOOK_OWNER_ONLY_ENABLED;
    previousThreshold = env.BRIDGE_SCORE_THRESHOLD;
    env.WEBHOOK_OWNER_ONLY_ENABLED = false;
    env.BRIDGE_SCORE_THRESHOLD = 75;
    paceMock.mockResolvedValue(true);
    sendAlertMock.mockResolvedValue(true);
    processMessageMock.mockClear();
    reportQualifiedLeadMock.mockClear();
    db = new Database(':memory:');
    migrate(db);
    app = await buildApp(createRepositories(db));
    await app.ready();
  });

  afterEach(async () => {
    env.WEBHOOK_OWNER_ONLY_ENABLED = previousWebhookOwnerOnly;
    env.BRIDGE_SCORE_THRESHOLD = previousThreshold;
    await app.close();
    db.close();
  });

  async function deliver(phone: string, id: string, ownerAlertType: string, leadScore: number): Promise<void> {
    processMessageMock.mockResolvedValueOnce({
      reply: 'Listo, quedo validando con el equipo.',
      shouldSendReply: true, usedAi: true, leadScore, shouldAlertOwner: true,
      shouldSendImage: false, shouldSendOwnerImage: false, shouldSendGalleryImages: false,
      priceJustGiven: false, outboundDateAction: null, ownerAlertType,
    });
    const body = inboundPayload(phone, 'Quiero reservar', id);
    const res = await app.inject({
      method: 'POST', url: '/webhooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(sendAlertMock).toHaveBeenCalledWith(expect.objectContaining({ customerPhone: phone }), expect.anything()));
  }

  it('reports a reservation handoff with a high score', async () => {
    await deliver('573009900311', 'wamid-capi-1', 'reservation_handoff', 90);
    await vi.waitFor(() => expect(reportQualifiedLeadMock).toHaveBeenCalledWith(expect.anything(), '573009900311'));
  });

  it('never reports an unexpected-question or ops alert, even with a high score', async () => {
    await deliver('573009900312', 'wamid-capi-2', 'call_requested', 95);
    await deliver('573009900313', 'wamid-capi-3', 'quote_mismatch_blocked', 95);
    expect(reportQualifiedLeadMock).not.toHaveBeenCalled();
  });

  it('never reports a hot lead below the bridge threshold', async () => {
    await deliver('573009900314', 'wamid-capi-4', 'hot_lead', 70);
    expect(reportQualifiedLeadMock).not.toHaveBeenCalled();
  });
});
