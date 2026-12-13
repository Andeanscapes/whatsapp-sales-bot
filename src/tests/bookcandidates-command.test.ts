import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { bookcandidatesHandler, bookcandidatesUsage } from '../commands/bookcandidates.command.js';

let repos: Repositories;

function inbound(phone: string, body: string, type: 'text' | 'image' = 'text'): void {
  repos.message.addMessage({ customer_phone: phone, direction: 'inbound', message_type: type, body, created_at: new Date().toISOString() });
}

beforeEach(() => {
  const db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
});

describe('/bookcandidates', () => {
  it('lists unbooked leads with a payment signal, receipts first, and never books', async () => {
    repos.conversation.upsert('573000000101', { collected_name: 'Receipt', lead_score: 40 });
    inbound('573000000101', 'Te envío el comprobante para reservar', 'image');
    repos.conversation.upsert('573000000102', { collected_name: 'Hot', lead_score: 95 });
    inbound('573000000102', 'quiero el 9 de enero');
    repos.conversation.upsert('573000000103', { collected_name: 'Cold', lead_score: 10 });
    inbound('573000000103', 'hola');
    repos.conversation.upsert('573000000104', { collected_name: 'Booked', lead_score: 100 });
    repos.conversation.setBooked('573000000104');

    const out = await bookcandidatesHandler({ repos, chatId: 1, args: [] });

    expect(out).toContain('/booking 573000000101 AAAA-MM-DD');
    expect(out).toContain('/booking 573000000102 AAAA-MM-DD');
    expect(out).not.toContain('573000000103');
    expect(out).not.toContain('573000000104');
    expect(out.indexOf('573000000101')).toBeLessThan(out.indexOf('573000000102'));
    expect(repos.conversation.getBookedAt('573000000101')).toBeNull();
  });

  it('stays under the Telegram limit with many candidates', async () => {
    for (let i = 0; i < 60; i += 1) {
      const phone = `5730000002${String(i).padStart(2, '0')}`;
      repos.conversation.upsert(phone, { collected_name: `Lead ${i}`, lead_score: 90 });
      inbound(phone, 'x'.repeat(200));
    }
    const out = await bookcandidatesHandler({ repos, chatId: 1, args: ['30'] });
    expect(out.length).toBeLessThanOrEqual(4096);
    expect(out).toContain('mas. Reduce los dias');
  });

  it('rejects a non-numeric argument and reports an empty window', async () => {
    expect(await bookcandidatesHandler({ repos, chatId: 1, args: ['abc'] })).toBe(bookcandidatesUsage);
    expect(await bookcandidatesHandler({ repos, chatId: 1, args: ['7'] })).toContain('Sin candidatos');
  });
});
