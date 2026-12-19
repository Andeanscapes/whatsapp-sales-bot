import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';

let repos: Repositories;
let db: Database.Database;

function seedCustomer(phone: string, messageId: string): void {
  repos.conversation.upsert(phone, { lead_score: 50 });
  repos.message.addMessage({
    whatsapp_message_id: messageId,
    customer_phone: phone,
    direction: 'inbound',
    message_type: 'text',
    body: 'Hola',
    created_at: new Date().toISOString(),
    raw_json: null,
  });
  repos.dedupe.markProcessed(messageId);
  repos.aiUsage.recordUsage({ phone, model: 'deepseek', promptTokens: 100, completionTokens: 50, cachedTokens: 0, estimatedCost: 0.001, purpose: 'reply', success: true });
  repos.ownerAlert.insert(phone, 'telegram', 90, 'hot', 'body');
  repos.mediaSend.recordSend(phone, 'media-1');
  repos.outboundMedia.record({
    customer_phone: phone,
    media_url: 'https://cdn.andeanscapes.com/x.jpg',
    media_id: 'media-1',
    carried_reply: 0,
    flow: 'reply',
    sent_at: new Date().toISOString(),
  });
  repos.paymentReservation.createPending({
    externalReference: `ref-${phone}`,
    customerPhone: phone,
    expectedAmountCop: 100000,
    planId: 'core_2d1n_chivor',
    date: '2026-12-01',
    people: 2,
    transportNeed: null,
    depositPercent: 50,
    availabilityConfirmedAt: new Date().toISOString(),
  });
  repos.bridgeSession.open(`chat-${phone}`, phone);
  repos.followupConsent.grantConsent(phone, 'test');
  repos.followupConsentGrant.record({
    customer_phone: phone,
    decision: 'grant',
    decided_at: new Date().toISOString(),
    source: 'operator_grant',
  });
  repos.followupSubscription.ensureExists(phone);
  repos.followupSubscription.markAsked(phone, `${messageId}.ask`);
  repos.followupSubscription.affirm(phone, `${messageId}.yes`, 'test');
  repos.followupEvent.claim(phone, '2026-08-12T00:00:00.000Z', 3, 10);
  repos.followupSubscriptionEvent.claim(phone, 'recurring', 'r1', 3, 10);
  repos.identityAlias.record(`CO.${phone}`, phone);
  repos.webhookQuarantine.insert({ sender: phone, reason: 'unparsable_message', fields: null, rawJson: '{}' });
  repos.metaConversionEvents.claim(phone, 'QualifiedLead', null);
  repos.llm.createAssignment({
    experimentId: 'sales-test', customerPhone: phone, assignedModel: 'luna', assignedProvider: 'openai',
    bucket: 42, source: 'experiment', configFingerprint: 'abc',
  });
  repos.ownerAlertOutbox.enqueue({ phone, alertType: 'reservation_handoff', score: 90, body: 'alert', error: 'timeout', nextAttemptAt: new Date().toISOString() });
}

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
});

describe('CustomerDataRepository.deleteCustomer', () => {
  it('removes all rows for the target phone across every table', () => {
    const phone = '573001112233';
    seedCustomer(phone, 'wamid.AAA');

    const result = repos.customerData.deleteCustomer(phone);

    expect(result).toEqual({
      conversations: 1,
      messages: 1,
      processedMessages: 1,
      aiUsage: 1,
      ownerAlerts: 1,
      mediaSends: 1,
      outboundMedia: 1,
      paymentReservations: 1,
      bridgeSessions: 1,
      followupConsent: 1,
      followupConsentGrants: 1,
      followupEvents: 1,
      followupSubscriptions: 1,
      followupSubscriptionEvents: 1,
      identityAliases: 1,
      quarantinedItems: 1,
      metaConversionEvents: 1,
      llmExperimentAssignments: 1,
      ownerAlertOutbox: 1,
    });

    expect(repos.conversation.getByPhone(phone)).toBeUndefined();
    expect(repos.outboundMedia.listByPhone(phone)).toEqual([]);
    expect(repos.dedupe.isProcessed('wamid.AAA')).toBe(false);
    expect(repos.bridgeSession.getByCustomer(phone)).toBeNull();
    expect(repos.followupConsentGrant.listByPhone(phone)).toEqual([]);
    expect(repos.llm.getLatestAssignment(phone)).toBeNull();
  });

  it('does not touch an unrelated customer', () => {
    const target = '573001112233';
    const other = '573009998877';
    seedCustomer(target, 'wamid.TARGET');
    seedCustomer(other, 'wamid.OTHER');

    repos.customerData.deleteCustomer(target);

    expect(repos.conversation.getByPhone(other)).toBeDefined();
    expect(repos.dedupe.isProcessed('wamid.OTHER')).toBe(true);
    expect(repos.bridgeSession.getByCustomer(other)).not.toBeNull();
    expect(repos.identityAlias.getPhone(`CO.${other}`)).toBe(other);
    expect(repos.webhookQuarantine.countPending()).toBe(1);
    expect(repos.llm.getLatestAssignment(other)?.assignedModel).toBe('luna');
  });

  it('returns zero counts for an unknown phone', () => {
    const result = repos.customerData.deleteCustomer('570000000000');
    expect(result).toEqual({
      conversations: 0,
      messages: 0,
      processedMessages: 0,
      aiUsage: 0,
      ownerAlerts: 0,
      mediaSends: 0,
      outboundMedia: 0,
      paymentReservations: 0,
      bridgeSessions: 0,
      followupConsent: 0,
      followupConsentGrants: 0,
      followupEvents: 0,
      followupSubscriptions: 0,
      followupSubscriptionEvents: 0,
      identityAliases: 0,
      quarantinedItems: 0,
      metaConversionEvents: 0,
      llmExperimentAssignments: 0,
      ownerAlertOutbox: 0,
    });
  });
});
