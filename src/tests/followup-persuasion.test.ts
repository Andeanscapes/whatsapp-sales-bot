import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { loadSkills, getSkills } from '../services/skill-loader.js';

const { mockSendImageUrlWithId, mockSendTextWithId, mockSelectFollowupImages } = vi.hoisted(() => ({
  mockSendImageUrlWithId: vi.fn<(...args: unknown[]) => Promise<{ whatsappMessageId: string }>>(),
  mockSendTextWithId: vi.fn<(...args: unknown[]) => Promise<{ whatsappMessageId: string }>>(),
  mockSelectFollowupImages: vi.fn<(...args: unknown[]) => unknown[]>(),
}));

vi.mock('../services/whatsapp-client.js', () => ({
  sendTemplate: vi.fn(() => Promise.resolve({ whatsappMessageId: 'wamid.OK' })),
  sendTextWithId: mockSendTextWithId,
  sendImageUrlWithId: mockSendImageUrlWithId,
  MAX_IMAGE_CAPTION_CHARS: 1024,
  WhatsAppSendError: class WhatsAppSendError extends Error {
    constructor(message: string, readonly deliveryUncertain: boolean, readonly retryable = false) {
      super(message);
      this.name = 'WhatsAppSendError';
    }
  },
}));

vi.mock('../services/contextual-media.js', () => ({
  selectThemedImage: vi.fn(() => null),
  selectFollowupImages: mockSelectFollowupImages,
}));

import { canPersuade, runAllFollowupCycles, runPersuasionCycle, persuasionPhotoSlots } from '../services/followup-service.js';
import { validatePersuasionCaptions } from '../services/followup-persuasion.js';
import { offersPlanPhotos } from '../services/followup-consent.js';
import { bogotaDayWindow, buildFollowupDigest } from '../services/followup-digest.js';
import { buildSystemPrompt } from '../services/deepseek-client.js';
import { getActiveExperience, getPlans } from '../services/product-registry.js';
import { env } from '../config/env.js';
import { WhatsAppSendError } from '../services/whatsapp-client.js';
import { llmClient } from '../services/response-engine.js';
import type { LlmResult } from '../services/llm/llm-client.js';

const PHONE = '573004447788';
const PLAN = 'core_2d1n_chivor';
const THEMES = ['mine', 'hotel'];
const SAMPLE = [
  'Llegar a la mina por tu cuenta es todo un reto: desde el pueblo vamos en 4x4 por la montaña y no tienes que coordinar nada.',
  'Después de la jornada descansas en la hacienda, con baño privado, agua caliente y vista a las montañas.',
  'Las comidas del plan ya van incluidas, así que no tienes que buscar dónde comer en el camino.',
  'Y lo mejor: entras a una mina real con mineros locales, con guía y equipo de seguridad. ¿Qué te falta para animarte?',
];
const CAPTIONS = [SAMPLE[0], `${SAMPLE[1]} ¿Qué te falta para animarte?`];
const DRAFT = CAPTIONS.join('\n\n');

let db: Database.Database;
let repos: Repositories;

function draft(reply: string): LlmResult {
  return {
    turn: {
      reply,
      sales_phase: 'pricing', action: 'answer', img: false,
      collected_fields: { name: null, plan: null, people: null, date: null, transport_need: null, pet: null },
      lead: { intent: 'curious', buying_signals: [], blockers: [], score_delta: 0, confidence: 1 },
    },
    tokens: { prompt: 10, completion: 10 },
  };
}

function seedQuotedSilentLead(options: { repliedAfterQuote?: boolean; language?: string; agoMs?: number; unasked?: boolean } = {}): void {
  const base = options.agoMs ?? 0;
  const at = (msAgo: number) => new Date(Date.now() - base - msAgo).toISOString();
  repos.conversation.upsert(PHONE, {
    language: options.language ?? 'es', collected_plan: PLAN, collected_people: 2, price_given_at: at(30_000),
  });
  repos.message.addMessage({ customer_phone: PHONE, direction: 'inbound', message_type: 'text', body: 'cuanto vale para 2', created_at: at(60_000) });
  repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'cotizacion', created_at: at(30_000), quoted_plan_id: PLAN });
  if (!options.unasked) {
    repos.followupSubscription.ensureExists(PHONE);
    repos.followupSubscription.markAsked(PHONE, 'wamid.ask');
    repos.followupSubscription.affirm(PHONE, 'wamid.yes', 'customer_reply');
    // Consent given before this quote.
    db.prepare("UPDATE followup_subscriptions SET activated_at = datetime('now', '-1 hour')").run();
  }
  if (options.repliedAfterQuote) {
    repos.message.addMessage({ customer_phone: PHONE, direction: 'inbound', message_type: 'text', body: 'ok', created_at: at(20_000) });
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'listo', created_at: at(10_000) });
  }
}

