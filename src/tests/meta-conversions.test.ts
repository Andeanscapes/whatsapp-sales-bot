import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { env, envSchema } from '../config/env.js';
import { loadSkills, getSkills } from '../services/skill-loader.js';
import { getActiveExperience } from '../services/product-registry.js';
import { calculatePriceQuote } from '../services/pricing-calculator.js';
import { ADDON_ID_ARRIVAL_NIGHT } from '../services/dynamic-data-service.js';
import {
  buildMetaConversionPayload,
  campaignClickId,
  isCommercialQualifiedLead,
  reportPurchase,
  reportQualifiedLead,
} from '../services/meta-conversions.js';

const CLICK_ID = 'ARAkLkA8rmlFeiCktEJQ-QTwRiyYHAFDLMNDBH0CD3qpjd0HR4irJ6LEkR7JwFF4XvnO2E4Nx0';
const PHONE = '573009900301';

let db: Database.Database;
let repos: Repositories;
let fetchMock: ReturnType<typeof vi.fn>;
const saved = {
  enabled: env.META_CAPI_ENABLED,
  token: env.META_CAPI_ACCESS_TOKEN,
  dataset: env.META_CAPI_DATASET_ID,
  testCode: env.META_CAPI_TEST_EVENT_CODE,
  threshold: env.BRIDGE_SCORE_THRESHOLD,
};

function okResponse(): Response {
  return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
}

function rows(): Array<{ event_name: string; status: string; skip_reason: string | null; value_cop: number | null; event_id: string }> {
  return db.prepare('SELECT event_name, status, skip_reason, value_cop, event_id FROM meta_conversion_events ORDER BY id').all() as never;
}

