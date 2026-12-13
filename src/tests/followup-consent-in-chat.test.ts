import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories } from '../db/repositories/index.js';
import type { Repositories } from '../db/repositories/index.js';
import { classifyPendingConsentReply } from '../services/followup-consent.js';
import { isConsentAskSuperseded } from '../services/response-engine.js';
import { isPostQuoteDeferral, isTargetedNegative } from '../services/reply-guard.js';

const PHONE = '573000000071';
const ASK_ID = 'wamid.inchat1';
const DAY_MS = 24 * 60 * 60_000;

function iso(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString().replace('T', ' ').slice(0, 19);
}

function windows(): { silentSinceIso: string; windowExpiryIso: string } {
  return {
    silentSinceIso: new Date(Date.now() - 23 * 60 * 60_000).toISOString(),
    windowExpiryIso: new Date(Date.now() - DAY_MS).toISOString(),
  };
}

/** A quoted lead that postponed, then got the in-chat ask as our last message. */
function seedInChatAsk(db: Database.Database, repos: Repositories, inboundMsAgo: number): void {
  db.prepare(`
    INSERT INTO conversations (customer_phone, first_seen_at, last_seen_at, collected_plan, collected_people, price_given_at)
    VALUES (?, ?, ?, 'core_2d1n_chivor', 2, ?)
  `).run(PHONE, iso(inboundMsAgo + 600_000), iso(inboundMsAgo), iso(inboundMsAgo + 300_000));
  db.prepare(`INSERT INTO messages (customer_phone, direction, message_type, body, created_at) VALUES (?, 'inbound', 'text', 'lo reviso con mi pareja y te confirmo', ?)`)
    .run(PHONE, iso(inboundMsAgo));
  db.prepare(`INSERT INTO messages (customer_phone, direction, message_type, body, created_at, whatsapp_message_id) VALUES (?, 'outbound', 'text', ?, ?, ?)`)
    .run(PHONE, 'Listo, revisalo con calma. ¿Te puedo escribir por aca mas adelante con novedades de tu salida?', iso(inboundMsAgo - 60_000), ASK_ID);
  repos.followupSubscription.ensureExists(PHONE);
  repos.followupSubscription.markAsked(PHONE, ASK_ID);
}

describe('in-chat consent ask lifecycle', () => {
  let db: Database.Database;
  let repos: Repositories;

  beforeEach(() => {
    db = new Database(':memory:');
    migrate(db);
    repos = createRepositories(db);
  });

  it('a bare "si" right after the in-chat ask is read as consent', () => {
    seedInChatAsk(db, repos, 60_000);
    const subscription = repos.followupSubscription.getByPhone(PHONE);
    expect(subscription?.status).toBe('pending');
    expect(isConsentAskSuperseded(repos, PHONE, subscription)).toBe(false);
    expect(classifyPendingConsentReply('si', false)).toBe('affirm');
    expect(classifyPendingConsentReply('no gracias', false)).toBe('decline');
  });

  it('an ignored in-chat ask is released once, so exactly one 23h ask follows', () => {
    seedInChatAsk(db, repos, 23.5 * 60 * 60_000);

    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(1);
    const released = repos.followupSubscription.getByPhone(PHONE);
    expect(released?.status).toBe('unasked');
    expect(released?.deferred_reask_used).toBe(1);
    expect(released?.consent_session).toBe(2);
    const candidates = repos.conversation.listConsentAskCandidates({ ...windows(), limit: 10 });
    expect(candidates.map(candidate => candidate.customer_phone)).toContain(PHONE);

    // The 23h ask goes out and is ignored too: it stays pending forever.
    const eventId = repos.followupSubscriptionEvent.ensureExists(PHONE, 'consent_ask', 'c2', iso(0));
    repos.followupSubscription.markAsked(PHONE, 'wamid.proactive');
    repos.followupSubscriptionEvent.markAccepted(eventId, 'wamid.proactive');
    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(0);
    expect(repos.followupSubscription.getByPhone(PHONE)?.status).toBe('pending');
  });

  it('is not released before the silence threshold', () => {
    seedInChatAsk(db, repos, 60 * 60_000);
    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(0);
    expect(repos.followupSubscription.getByPhone(PHONE)?.status).toBe('pending');
  });

  it('never releases a proactive ask (silence is not consent)', () => {
    seedInChatAsk(db, repos, 23.5 * 60 * 60_000);
    const eventId = repos.followupSubscriptionEvent.ensureExists(PHONE, 'consent_ask', 'c1', iso(0));
    repos.followupSubscriptionEvent.markAccepted(eventId, ASK_ID);
    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(0);
  });

  it('a recorded "no" is never asked again', () => {
    seedInChatAsk(db, repos, 23.5 * 60 * 60_000);
    repos.followupSubscription.decline(PHONE, 'wamid.no');
    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(0);
    const candidates = repos.conversation.listConsentAskCandidates({ ...windows(), limit: 10 });
    expect(candidates.map(candidate => candidate.customer_phone)).not.toContain(PHONE);
  });

  it('does not release once the 24h window has closed', () => {
    seedInChatAsk(db, repos, 25 * 60 * 60_000);
    expect(repos.followupSubscription.releaseSilentInChatAsks(windows())).toBe(0);
  });
});

describe('post-quote postponement matcher', () => {
  it.each([
    'lo reviso con mi pareja y te confirmo',
    'te confirmo en la tarde',
    'próximamente te informo',
    'te aviso cuando lo hablemos',
    'listo, te escribo mañana',
    "I'll let you know tomorrow",
    'we will confirm later',
  ])('is a postponement: %s', text => {
    expect(isPostQuoteDeferral(text)).toBe(true);
  });

  it.each([
    'te cuento que somos 4 y queremos el 14',
    'Hola, te escribo porque tengo una duda del hospedaje',
    'te confirmo que somos 4',
    'te aviso que llevamos perro',
    "I'll confirm that we are 4",
    'no me interesa, luego te escribo',
  ])('carries content or a decline, not a postponement: %s', text => {
    expect(isPostQuoteDeferral(text)).toBe(false);
  });

  it('a whole-trip decline naming a month is not a preference', () => {
    expect(isTargetedNegative('no gracias, ya no vamos a ir en enero')).toBe(false);
    expect(isTargetedNegative('no gracias, esa fecha no')).toBe(true);
  });
});
