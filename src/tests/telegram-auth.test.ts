import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { env } from '../config/env.js';
import { resetRoutingConfigCache, type RoutingConfig } from '../services/lead-routing.js';
import { logger } from '../config/logger.js';
import * as whatsappClient from '../services/whatsapp-client.js';
import { processUpdate, registerCommands, type TelegramUpdate } from '../services/telegram-bot.js';

const CUSTOMER = '573001112233';

const config: RoutingConfig = {
  salesLines: [
    { id: 'line1_bridge', type: 'bridge', label: 'Booking', weight: 50, telegramChatId: '111', agentName: 'AgentA' },
    { id: 'line2_referral', type: 'referral', label: 'Booking', weight: 50, telegramChatId: '222', agentName: 'AgentB', displayNumber: '+57000' },
  ],
};

let repos: Repositories;
let db: Database.Database;
let previousRoutingJson: string;
let previousTelegramChatId: string;
let previousTelegramBotToken: string;

registerCommands();

function update(chatId: number, text: string, chatType = 'private', fromId = chatId): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: 1,
      chat: { id: chatId, type: chatType },
      from: { id: fromId, username: 'tester' },
      text,
    },
  };
}

function photoUpdate(chatId: number, fileId: string, caption?: string): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, username: 'tester' },
      caption,
      photo: [
        { file_id: 'small', file_unique_id: 's', width: 90, height: 90 },
        { file_id: fileId, file_unique_id: 'l', width: 1280, height: 1280 },
      ],
    },
  };
}

function videoUpdate(chatId: number, fileId: string, caption?: string): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, username: 'tester' },
      caption,
      video: { file_id: fileId, file_unique_id: 'v', mime_type: 'video/mp4', file_size: 1024 },
    },
  };
}

function videoDocumentUpdate(chatId: number, fileId: string, caption?: string): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, username: 'tester' },
      caption,
      document: { file_id: fileId, file_unique_id: 'd', mime_type: 'video/mp4', file_size: 1024 },
    },
  };
}

function voiceUpdate(chatId: number, fileId: string): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, username: 'tester' },
      voice: { file_id: fileId, file_unique_id: 'a', mime_type: 'audio/ogg', file_size: 1024 },
    },
  };
}

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  previousRoutingJson = env.LEAD_ROUTING_JSON;
  previousTelegramChatId = env.TELEGRAM_CHAT_ID;
  previousTelegramBotToken = env.TELEGRAM_BOT_TOKEN;
  env.LEAD_ROUTING_JSON = JSON.stringify(config);
  env.TELEGRAM_CHAT_ID = '333';
  env.TELEGRAM_BOT_TOKEN = 'telegram-test-token';
  resetRoutingConfigCache();
  vi.restoreAllMocks();
  // Telegram replies go out via global fetch; stub so dispatcher reply sends are no-ops.
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
});

afterEach(() => {
  env.LEAD_ROUTING_JSON = previousRoutingJson;
  env.TELEGRAM_CHAT_ID = previousTelegramChatId;
  env.TELEGRAM_BOT_TOKEN = previousTelegramBotToken;
  resetRoutingConfigCache();
  db.close();
});