const event = () => repos.followupSubscriptionEvent.listByPhone(PHONE).find(row => row.event_kind === 'persuasion') ?? null;

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  loadSkills();
  let sent = 0;
  mockSendImageUrlWithId.mockReset();
  mockSendImageUrlWithId.mockImplementation(() => Promise.resolve({ whatsappMessageId: `wamid.P${++sent}` }));
  mockSendTextWithId.mockReset();
  mockSendTextWithId.mockResolvedValue({ whatsappMessageId: 'wamid.TEXT' });
  mockSelectFollowupImages.mockReset();
  mockSelectFollowupImages.mockReturnValue(THEMES.map((type, index) => ({
    url: `https://media.example.com/chivor/${type}/${index}.jpg`, type, siteId: 'chivor',
  })));
  vi.spyOn(env, 'AI_ENABLED', 'get').mockReturnValue(true);
  vi.spyOn(env, 'SEND_IMAGES_ENABLED', 'get').mockReturnValue(true);
  vi.spyOn(env, 'MAX_GALLERY_IMAGES_PER_SEND', 'get').mockReturnValue(5);
  vi.spyOn(env, 'FOLLOWUP_PERSUASION_HOURS_AFTER_INBOUND', 'get').mockReturnValue(1);
  vi.spyOn(env, 'FOLLOWUP_PERSUASION_ENABLED', 'get').mockReturnValue(true);
  vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(false);
  vi.spyOn(env, 'FOLLOWUP_DEV_PERSUASION_SECONDS', 'get').mockReturnValue(1);
  vi.spyOn(env, 'FOLLOWUP_PERSUASION_IMAGE_TYPES', 'get').mockReturnValue(THEMES.join(','));
  vi.spyOn(env, 'FOLLOWUP_DEV_ALLOWLIST_PHONES', 'get').mockReturnValue('');
  vi.spyOn(env, 'FOLLOWUP_MAX_ATTEMPTS', 'get').mockReturnValue(3);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('validatePersuasionCaptions', () => {
  const CAPTIONS = SAMPLE;
  const DRAFT = SAMPLE.join('\n\n');
  it('splits one caption per photo', () => {
    expect(validatePersuasionCaptions(DRAFT, 4)).toEqual({ ok: true, captions: CAPTIONS });
  });

  it.each([
    ['caption_count', CAPTIONS.slice(0, 3).join('\n\n'), 4],
    ['contains_amount', DRAFT.replace('Las comidas', 'Por $950.000 las comidas'), 4],
    ['question_shape', DRAFT.replace('montañas.', 'montañas, ¿te imaginas?'), 4],
    ['question_shape', DRAFT.replace('¿Qué te falta para animarte?', 'Te espero.'), 4],
    ['residual_marker', `${DRAFT}\n[[FOTOS:mine]]`, 4],
    ['internal_echo', DRAFT.replace('Y lo mejor', 'SYSTEM_EVENT lo mejor'), 4],
  ])('rejects %s', (reason, reply, count) => {
    expect(validatePersuasionCaptions(reply, count)).toEqual({ ok: false, reason });
  });
});

describe('persuasionPhotoSlots', () => {
  it('keeps lodging photos for a plan with a night and swaps them on a day plan', () => {
    const plans = getPlans(getActiveExperience(getSkills())!);
    const overnight = plans.find(plan => plan.id === PLAN)!;
    expect(persuasionPhotoSlots(overnight)).toEqual(THEMES);
    const dayPlan = { ...overnight, duration: '1D/0N', galleryTheme: 'mine' };
    expect(persuasionPhotoSlots(dayPlan)).toEqual(['mine', 'mine']);
  });
});

