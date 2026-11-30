import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { extractWebhookItems, payloadFromQuarantine, resolveCustomerKey, type ExtractedMessage } from '../routes/whatsapp-webhook.route.js';
import { sendImageId, sendText, sendTemplate } from '../services/whatsapp-client.js';
import { isBusinessScopedUserId } from '../services/business-scoped-user-id.js';
import { commandCustomerKey, normalizeCommandPhone } from '../commands/phone.js';
import { toMetaAudienceRow } from '../services/meta-audience-export.js';

const PHONE = '573001234567';
const BSUID = 'CO.13491208655302741918';

function payloadWith(message: Record<string, unknown>, contacts?: unknown[]): unknown {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'biz', changes: [{ field: 'messages', value: { messages: [message], ...(contacts ? { contacts } : {}) } }] }],
  };
}

function textFrom(extra: Record<string, unknown>): Record<string, unknown> {
  return { id: 'wamid.1', type: 'text', text: { body: 'hola' }, ...extra };
}

function inbound(from: string, bsuid?: string): ExtractedMessage {
  return { from, id: 'wamid.X', type: 'text', text: 'hola', media: null, timestamp: '', ...(bsuid ? { bsuid } : {}) };
}

describe('BSUID sender extraction', () => {
  it('uses from_user_id when from is absent (username adopter, no recent contact)', () => {
    const { messages, skipped, quarantined } = extractWebhookItems(payloadWith(textFrom({ from_user_id: BSUID })));
    expect(skipped).toEqual([]);
    expect(quarantined).toEqual([]);
    expect(messages[0]).toMatchObject({ from: BSUID, bsuid: BSUID, text: 'hola' });
  });

  it('keeps the phone when both identifiers arrive', () => {
    const { messages } = extractWebhookItems(payloadWith(textFrom({ from: PHONE, from_user_id: BSUID })));
    expect(messages[0]).toMatchObject({ from: PHONE, bsuid: BSUID });
  });

  it('recovers the phone from contacts[] when the message omits from', () => {
    const { messages } = extractWebhookItems(payloadWith(textFrom({ from_user_id: BSUID }), [{ wa_id: PHONE, user_id: BSUID }]));
    expect(messages[0]).toMatchObject({ from: PHONE, bsuid: BSUID });
  });

  it('skips a message with no sender, keeps the skip PII-free and quarantines the raw item', () => {
    const { messages, skipped, quarantined } = extractWebhookItems(payloadWith(textFrom({})));
    expect(messages).toEqual([]);
    expect(skipped).toEqual([{ level: 'message', reason: 'missing_sender', messageType: 'text' }]);
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]).toMatchObject({ reason: 'missing_sender', sender: null });
  });

  it('quarantines an unparsable item with its sender, and the skip never carries it', () => {
    const { skipped, quarantined } = extractWebhookItems(payloadWith({ from: PHONE, type: 'text', text: { body: 'hola' } }));
    expect(skipped[0]).toMatchObject({ reason: 'unparsable_message', fields: 'issues=id:invalid_type; keys=from,text,type' });
    expect(JSON.stringify(skipped)).not.toContain(PHONE);
    expect(quarantined[0]).toMatchObject({ reason: 'unparsable_message', sender: PHONE });
  });

  it('replays a quarantined item through the same parser', () => {
    const { quarantined } = extractWebhookItems(payloadWith(textFrom({}), [{ wa_id: PHONE, user_id: BSUID }]));
    const replayed = extractWebhookItems(payloadFromQuarantine(quarantined[0]!.rawJson));
    expect(replayed.skipped).toEqual([{ level: 'message', reason: 'missing_sender', messageType: 'text' }]);

    const fixed = JSON.stringify({ message: textFrom({ from_user_id: BSUID }), contacts: [] });
    expect(extractWebhookItems(payloadFromQuarantine(fixed)).messages[0]?.from).toBe(BSUID);
  });
});