function sentBody(call = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit;
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

beforeEach(() => {
  loadSkills();
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  env.META_CAPI_ENABLED = true;
  env.META_CAPI_ACCESS_TOKEN = 'capi-test-token';
  env.META_CAPI_DATASET_ID = '1234567890';
  env.META_CAPI_TEST_EVENT_CODE = '';
  env.BRIDGE_SCORE_THRESHOLD = 75;
  fetchMock = vi.fn(() => Promise.resolve(okResponse()));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  env.META_CAPI_ENABLED = saved.enabled;
  env.META_CAPI_ACCESS_TOKEN = saved.token;
  env.META_CAPI_DATASET_ID = saved.dataset;
  env.META_CAPI_TEST_EVENT_CODE = saved.testCode;
  env.BRIDGE_SCORE_THRESHOLD = saved.threshold;
  db.close();
});

function campaignLead(phone = PHONE): void {
  repos.conversation.upsert(phone, { ad_referral_json: JSON.stringify({ ctwa_clid: CLICK_ID, source_type: 'ad' }) });
}

describe('isCommercialQualifiedLead', () => {
  it('accepts only sales handoffs at or above the bridge threshold', () => {
    expect(isCommercialQualifiedLead('hot_lead', 75)).toBe(true);
    expect(isCommercialQualifiedLead('reservation_handoff', 90)).toBe(true);
    expect(isCommercialQualifiedLead('hot_lead', 74)).toBe(false);
  });

  it.each([
    'call_requested', 'organizer_contact', 'large_group', 'quote_mismatch_blocked', 'media_marker_unhonoured',
    'unsafe_reservation_blocked', 'policy_violation_blocked', 'dynamic_pricing_unavailable',
    'child_under_minimum_age', 'decline_review', 'limit_loop',
  ])('never reports the ops or unexpected-question alert %s', (alertType) => {
    expect(isCommercialQualifiedLead(alertType, 100)).toBe(false);
  });

  it('never reports an alert with no type', () => {
    expect(isCommercialQualifiedLead(undefined, 100)).toBe(false);
  });
});

describe('campaignClickId', () => {
  it('reads the stored click id and ignores organic or malformed referrals', () => {
    expect(campaignClickId(JSON.stringify({ ctwa_clid: CLICK_ID }))).toBe(CLICK_ID);
    expect(campaignClickId(JSON.stringify({ source_type: 'ad' }))).toBeNull();
    expect(campaignClickId(JSON.stringify({ ctwa_clid: '  ' }))).toBeNull();
    expect(campaignClickId('not json')).toBeNull();
    expect(campaignClickId(null)).toBeNull();
  });
});

describe('buildMetaConversionPayload', () => {
  it('uses the business-messaging shape with the click id unhashed', () => {
    const payload = buildMetaConversionPayload({ eventName: 'Purchase', eventId: 'evt-1', eventTime: 1700000000, clickId: CLICK_ID, valueCop: 950000 });
    expect(payload).toEqual({
      data: [{
        event_name: 'Purchase',
        event_time: 1700000000,
        event_id: 'evt-1',
        action_source: 'business_messaging',
        messaging_channel: 'whatsapp',
        user_data: { whatsapp_business_account_id: env.WHATSAPP_BUSINESS_ACCOUNT_ID, ctwa_clid: CLICK_ID },
        custom_data: { currency: 'COP', value: 950000 },
      }],
    });
  });

  it('adds the test event code only when configured', () => {
    env.META_CAPI_TEST_EVENT_CODE = 'TEST123';
    const payload = buildMetaConversionPayload({ eventName: 'QualifiedLead', eventId: 'evt-2', eventTime: 1, clickId: CLICK_ID, valueCop: null });
    expect(payload.test_event_code).toBe('TEST123');
    expect(JSON.stringify(payload)).not.toContain('custom_data');
  });
});

describe('reportQualifiedLead', () => {
  it('sends one event for a campaign lead, to the dataset, with a bearer token and no customer identifier', async () => {
    campaignLead();
    await reportQualifiedLead(repos, PHONE);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://graph.facebook.com/${env.WHATSAPP_GRAPH_API_VERSION}/1234567890/events`);
    expect(url).not.toContain('capi-test-token');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer capi-test-token');
    const body = JSON.stringify(sentBody());
    expect(body).toContain(CLICK_ID);
    expect(body).not.toContain(PHONE);
    expect(rows()).toEqual([expect.objectContaining({ event_name: 'QualifiedLead', status: 'sent' })]);
    expect(rows()[0]?.event_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reports a customer once, even when they are hot again later', async () => {
    campaignLead();
    await reportQualifiedLead(repos, PHONE);
    await reportQualifiedLead(repos, PHONE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips an organic lead with no click id and sends nothing', async () => {
    repos.conversation.upsert(PHONE, { lead_score: 90 });
    await reportQualifiedLead(repos, PHONE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ status: 'skipped', skip_reason: 'no_click_id' })]);
  });

  it('does nothing at all when disabled', async () => {
    env.META_CAPI_ENABLED = false;
    campaignLead();
    await reportQualifiedLead(repos, PHONE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it('never throws on an HTTP error, records the failure and retries on the next trigger', async () => {
    campaignLead();
    fetchMock.mockResolvedValueOnce(new Response('{"error":{}}', { status: 500 }));
    await expect(reportQualifiedLead(repos, PHONE)).resolves.toBeUndefined();
    expect(rows()).toEqual([expect.objectContaining({ status: 'failed' })]);

    await reportQualifiedLead(repos, PHONE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual([expect.objectContaining({ status: 'sent' })]);
  });

  it('never throws on a network error or an unexpected response', async () => {
    campaignLead();
    fetchMock.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await expect(reportQualifiedLead(repos, PHONE)).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    await expect(reportQualifiedLead(repos, PHONE)).resolves.toBeUndefined();
    expect(rows()).toEqual([expect.objectContaining({ status: 'failed' })]);
  });
});

describe('reportPurchase', () => {
  function bookedCampaignLead(addonIds: string[] = []): number {
    campaignLead();
    repos.conversation.upsert(PHONE, { collected_plan: 'core_2d1n_chivor', collected_people: 2 });
    if (addonIds.length > 0) repos.conversation.setAcceptedAddonIds(PHONE, addonIds);
    const quote = calculatePriceQuote(getActiveExperience(getSkills()), { planId: 'core_2d1n_chivor', people: 2, addonIds });
    const expected = quote?.totalWithAddons ?? quote?.total;
    if (expected == null) throw new Error('fixture plan has no price');
    return expected;
  }

  it('sends the stored plan total from the calculator', async () => {
    const expected = bookedCampaignLead();
    await reportPurchase(repos, PHONE);
    const event = (sentBody().data as Array<Record<string, unknown>>)[0];
    expect(event?.event_name).toBe('Purchase');
    expect(event?.custom_data).toEqual({ currency: 'COP', value: expected });
    expect(rows()).toEqual([expect.objectContaining({ event_name: 'Purchase', status: 'sent', value_cop: expected })]);
  });

  it('includes an accepted add-on in the value', async () => {
    const planOnly = calculatePriceQuote(getActiveExperience(getSkills()), { planId: 'core_2d1n_chivor', people: 2 })?.total ?? 0;
    const expected = bookedCampaignLead([ADDON_ID_ARRIVAL_NIGHT]);
    expect(expected).toBeGreaterThan(planOnly);
    await reportPurchase(repos, PHONE);
    expect(((sentBody().data as Array<Record<string, unknown>>)[0])?.custom_data).toEqual({ currency: 'COP', value: expected });
  });

  it('skips a booking whose plan value cannot be computed', async () => {
    campaignLead();
    await reportPurchase(repos, PHONE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ event_name: 'Purchase', status: 'skipped', skip_reason: 'no_plan_value' })]);
  });

  it('is independent from the qualified-lead event', async () => {
    bookedCampaignLead();
    await reportQualifiedLead(repos, PHONE);
    await reportPurchase(repos, PHONE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rows().map(row => row.event_name)).toEqual(['QualifiedLead', 'Purchase']);
  });
});

describe('META_CAPI env', () => {
  it('refuses to start enabled without a token or dataset', () => {
    const result = envSchema.safeParse({ ...process.env, META_CAPI_ENABLED: 'true', META_CAPI_ACCESS_TOKEN: '', META_CAPI_DATASET_ID: '' });
    expect(result.success).toBe(false);
  });

  it('starts disabled by default', () => {
    const result = envSchema.safeParse({ ...process.env, META_CAPI_ENABLED: undefined });
    expect(result.success && result.data.META_CAPI_ENABLED).toBe(false);
  });
});