describe('runPersuasionCycle', () => {
  it('requires branded permission for future plan photos in either language', () => {
    const brand = getSkills().andeanScapes.business.name;
    expect(offersPlanPhotos(`${brand}. ¿Te puedo enviar fotos de los planes más adelante?`, brand)).toBe(true);
    expect(offersPlanPhotos(`${brand}. Can I send you tour photos later?`, brand)).toBe(true);
    expect(offersPlanPhotos(`${brand}. Can I send you news later?`, brand)).toBe(false);
    expect(offersPlanPhotos(`Si te sirve, ¿te escribo más adelante con novedades y fotos de los planes de ${brand}?`, brand)).toBe(true);
    expect(offersPlanPhotos(`Te dejo fotos de los planes de ${brand}. ¿Te escribo más adelante?`, brand)).toBe(false);
    expect(offersPlanPhotos(`${brand}. ¿Te escribo más adelante, sin fotos de los planes?`, brand)).toBe(false);
    expect(offersPlanPhotos('¿Te puedo enviar fotos de los planes más adelante?', brand)).toBe(false);
  });

  it('sends after a silent quote, before the consent ask is due', async () => {
    seedQuotedSilentLead({ unasked: true });
    vi.spyOn(env, 'ALLOW_FOLLOWUP_TEMPLATE', 'get').mockReturnValue(false);
    vi.spyOn(env, 'FOLLOWUP_RECURRING_ENABLED', 'get').mockReturnValue(false);
    vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(true);
    vi.spyOn(env, 'FOLLOWUP_DEV_CONSENT_SECONDS', 'get').mockReturnValue(120);
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    await runAllFollowupCycles(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(2);
    expect(mockSendTextWithId).not.toHaveBeenCalled();
  });

  it('uses the Meta timestamp even when the webhook was processed recently', async () => {
    seedQuotedSilentLead();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    db.prepare("UPDATE messages SET meta_sent_at = ? WHERE direction = 'inbound'").run(yesterday);
    expect(repos.message.getServiceWindowAnchor(PHONE)).toBe(yesterday);
    const complete = vi.spyOn(llmClient, 'complete');
    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();
  });

  it('agrees with the digest and ignores the consent-ask timer for consented leads', async () => {
    seedQuotedSilentLead();
    vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(true);
    vi.spyOn(env, 'FOLLOWUP_DEV_CONSENT_SECONDS', 'get').mockReturnValue(5);
    const photos = () => buildFollowupDigest(repos, bogotaDayWindow(new Date())).scheduled.filter(item => item.path === 'persuasion');
    expect(photos()).toHaveLength(1);
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['active consent', () => {}, true],
    ['not asked yet', () => db.prepare('DELETE FROM followup_subscriptions').run(), true],
    ['ask pending', () => db.prepare("UPDATE followup_subscriptions SET status = 'pending'").run(), false],
    ['declined', () => db.prepare("UPDATE followup_subscriptions SET status = 'declined'").run(), false],
    ['revoked', () => repos.followupSubscription.revoke(PHONE, 'operator'), false],
    ['decline on record', () => repos.followupConsentGrant.record({ customer_phone: PHONE, decision: 'decline', decided_at: new Date().toISOString(), source: 'customer_reply' }), false],
  ])('keeps SQL and canPersuade in agreement: %s', (_name, mutate, expected) => {
    seedQuotedSilentLead();
    mutate();
    expect(canPersuade(repos, PHONE)).toBe(expected);
    const rows = repos.conversation.listPersuasionCandidates({
      allowlist: [], maxAttempts: 3, limit: 10,
      silentSinceIso: new Date().toISOString(),
      windowExpiryIso: new Date(Date.now() - 86_400_000).toISOString(),
      cooldownSinceIso: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    });
    expect(rows.length > 0).toBe(expected);
  });

  it('does not send after a consent yes that followed the quote', async () => {
    seedQuotedSilentLead({ unasked: true });
    const at = (ms: number) => new Date(Date.now() - ms).toISOString();
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'ask', created_at: at(20_000), whatsapp_message_id: 'wamid.ask2' });
    repos.message.addMessage({ customer_phone: PHONE, direction: 'inbound', message_type: 'text', body: 'Ok', created_at: at(10_000), whatsapp_message_id: 'wamid.yes2' });
    repos.followupSubscription.ensureExists(PHONE);
    repos.followupSubscription.markAsked(PHONE, 'wamid.ask2');
    repos.followupSubscription.affirm(PHONE, 'wamid.yes2', 'customer_reply');
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'ack', created_at: at(9_000) });
    const complete = vi.spyOn(llmClient, 'complete');
    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();
  });

  it('starts silence at the accepted quote, not at the inbound', async () => {
    seedQuotedSilentLead();
    vi.spyOn(env, 'FOLLOWUP_DEV_PERSUASION_SECONDS', 'get').mockReturnValue(45);
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not mistake an unrelated outbound after a failed quote for confirmation', async () => {
    seedQuotedSilentLead();
    db.prepare('UPDATE messages SET quoted_plan_id = NULL').run();
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();
  });

  it('honors revocation while drafting', async () => {
    seedQuotedSilentLead();
    vi.spyOn(llmClient, 'complete').mockImplementationOnce(async () => {
      repos.followupSubscription.ensureExists(PHONE);
      repos.followupSubscription.revoke(PHONE, 'operator');
      return draft(DRAFT);
    });
    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).not.toHaveBeenCalled();
  });

  it.each(['pause', 'booking', 'handoff', 'expiry'])('stops after photo one on %s', async change => {
    seedQuotedSilentLead();
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    mockSendImageUrlWithId.mockImplementationOnce(async () => {
      if (change === 'pause') repos.setPaused(true);
      if (change === 'booking') repos.conversation.upsert(PHONE, { converted_at: new Date().toISOString() });
      if (change === 'handoff') repos.conversation.setMode(PHONE, 'human_pending');
      if (change === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
      return { whatsappMessageId: 'wamid.first' };
    });
    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(1);
    expect(event()?.status).toBe('accepted');
  });

  it('limits the draft and delivery to remaining hourly capacity', async () => {
    seedQuotedSilentLead();
    vi.spyOn(env, 'MAX_GALLERY_IMAGES_PER_CUSTOMER_PER_HOUR', 'get').mockReturnValue(1);
    mockSelectFollowupImages.mockReturnValue([{ type: 'mine', url: 'https://media.example.com/mine.jpg' }]);
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(CAPTIONS[1]));
    await runPersuasionCycle(repos);
    expect(mockSelectFollowupImages.mock.calls[0][3]).toEqual(['mine']);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(1);
  });

  it('skips exhausted budgets before generating', async () => {
    seedQuotedSilentLead();
    vi.spyOn(env, 'MAX_GALLERY_IMAGES_PER_CUSTOMER_PER_DAY', 'get').mockReturnValue(0);
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();
  });

  it('sends each photo with its own caption, once per quote', async () => {
    seedQuotedSilentLead();
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));

    await runPersuasionCycle(repos);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(mockSendImageUrlWithId.mock.calls.map(call => call[2])).toEqual(CAPTIONS);
    expect(mockSendImageUrlWithId.mock.calls.map(call => call[1])).toEqual(
      THEMES.map((type, index) => `https://media.example.com/chivor/${type}/${index}.jpg`),
    );
    expect(event()?.status).toBe('accepted');
    const rows = repos.message.getRecentMessages(PHONE, 10).slice(-2);
    expect(rows.map(row => row.content)).toEqual(CAPTIONS);
    expect(new Set(db.prepare('SELECT llm_usage_id FROM messages WHERE body IN (?, ?)').all(...CAPTIONS).map(row => JSON.stringify(row))).size).toBe(1);

    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(2);
  });

  it('builds the persuasion prompt with the photo order and no sales cue', async () => {
    seedQuotedSilentLead();
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));

    await runPersuasionCycle(repos);

    const prompt = complete.mock.calls[0][0].systemPrompt;
    expect(prompt).toContain('ESTADO DE TURNO: SEGUIMIENTO-PERSUASIVO.');
    expect(prompt).toContain('FOTOS EN ORDEN: 1=mine, 2=hotel.');
    expect(prompt).not.toContain('QUOTE LOCK:');
  });

  it('skips a lead who answered after the quote', async () => {
    seedQuotedSilentLead({ repliedAfterQuote: true });
    const complete = vi.spyOn(llmClient, 'complete');

    await runPersuasionCycle(repos);

    expect(complete).not.toHaveBeenCalled();
    expect(mockSendImageUrlWithId).not.toHaveBeenCalled();
  });

  it('skips a lead with a consent ask waiting for an answer', async () => {
    seedQuotedSilentLead({ unasked: true });
    repos.followupSubscription.ensureExists(PHONE);
    repos.followupSubscription.markAsked(PHONE, 'wamid.ASK');
    const complete = vi.spyOn(llmClient, 'complete');

    await runPersuasionCycle(repos);

    expect(complete).not.toHaveBeenCalled();
  });

  it('discards an invalid draft without sending or repairing it', async () => {
    seedQuotedSilentLead();
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(CAPTIONS[1]));

    await runPersuasionCycle(repos);

    expect(mockSendImageUrlWithId).not.toHaveBeenCalled();
    expect(event()?.status).toBe('failed');
    expect(event()?.error_reason).toBe('draft_caption_count');
  });

  it('stops the remaining photos when the customer writes mid-sequence', async () => {
    seedQuotedSilentLead();
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    mockSendImageUrlWithId.mockImplementationOnce(() => {
      repos.message.addMessage({ customer_phone: PHONE, direction: 'inbound', message_type: 'text', body: 'hola', created_at: new Date().toISOString() });
      return Promise.resolve({ whatsappMessageId: 'wamid.P1' });
    });

    await runPersuasionCycle(repos);

    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(1);
    expect(event()?.status).toBe('accepted');
  });

  it('writes English captions for an English lead', async () => {
    seedQuotedSilentLead({ language: 'en' });
    const english = [
      'Getting to the mine on your own is a real challenge: from town we ride a 4x4 up the mountain for you.',
      'You rest at the hacienda with mountain views. What would help you decide?',
    ];
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(english.join('\n\n')));

    await runPersuasionCycle(repos);

    expect(complete.mock.calls[0][0].lang).toBe('en');
    expect(mockSendImageUrlWithId.mock.calls.map(call => call[2])).toEqual(english);
  });

  it('waits for the send hours when the dev accelerator is off', async () => {
    vi.spyOn(env, 'FOLLOWUP_DEV_PERSUASION_SECONDS', 'get').mockReturnValue(0);
    vi.spyOn(env, 'FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA', 'get').mockReturnValue(24);
    vi.spyOn(env, 'FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA', 'get').mockReturnValue(24);
    seedQuotedSilentLead({ agoMs: 2 * 3_600_000 });
    const complete = vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));

    await runPersuasionCycle(repos);
    expect(complete).not.toHaveBeenCalled();

    vi.spyOn(env, 'FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA', 'get').mockReturnValue(0);
    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(2);
  });

  it('leaves the photos out when the consent ask is too close', async () => {
    vi.spyOn(env, 'ALLOW_FOLLOWUP_TEMPLATE', 'get').mockReturnValue(false);
    vi.spyOn(env, 'FOLLOWUP_RECURRING_ENABLED', 'get').mockReturnValue(false);
    vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(true);
    vi.spyOn(env, 'FOLLOWUP_DEV_CONSENT_SECONDS', 'get').mockReturnValue(1);
    seedQuotedSilentLead({ unasked: true });
    vi.spyOn(llmClient, 'complete')
      .mockResolvedValueOnce(draft('Te escribo por acá cuando salga la fecha que te sirve. ¿Te puedo escribir más adelante?\n[[FOLLOWUP_CONSENT]]'));

    await runAllFollowupCycles(repos);

    expect(mockSendImageUrlWithId).not.toHaveBeenCalled();
    expect(mockSendTextWithId).toHaveBeenCalledTimes(1);
  });

  it('retries a definite first-photo failure but never an uncertain one', async () => {
    seedQuotedSilentLead();
    vi.spyOn(llmClient, 'complete').mockResolvedValue(draft(DRAFT));
    mockSendImageUrlWithId.mockRejectedValueOnce(new WhatsAppSendError('http_400', false));

    await runPersuasionCycle(repos);
    expect(event()?.status).toBe('failed');

    mockSendImageUrlWithId.mockRejectedValueOnce(new WhatsAppSendError('timeout', true));
    await runPersuasionCycle(repos);
    expect(event()?.status).toBe('uncertain');
    expect(repos.outboundMedia.listByPhone(PHONE)).toHaveLength(1);

    await runPersuasionCycle(repos);
    expect(mockSendImageUrlWithId).toHaveBeenCalledTimes(2);
  });

  it('gives a re-quote inside the cooldown no second persuasion', async () => {
    const previous = repos.followupSubscriptionEvent.claim(PHONE, 'persuasion', 'q:older-quote', 3, 10);
    repos.followupSubscriptionEvent.markAccepted(previous!, 'wamid.OLD');
    seedQuotedSilentLead();
    const complete = vi.spyOn(llmClient, 'complete');

    await runPersuasionCycle(repos);

    expect(complete).not.toHaveBeenCalled();
  });

  it('is off unless its own switch is on', async () => {
    vi.spyOn(env, 'FOLLOWUP_PERSUASION_ENABLED', 'get').mockReturnValue(false);
    vi.spyOn(env, 'FOLLOWUP_CONSENT_ASK_ENABLED', 'get').mockReturnValue(true);
    seedQuotedSilentLead();
    const complete = vi.spyOn(llmClient, 'complete');

    await runPersuasionCycle(repos);

    expect(complete).not.toHaveBeenCalled();
  });
});

describe('persuasion prompt mode', () => {
  it('suppresses quote cues and keeps the caption contract', () => {
    const prompt = buildSystemPrompt({
      skills: getSkills(),
      lang: 'es',
      collectedFields: { plan: PLAN, personas: 2 },
      proactiveMode: 'persuasion',
      persuasionPhotoThemes: ['mine', 'hotel'],
      priceGiven: true,
    });
    expect(prompt).toContain('Escribe exactamente 2 párrafos');
    expect(prompt).toContain('§SEGUIMIENTO-PERSUASIVO');
  });
});
