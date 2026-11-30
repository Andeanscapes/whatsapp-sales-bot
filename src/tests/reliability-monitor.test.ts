import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';

const { reportUnansweredMock } = vi.hoisted(() => ({
  reportUnansweredMock: vi.fn<(keys: string[]) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('../services/whatsapp-operational-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/whatsapp-operational-health.js')>();
  return { ...actual, reportUnansweredInbound: reportUnansweredMock };
});

const { buildRestartNotes, runUnansweredWatchdog, UNANSWERED_GRACE_MS } = await import('../services/reliability-monitor.js');
const { formatErrors, errorsHandler } = await import('../commands/errors.command.js');
const { replayskippedHandler } = await import('../commands/replayskipped.command.js');

const NOW = new Date('2026-11-30T15:00:00.000Z');
let repos: Repositories;
let db: Database.Database;

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60 * 1000).toISOString();
}

function addMessage(phone: string, direction: 'inbound' | 'outbound', at: string, type: 'text' | 'sticker' = 'text'): void {
  repos.message.addMessage({ customer_phone: phone, direction, message_type: type, body: 'x', created_at: at });
}

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  reportUnansweredMock.mockClear();
});

describe('unanswered inbound watchdog', () => {
  it('pages once for a bot-mode customer whose last text got no reply past the grace period', async () => {
    repos.conversation.upsert('573001110001', { lead_score: 5 });
    addMessage('573001110001', 'inbound', minutesAgo(30));

    expect(await runUnansweredWatchdog(repos, NOW)).toEqual(['573001110001']);
    expect(reportUnansweredMock).toHaveBeenCalledWith(['573001110001']);
    expect(await runUnansweredWatchdog(repos, NOW)).toEqual([]);
  });

  it('ignores answered, too-recent, too-old, non-text, opted-out and handed-off conversations', async () => {
    const cases: Array<[string, () => void]> = [
      ['573001110002', () => { addMessage('573001110002', 'inbound', minutesAgo(30)); addMessage('573001110002', 'outbound', minutesAgo(29)); }],
      ['573001110003', () => addMessage('573001110003', 'inbound', minutesAgo(UNANSWERED_GRACE_MS / 60000 - 2))],
      ['573001110004', () => addMessage('573001110004', 'inbound', minutesAgo(25 * 60))],
      ['573001110005', () => addMessage('573001110005', 'inbound', minutesAgo(30), 'sticker')],
      ['573001110006', () => { addMessage('573001110006', 'inbound', minutesAgo(30)); repos.optOut.setOptOut('573001110006'); }],
      ['573001110007', () => { addMessage('573001110007', 'inbound', minutesAgo(30)); repos.conversation.upsert('573001110007', { handed_off_at: minutesAgo(40) }); }],
    ];
    for (const [phone, seed] of cases) {
      repos.conversation.upsert(phone, { lead_score: 5 });
      seed();
    }
    expect(await runUnansweredWatchdog(repos, NOW)).toEqual([]);
    expect(reportUnansweredMock).not.toHaveBeenCalled();
  });

  it('stays silent while the bot is paused', async () => {
    repos.conversation.upsert('573001110008', { lead_score: 5 });
    addMessage('573001110008', 'inbound', minutesAgo(30));
    repos.setPaused(true);
    expect(await runUnansweredWatchdog(repos, NOW)).toEqual([]);
  });
});

describe('restart notes', () => {
  it('flags a crash loop and the last critical error before this boot', () => {
    repos.systemErrors.insert('uncaught_exception', 'critical', 'boom', undefined, { origin: 'x' });
    const boots = [0, 4, 8].map(min => new Date(NOW.getTime() - (10 - min) * 60 * 1000));
    let notes: string[] = [];
    for (const at of boots) notes = buildRestartNotes(repos, at);
    expect(notes.some(n => n.includes('3 reinicios en 15 min'))).toBe(true);
  });

  it('reports nothing on a normal, isolated boot', () => {
    expect(buildRestartNotes(repos, NOW)).toEqual([]);
  });
});

describe('/errors', () => {
  it('summarises by type and stays under the Telegram limit', () => {
    for (let i = 0; i < 40; i += 1) {
      repos.systemErrors.insert('webhook_parse', 'warning', 'unparsable_message', undefined, { fields: 'x'.repeat(300) });
    }
    const rows = repos.systemErrors.listSince('2000-01-01T00:00:00.000Z', 200);
    const text = formatErrors(rows, 24);
    expect(text).toContain('webhook_parse [warning]: 40');
    expect(text.length).toBeLessThanOrEqual(3900);
  });

  it('filters by type and emits plain text so Markdown never rejects it', async () => {
    repos.systemErrors.insert('webhook_turn', 'error', 'send_failed_*_[x]');
    repos.systemErrors.insert('followup_tick', 'error', 'other');
    const emitted: Array<{ text?: string; parseMode?: string }> = [];
    const reply = await errorsHandler({
      repos,
      args: ['webhook_turn', '6'],
      chatId: 1,
      emit: block => { if (block.kind === 'text') emitted.push(block); },
    });
    expect(reply).toBe('');
    expect(emitted[0]?.parseMode).toBeUndefined();
    expect(emitted[0]?.text).toContain('webhook_turn [error]: 1');
    expect(emitted[0]?.text).not.toContain('followup_tick');
  });

  it('rejects malformed args with the usage line', async () => {
    expect(await errorsHandler({ repos, args: ['../etc'], chatId: 1 })).toContain('Uso: /errors');
  });
});

describe('/replayskipped', () => {
  const recoverable = JSON.stringify({ message: { id: 'wamid.Q1', type: 'text', text: { body: 'hola' }, from_user_id: 'CO.1349' }, contacts: [] });
  const broken = JSON.stringify({ message: { id: 'wamid.Q2', type: 'text', text: { body: 'hola' } }, contacts: [] });

  it('previews without enqueueing or marking anything', async () => {
    repos.webhookQuarantine.insert({ sender: 'CO.1349', reason: 'unparsable_message', fields: null, rawJson: recoverable });
    repos.webhookQuarantine.insert({ sender: null, reason: 'missing_sender', fields: null, rawJson: broken });
    const reply = await replayskippedHandler({ repos, args: [], chatId: 1 });
    expect(reply).toContain('Recuperables ahora: 1');
    expect(reply).toContain('Siguen fallando: 1');
    expect(repos.webhookQuarantine.countPending()).toBe(2);
  });

  it('confirm marks a recovered item replayed and never re-answers an already processed message', async () => {
    repos.webhookQuarantine.insert({ sender: 'CO.1349', reason: 'unparsable_message', fields: null, rawJson: recoverable });
    repos.dedupe.markProcessed('wamid.Q1');
    const reply = await replayskippedHandler({ repos, args: ['confirm'], chatId: 1 });
    expect(reply).toContain('Encolados al bot: 0');
    expect(repos.webhookQuarantine.countPending()).toBe(0);
  });

  it('leaves items outside the 24h window untouched', async () => {
    db.prepare('INSERT INTO webhook_quarantine (sender, reason, fields, raw_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('CO.1349', 'unparsable_message', null, recoverable, '2000-01-01T00:00:00.000Z');
    const reply = await replayskippedHandler({ repos, args: ['confirm'], chatId: 1 });
    expect(reply).toContain('Fuera de la ventana de 24h (no se reprocesan): 1');
    expect(repos.webhookQuarantine.countPending()).toBe(1);
  });
});
