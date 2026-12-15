import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { env } from '../config/env.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';

const { sendTelegramMessage, sendTelegramVoice, sendTelegramPhoto, downloadMedia } = vi.hoisted(() => ({
  sendTelegramMessage: vi.fn(async () => undefined),
  sendTelegramVoice: vi.fn(async () => undefined),
  sendTelegramPhoto: vi.fn(async () => undefined),
  downloadMedia: vi.fn(async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/ogg' })),
}));

vi.mock('../services/telegram-bot.js', () => ({
  sendTelegramMessage, sendTelegramVoice, sendTelegramPhoto, sendTelegramDocument: vi.fn(), startTelegramBot: vi.fn(),
}));
vi.mock('../services/whatsapp-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/whatsapp-client.js')>(),
  downloadMedia,
}));

const { notifyBotModeMedia } = await import('../routes/whatsapp-webhook.route.js');
type Extracted = Parameters<typeof notifyBotModeMedia>[1];

const PHONE = '573000000611';
const audio = (id: string): Extracted => ({ id, from: PHONE, type: 'audio', text: '', media: { id: `m-${id}`, mimeType: 'audio/ogg' }, timestamp: '' });

describe('voice note from a lead the bot is handling (live 2026-12-14)', () => {
  let repos: Repositories;
  const saved = { token: env.TELEGRAM_BOT_TOKEN, chat: env.TELEGRAM_CHAT_ID };

  beforeEach(() => {
    const db = new Database(':memory:');
    migrate(db);
    repos = createRepositories(db);
    repos.conversation.upsert(PHONE, { language: 'es' });
    env.TELEGRAM_BOT_TOKEN = 'token';
    env.TELEGRAM_CHAT_ID = 'owner-chat';
    vi.clearAllMocks();
  });

  afterEach(() => {
    env.TELEGRAM_BOT_TOKEN = saved.token;
    env.TELEGRAM_CHAT_ID = saved.chat;
  });

  it('relays the audio and a /chat notice to the owner, once an hour', async () => {
    expect(await notifyBotModeMedia(repos, audio('a1'))).toBe(true);
    expect(sendTelegramVoice).toHaveBeenCalledWith('owner-chat', expect.any(Buffer), 'audio/ogg');
    expect(sendTelegramMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining(`/chat ${PHONE}`));
    expect(await notifyBotModeMedia(repos, audio('a2'))).toBe(false);
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
  });

  it('still sends the text notice when the download fails', async () => {
    downloadMedia.mockRejectedValueOnce(new Error('expired'));
    expect(await notifyBotModeMedia(repos, audio('a3'))).toBe(true);
    expect(sendTelegramVoice).not.toHaveBeenCalled();
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
  });

  it('stays silent for an opted-out customer and for stickers', async () => {
    repos.conversation.upsert(PHONE, { opt_out_at: new Date().toISOString() });
    expect(await notifyBotModeMedia(repos, audio('a4'))).toBe(false);
    repos.conversation.upsert(PHONE, { opt_out_at: null });
    expect(await notifyBotModeMedia(repos, { id: 's1', from: PHONE, type: 'sticker', text: '', media: null, timestamp: '' })).toBe(false);
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });
});