describe('identifier helpers', () => {
  it('recognises a BSUID and never mistakes a phone for one', () => {
    expect(isBusinessScopedUserId(BSUID)).toBe(true);
    expect(isBusinessScopedUserId('CO.ENT.13491208655302741918')).toBe(true);
    expect(isBusinessScopedUserId(PHONE)).toBe(false);
    expect(isBusinessScopedUserId('+57 300 123 4567')).toBe(false);
  });

  it('command args keep a BSUID verbatim instead of digit-stripping it', () => {
    expect(normalizeCommandPhone(BSUID)).toBe(BSUID);
    expect(normalizeCommandPhone('+57 300 123 4567')).toBe(PHONE);
    expect(commandCustomerKey(BSUID)).toBe(BSUID);
    expect(commandCustomerKey('+57-300')).toBe('57300');
    expect(commandCustomerKey(undefined)).toBe('');
  });

  it('a BSUID never becomes a customer-list audience row', () => {
    expect(toMetaAudienceRow({ customerPhone: BSUID, collectedName: 'Ana' })).toBeNull();
    expect(toMetaAudienceRow({ customerPhone: PHONE, collectedName: 'Ana' })?.phone).toBe(PHONE);
  });
});

describe('resolveCustomerKey: one conversation per person', () => {
  let repos: Repositories;

  beforeEach(() => {
    const db = new Database(':memory:');
    migrate(db);
    repos = createRepositories(db);
  });

  it('passes a phone-only message through untouched', () => {
    expect(resolveCustomerKey(repos, inbound(PHONE))).toBe(PHONE);
  });

  it('keys a BSUID-only newcomer by the BSUID', () => {
    expect(resolveCustomerKey(repos, inbound(BSUID, BSUID))).toBe(BSUID);
  });

  it('keeps a thread that began under the BSUID when the phone shows up later, and records the alias', () => {
    repos.conversation.upsert(BSUID, { lead_score: 10 });
    expect(resolveCustomerKey(repos, inbound(PHONE, BSUID))).toBe(BSUID);
    expect(repos.identityAlias.getPhone(BSUID)).toBe(PHONE);
  });

  it('returns a known phone customer to their phone thread when they later arrive with only a BSUID', () => {
    repos.conversation.upsert(PHONE, { lead_score: 10 });
    expect(resolveCustomerKey(repos, inbound(PHONE, BSUID))).toBe(PHONE);
    expect(resolveCustomerKey(repos, inbound(BSUID, BSUID))).toBe(PHONE);
  });

  it('exports the aliased phone for a BSUID-keyed lead in the Meta audience list', () => {
    repos.conversation.upsert(BSUID, { lead_score: 10, ad_referral_json: '{}' });
    repos.identityAlias.record(BSUID, PHONE);
    expect(repos.conversation.listMetaAudienceLeads().map(lead => lead.customerPhone)).toEqual([PHONE]);
  });

  it('falls back to from when the alias store fails', () => {
    vi.spyOn(repos.conversation, 'getByPhone').mockImplementation(() => {
      throw new Error('db locked');
    });
    expect(resolveCustomerKey(repos, inbound(BSUID, BSUID))).toBe(BSUID);
  });
});

describe('outbound recipient for BSUID vs phone', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function captureFetch(): { bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }), { status: 200 });
    }));
    return { bodies };
  }

  it('sendText addresses a BSUID through recipient and a phone through to', async () => {
    const { bodies } = captureFetch();
    await sendText(BSUID, 'hola');
    await sendText(PHONE, 'hola');
    expect(bodies[0]).toMatchObject({ recipient: BSUID });
    expect(bodies[0]).not.toHaveProperty('to');
    expect(bodies[1]).toMatchObject({ to: PHONE });
    expect(bodies[1]).not.toHaveProperty('recipient');
  });

  it('sendTemplate and sendImageId use the same recipient rule', async () => {
    const { bodies } = captureFetch();
    await sendTemplate(BSUID, 'tpl', 'es', ['Ana']);
    await sendImageId(BSUID, 'media-1', 'caption');
    expect(bodies[0]).toMatchObject({ recipient: BSUID, type: 'template' });
    expect(bodies[1]).toMatchObject({ recipient: BSUID, type: 'image' });
  });
});