describe('telegram dispatcher authorization', () => {
  it('ignores and logs messages from unregistered chats', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    const sendSpy = vi.spyOn(whatsappClient, 'sendText').mockResolvedValue({ whatsappMessageId: 'wamid.test' });

    await processUpdate(update(999999, '/pause'), repos);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '999999' }),
      expect.stringContaining('unregistered chat'),
    );
    expect(repos.isPaused()).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('blocks /pause from an allowlisted non-owner chat', async () => {
    await processUpdate(update(111, '/pause'), repos);
    expect(repos.isPaused()).toBe(false);
  });

  it('blocks /resume from an allowlisted non-owner chat', async () => {
    repos.setPaused(true);

    await processUpdate(update(111, '/resume'), repos);

    expect(repos.isPaused()).toBe(true);
  });

  it('allows owner chat to run owner-only commands', async () => {
    await processUpdate(update(333, '/pause'), repos);
    expect(repos.isPaused()).toBe(true);

    await processUpdate(update(333, '/resume'), repos);
    expect(repos.isPaused()).toBe(false);
  });

  it.each(['/summary hoy', '/daysummary hoy'])('blocks %s transcript export from an allowlisted non-owner chat', async command => {
    const activitySpy = vi.spyOn(repos.transcripts, 'getDayActivity');

    await processUpdate(update(111, command), repos);

    expect(activitySpy).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes('/sendDocument'))).toBe(false);
  });

  it.each(['/summary hoy', '/daysummary hoy'])('allows owner chat to run %s transcript export', async command => {
    const activitySpy = vi.spyOn(repos.transcripts, 'getDayActivity');

    await processUpdate(update(333, command), repos);

    expect(activitySpy).toHaveBeenCalledOnce();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes('/sendDocument'))).toBe(true);
  });

  it('blocks /metaleads export from an allowlisted non-owner chat', async () => {
    const leadSpy = vi.spyOn(repos.conversation, 'listMetaAudienceLeads');

    await processUpdate(update(111, '/metaleads'), repos);

    expect(leadSpy).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes('/sendDocument'))).toBe(false);
  });

  it('blocks /metaleads from a non-owner member when the owner destination is a group', async () => {
    env.TELEGRAM_CHAT_ID = '333';
    const leadSpy = vi.spyOn(repos.conversation, 'listMetaAudienceLeads');

    await processUpdate(update(333, '/metaleads', 'group', 444), repos);

    expect(leadSpy).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes('/sendDocument'))).toBe(false);
  });

  it('allows the owner chat to run /metaleads export', async () => {
    const leadSpy = vi.spyOn(repos.conversation, 'listMetaAudienceLeads');

    await processUpdate(update(333, '/metaleads'), repos);

    expect(leadSpy).toHaveBeenCalledOnce();
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes('/sendDocument'))).toBe(true);
  });

  it('allows owner chat to force a bridge for an unassigned lead', async () => {
    repos.conversation.upsert(CUSTOMER, { first_seen_at: new Date().toISOString() });

    await processUpdate(update(333, `/chat ${CUSTOMER}`), repos);

    expect(repos.conversation.getMode(CUSTOMER)).toBe('bridge_active');
    expect(repos.bridgeSession.getByCustomer(CUSTOMER)?.agentChatId).toBe('333');
  });

  it('does not let an allowlisted bridge agent force an unassigned lead', async () => {
    repos.conversation.upsert(CUSTOMER, { first_seen_at: new Date().toISOString() });

    await processUpdate(update(111, `/chat ${CUSTOMER}`), repos);

    expect(repos.conversation.getMode(CUSTOMER)).toBe('bot');
    expect(repos.bridgeSession.getByCustomer(CUSTOMER)).toBeNull();
  });

  it('blocks /block from an allowlisted non-owner chat without mutating opt-out', async () => {
    repos.conversation.upsert(CUSTOMER, { first_seen_at: new Date().toISOString() });

    await processUpdate(update(111, `/block ${CUSTOMER}`), repos);

    expect(repos.conversation.getByPhone(CUSTOMER)?.opt_out_at).toBeFalsy();
  });

  it('blocks /delete from an allowlisted non-owner chat without deleting data', async () => {
    repos.conversation.upsert(CUSTOMER, { first_seen_at: new Date().toISOString() });

    await processUpdate(update(111, `/delete ${CUSTOMER}`), repos);

    expect(repos.conversation.getByPhone(CUSTOMER)).toBeTruthy();
  });

  it('wipes the owner number on /resetme from the owner chat', async () => {
    const previousOwnerNumber = env.OWNER_PERSONAL_WHATSAPP_NUMBER;
    env.OWNER_PERSONAL_WHATSAPP_NUMBER = '573009990001';
    try {
      repos.conversation.upsert('573009990001', { first_seen_at: new Date().toISOString() });
      repos.conversation.upsert(CUSTOMER, { first_seen_at: new Date().toISOString() });

      await processUpdate(update(333, '/resetme'), repos);

      expect(repos.conversation.getByPhone('573009990001')).toBeUndefined();
      expect(repos.conversation.getByPhone(CUSTOMER)).toBeTruthy();
    } finally {
      env.OWNER_PERSONAL_WHATSAPP_NUMBER = previousOwnerNumber;
    }
  });

  it('blocks /resetme from an allowlisted non-owner chat without deleting data', async () => {
    const previousOwnerNumber = env.OWNER_PERSONAL_WHATSAPP_NUMBER;
    env.OWNER_PERSONAL_WHATSAPP_NUMBER = '573009990001';
    try {
      repos.conversation.upsert('573009990001', { first_seen_at: new Date().toISOString() });

      await processUpdate(update(111, '/resetme'), repos);

      expect(repos.conversation.getByPhone('573009990001')).toBeTruthy();
    } finally {
      env.OWNER_PERSONAL_WHATSAPP_NUMBER = previousOwnerNumber;
    }
  });


  it('runs /send without a secret for the owning bridge line', async () => {
    repos.message.addMessage({
      whatsapp_message_id: 'in-1', customer_phone: CUSTOMER, direction: 'inbound',
      message_type: 'text', body: 'hola', created_at: new Date().toISOString(),
    });
    repos.conversation.setAssignment(CUSTOMER, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
    const sendSpy = vi.spyOn(whatsappClient, 'sendText').mockResolvedValue({ whatsappMessageId: 'wamid.test' });

    await processUpdate(update(111, `/send ${CUSTOMER} hola buen dia`), repos);

    expect(sendSpy).toHaveBeenCalledWith(CUSTOMER, 'hola buen dia');
  });

  it('blocks an allowlisted referral chat from /send to arbitrary numbers', async () => {
    const sendSpy = vi.spyOn(whatsappClient, 'sendText').mockResolvedValue({ whatsappMessageId: 'wamid.test' });

    await processUpdate(update(222, `/send ${CUSTOMER} mensaje`), repos);

    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe('telegram bridge image relay', () => {
  function openBridge(): void {
    repos.message.addMessage({
      whatsapp_message_id: 'in-1', customer_phone: CUSTOMER, direction: 'inbound',
      message_type: 'text', body: 'hola', created_at: new Date().toISOString(),
    });
    repos.conversation.setAssignment(CUSTOMER, { assignedLineId: 'line1_bridge', assignedAgentChat: '111' });
    repos.conversation.setMode(CUSTOMER, 'bridge_active');
    repos.bridgeSession.open('111', CUSTOMER);
  }

  function mockTelegramFileFetch(): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/getFile')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/file_1.jpg' } }), { status: 200 }));
      }
      if (url.includes('/file/bot')) {
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
      }
      // Telegram sendMessage / sendPhoto replies
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
  }

  function mockOversizeTelegramFileFetch(): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/getFile')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { file_path: 'videos/file_1.mp4', file_size: whatsappClient.MAX_VIDEO_BYTES + 1 } }), { status: 200 }));
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
  }

  it('relays an agent photo to the bridged customer via WhatsApp', async () => {
    openBridge();
    mockTelegramFileFetch();
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-1', kind: 'image' });
    const sendImageSpy = vi.spyOn(whatsappClient, 'sendImageId').mockResolvedValue();

    await processUpdate(photoUpdate(111, 'big-file-id', 'tu QR de pago'), repos);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(sendImageSpy).toHaveBeenCalledWith(CUSTOMER, 'wamedia-1', 'tu QR de pago');
    expect(repos.message.getLastOutboundBody(CUSTOMER)).toBe('tu QR de pago');
  });

  it('relays an agent video to the bridged customer via WhatsApp', async () => {
    openBridge();
    mockTelegramFileFetch();
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-video', kind: 'video' });
    const sendVideoSpy = vi.spyOn(whatsappClient, 'sendVideoId').mockResolvedValue();

    await processUpdate(videoUpdate(111, 'video-file-id', 'video prueba'), repos);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][1]).toBe('video/mp4');
    expect(sendVideoSpy).toHaveBeenCalledWith(CUSTOMER, 'wamedia-video', 'video prueba');
  });

  it('relays an agent video sent as Telegram document', async () => {
    openBridge();
    mockTelegramFileFetch();
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-video', kind: 'video' });
    const sendVideoSpy = vi.spyOn(whatsappClient, 'sendVideoId').mockResolvedValue();

    await processUpdate(videoDocumentUpdate(111, 'video-doc-id', 'video doc'), repos);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][1]).toBe('video/mp4');
    expect(sendVideoSpy).toHaveBeenCalledWith(CUSTOMER, 'wamedia-video', 'video doc');
  });

  it('rejects bridge videos over the WhatsApp video limit', async () => {
    openBridge();
    mockOversizeTelegramFileFetch();
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-video', kind: 'video' });

    await processUpdate(videoUpdate(111, 'video-file-id', 'too big'), repos);

    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('relays an agent voice note to the bridged customer via WhatsApp audio', async () => {
    openBridge();
    mockTelegramFileFetch();
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-audio', kind: 'audio' });
    const sendAudioSpy = vi.spyOn(whatsappClient, 'sendAudioId').mockResolvedValue();

    await processUpdate(voiceUpdate(111, 'voice-file-id'), repos);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][1]).toBe('audio/ogg');
    expect(sendAudioSpy).toHaveBeenCalledWith(CUSTOMER, 'wamedia-audio');
  });

  it('does not relay a photo when the agent chat has no active bridge session', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const uploadSpy = vi.spyOn(whatsappClient, 'uploadMedia').mockResolvedValue({ id: 'wamedia-1', kind: 'image' });

    await processUpdate(photoUpdate(111, 'big-file-id'), repos);

    // No media relayed; only the "no active chat" hint is sent (sendMessage, never getFile).
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.every(([url]) => !String(url).includes('/getFile'))).toBe(true);
  });

  it('rejects command text with invalid command chars and never relays it to the customer', async () => {
    // The bridge guard must prevent a command with an unrecognized char (e.g. hyphen in future or misspelled names)
    // from leaking to the customer WhatsApp. A bridge is open; a malformed command should error in Telegram only.
    env.LEAD_ROUTING_JSON = JSON.stringify(config);
    env.TELEGRAM_CHAT_ID = String(111);
    env.TELEGRAM_BOT_TOKEN = 'test-token';
    resetRoutingConfigCache();

    repos.bridgeSession.open('111', CUSTOMER);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const sendTextSpy = vi.spyOn(whatsappClient, 'sendText');

    // Malformed command: hyphenated name (not recognized by parseCommand regex [a-zA-Z0-9_]+).
    await processUpdate(update(111, '/bad-command-name 573001234567'), repos);

    // Should NOT send to customer; only operator error in Telegram.
    expect(sendTextSpy).not.toHaveBeenCalled();
    // Should send operator error to Telegram.
    const tgCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('sendMessage'));
    expect(tgCalls.length).toBeGreaterThan(0);
    expect(tgCalls.some(([, init]) => String(init?.body).includes('Comando no reconocido'))).toBe(true);

    fetchSpy.mockRestore();
    sendTextSpy.mockRestore();
  });

  it('every registered command is dispatchable by parseCommand', async () => {
    // Regression net: all registered command names must pass the regex in parseCommand,
    // otherwise they are unreachable and leak to the bridge. The bug was /followup-grant
    // and /followup-revoke (hyphens); they should all be alphanumeric + underscore only.
    const { getAllCommands } = await import('../commands/index.js');

    const allCommands = getAllCommands();
    // Sanity check on the guard itself: an empty registry would make the loop
    // below pass vacuously and hide exactly the bug this test exists to catch.
    expect(allCommands.length).toBeGreaterThan(20);
    for (const cmd of allCommands) {
      // Simulate parseCommand on the registered name.
      const match = (`/${cmd.name}`).match(/^\/([a-zA-Z0-9_]+)(@[a-zA-Z0-9_]+)?(?:\s+(.*))?$/s);
      expect(match, `Command "${cmd.name}" does not match parseCommand regex (may leak to bridge)`).not.toBeNull();
      if (match) {
        expect(match[1]).toBe(cmd.name);
      }
    }
  });

  it('/help text has no unpaired Telegram Markdown entity characters', async () => {
    // /help is sent with parse_mode Markdown; a lone `_`, `*` or backtick makes
    // Telegram reject the whole message (400) and /help answers nothing. The 2.7.0
    // regression was the `/errors` description "(system_errors)".
    const { getAllCommands } = await import('../commands/index.js');

    const allCommands = getAllCommands();
    expect(allCommands.length).toBeGreaterThan(20);
    for (const cmd of allCommands) {
      for (const field of [cmd.name, cmd.usage ?? '', cmd.description]) {
        expect(field, `Command "${cmd.name}" breaks /help Markdown: ${field}`).not.toMatch(/[_*`]/);
      }
    }
  });
});
