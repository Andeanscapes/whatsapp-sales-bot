import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { env } from '../config/env.js';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import type { LlmClientInput, LlmResult } from '../services/llm/llm-client.js';
import type { LeadAnalysis } from '../services/lead-analyzer.js';
import { getSkills, loadSkills } from '../services/skill-loader.js';
import { getActiveExperience, getPlans, getPublicPaymentFactsForPlan } from '../services/product-registry.js';
import { calculatePriceQuote } from '../services/pricing-calculator.js';
import { findQuoteMismatches } from '../services/quote-guard.js';
import { extractRequestedDayDates } from '../services/date-canonicalizer.js';
import { extractBookingFields, resolveTurnLanguage } from '../services/qualification-engine.js';
import { isPaymentQuestionOnly, isSoftCloseMessage, promisesTeamValidation } from '../services/reply-guard.js';
import { classifyConsentReply, isFollowupOffer, isGreetingOnly } from '../services/followup-consent.js';
import { resetRoutingConfigCache } from '../services/lead-routing.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

// Regressions from the 2.9.0 log audit (2026-12-29). Texts are anonymized.

const { mockComplete, sendText, sendTelegramMessage } = vi.hoisted(() => ({
  mockComplete: vi.fn<(input: LlmClientInput) => Promise<LlmResult | null>>(),
  sendText: vi.fn(async () => ({ messages: [{ id: 'wamid.out' }] })),
  sendTelegramMessage: vi.fn(async () => undefined),
}));

vi.mock('../services/llm/routed-llm-client.js', () => ({
  RoutedLlmClient: vi.fn().mockImplementation(function () {
    return { complete: mockComplete };
  }),
}));
vi.mock('../services/budget-guard.js', () => ({ checkBudget: vi.fn(() => ({ aiAllowed: true })) }));
vi.mock('../services/lead-analyzer.js', () => ({ analyzeLead: vi.fn((): Promise<LeadAnalysis | null> => Promise.resolve(null)) }));
vi.mock('../services/whatsapp-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/whatsapp-client.js')>(),
  sendText,
}));
vi.mock('../services/telegram-bot.js', () => ({
  sendTelegramMessage, sendTelegramVoice: vi.fn(), sendTelegramPhoto: vi.fn(), sendTelegramDocument: vi.fn(), startTelegramBot: vi.fn(),
}));

import { processMessage } from '../services/response-engine.js';
import { drainWebhookQueue, enqueueInboundMessages } from '../routes/whatsapp-webhook.route.js';
import { chatHandler } from '../commands/chat.command.js';
import { returnbotHandler } from '../commands/returnbot.command.js';

const PHONE = '573009990701';
const OTHER = '573009990702';
const OWNER_CHAT = '900';
let repos: Repositories;
let db: Database.Database;
const saved = { chat: env.TELEGRAM_CHAT_ID, routing: env.LEAD_ROUTING_JSON, consent: env.FOLLOWUP_CONSENT_ASK_ENABLED, ownerOnly: env.WEBHOOK_OWNER_ONLY_ENABLED };

beforeEach(() => {
  useAllSitesActive();
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  env.TELEGRAM_CHAT_ID = OWNER_CHAT;
  env.FOLLOWUP_CONSENT_ASK_ENABLED = true;
  env.WEBHOOK_OWNER_ONLY_ENABLED = false;
  resetRoutingConfigCache();
  mockComplete.mockReset();
  sendText.mockClear();
  sendTelegramMessage.mockClear();
});

afterEach(() => {
  env.TELEGRAM_CHAT_ID = saved.chat;
  env.FOLLOWUP_CONSENT_ASK_ENABLED = saved.consent;
  env.WEBHOOK_OWNER_ONLY_ENABLED = saved.ownerOnly;
  resetRoutingConfigCache();
  db.close();
});

function llm(reply: string): LlmResult {
  return {
    turn: {
      reply, sales_phase: 'discovery', action: 'qualify',
      collected_fields: { name: null, plan: null, people: null, date: null, transport_need: null, pet: null },
      lead: { intent: 'curious', buying_signals: [], blockers: [], score_delta: 0, confidence: 0.5 },
      img: false,
    },
    tokens: { prompt: 1, completion: 1 },
  };
}

function runtime(): string {
  return mockComplete.mock.calls.at(-1)?.[0].systemPrompt.split('\nRUNTIME:\n').at(-1) ?? '';
}

function stored(direction: 'inbound' | 'outbound', body: string, minutesAgo: number, sender?: 'operator'): void {
  repos.message.addMessage({ customer_phone: PHONE, direction, message_type: 'text', body, created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), sender });
}

async function inbound(from: string, text: string, id: string): Promise<void> {
  enqueueInboundMessages(repos, [{ id, from, type: 'text', text, media: null, timestamp: new Date().toISOString() }]);
  await drainWebhookQueue(10_000);
}

describe('prices', () => {
  const mismatches = (reply: string, siteId: string | null, people: number[], customerTexts?: string[]) => {
    const skills = loadSkills();
    const exp = getActiveExperience(skills);
    return findQuoteMismatches(reply, exp, {
      planIds: getPlans(exp).map(plan => plan.id), preferredSiteId: siteId, peopleCounts: people, customerTexts,
      depositPercentFor: id => getPublicPaymentFactsForPlan(skills, exp, id).depositPercent,
    });
  };
  const money = (amount: number): string => `$${amount.toLocaleString('es-CO')} COP`;

  it('the vehicle price is never a plan price (live: PRIME for one at 1.700.000)', () => {
    expect(mismatches('Para 1 persona, CORE queda en $620.000 COP y PRIME en $1.700.000 COP. Los dos incluyen los traslados locales.', 'chivor', [1]).map(m => m.amount)).toEqual([1700000]);
    expect(mismatches('El transporte privado desde Bogotá es $1.700.000 COP por vehículo, hasta 4 personas.', 'chivor', [1], ['voy solo'])).toEqual([]);
  });

  it('every plan and size from 1 to 10: the right total passes, the total of another size fails', () => {
    const exp = getActiveExperience(loadSkills());
    for (const plan of getPlans(exp)) {
      const totals = Array.from({ length: 10 }, (_, i) => calculatePriceQuote(exp, { planId: plan.id, people: i + 1, transportNeed: 'own' })?.planTotal ?? 0);
      const name = plan.name.split(' — ')[0];
      totals.forEach((total, index) => {
        const people = index + 1;
        const sentence = (amount: number) => `Para ${people} ${people === 1 ? 'persona' : 'personas'}, ${name} queda en ${money(amount)}.`;
        expect(mismatches(sentence(total), plan.siteId ?? null, [people]), `${plan.id} x${people}`).toEqual([]);
        // From 3 up the couple total is also a catalog unit price, so compare with the next size.
        const wrong = totals[index + 1] ?? total + 10_000;
        expect(mismatches(sentence(wrong), plan.siteId ?? null, [people]), `${plan.id} x${people} wrong`).not.toEqual([]);
      });
    }
  });

  it.each([
    [['En grupo', 'Quiero saber el precio de las dos'], true],
    [['somos 3'], false],
    [['2 adultos 1 niño'], false],
    [['Iría mi papá, mi hijo y yo'], false],
    [['Somos tres adultos'], false],
  ] as const)('a group of 3 must come from the customer: %j', (texts, blocked) => {
    const found = mismatches('Para 3 personas, CORE queda en $1.425.000 COP.', 'chivor', [], [...texts]);
    expect(found.some(m => m.unverifiedGroup)).toBe(blocked);
  });

  it('asks the group instead of stalling when the model keeps inventing it', async () => {
    repos.conversation.upsert(PHONE, { language: 'es', collected_plan: 'core_2d1n_chivor' });
    mockComplete.mockResolvedValue(llm('Para 3 personas, CORE queda en $1.425.000 COP. ¿Seguimos?'));
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'En grupo, ¿qué precio tiene?' });
    expect(mockComplete).toHaveBeenCalledTimes(2);
    expect(result.reply).toBe(getSkills().fallbackReplies.es.clarifyPeople);
    expect(result.priceJustGiven).toBe(false);
  });

  it('quotes a group of 9 and still pages the team; 12 stays with the team', async () => {
    repos.conversation.upsert(PHONE, { language: 'es', collected_plan: 'core_2d1n_chivor' });
    mockComplete.mockResolvedValue(llm('Para 9 personas, CORE queda en $4.275.000 COP. El equipo valida que la fecha tenga cupo para todos. ¿Qué fecha les sirve?'));
    const nine = await processMessage({ repos, customerPhone: PHONE, message: 'Somos 9 personas, ¿cuánto vale?' });
    expect(runtime()).toContain('GRUPO GRANDE: 9 personas');
    expect(runtime()).toContain('$4.275.000');
    expect(nine.reply).toContain('$4.275.000');
    expect(nine.shouldAlertOwner).toBe(true);

    repos.conversation.upsert(OTHER, { language: 'es', collected_plan: 'core_2d1n_chivor' });
    const twelve = await processMessage({ repos, customerPhone: OTHER, message: 'Somos 12 personas, ¿cuánto vale?' });
    expect(twelve.reply).not.toMatch(/\$/);
    expect(twelve.ownerAlertType).toBe('large_group');
    expect(repos.conversation.getMode(OTHER)).toBe('human_pending');
  });
});

describe('a teammate switching chats keeps the bot quiet for 30 minutes', () => {
  const chat = (phone: string) => chatHandler({ chatId: OWNER_CHAT, args: [phone], repos } as unknown as Parameters<typeof chatHandler>[0]);

  beforeEach(() => {
    repos.conversation.upsert(PHONE, { language: 'es' });
    repos.conversation.upsert(OTHER, { language: 'es' });
    mockComplete.mockResolvedValue(llm('Claro. ¿Qué fecha te sirve?'));
  });

  it('holds the bot, stores the message and tells the teammate', async () => {
    await chat(PHONE);
    stored('outbound', 'Hola, te escribo del equipo', -0.01, 'operator');
    expect(await chat(OTHER)).toContain('espera 30 min');
    expect(repos.conversation.isOperatorHeld(PHONE)).toBe(true);

    await inbound(PHONE, '¿Y a qué hora salimos?', 'in-1');
    expect(mockComplete).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(repos.message.getLastInboundBody(PHONE)).toBe('¿Y a qué hora salimos?');
    expect(sendTelegramMessage).toHaveBeenCalledWith(OWNER_CHAT, expect.stringContaining('El bot NO respondio'));
    // The unanswered watchdog still sees it.
    expect(repos.message.listUnansweredInbound(new Date(Date.now() + 1_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString(), 5)).toHaveLength(1);
  });

  it('a chat only opened to read does not stop the bot', async () => {
    await chat(PHONE);
    await chat(OTHER);
    expect(repos.conversation.isOperatorHeld(PHONE)).toBe(false);
    await inbound(PHONE, '¿Qué incluye?', 'in-2');
    expect(mockComplete).toHaveBeenCalled();
  });

  it('ends after 30 minutes, with /returnbot, and never swallows a stop request', async () => {
    const hold = () => repos.conversation.setOperatorHold(PHONE, new Date(Date.now() + 1_800_000).toISOString());
    hold();
    expect(repos.conversation.isOperatorHeld(PHONE, new Date(Date.now() + 1_801_000))).toBe(false);
    await returnbotHandler({ chatId: OWNER_CHAT, args: [PHONE], repos } as unknown as Parameters<typeof returnbotHandler>[0]);
    expect(repos.conversation.isOperatorHeld(PHONE)).toBe(false);
    hold();
    await inbound(PHONE, 'STOP', 'in-3');
    expect(repos.optOut.isOptedOut(PHONE)).toBe(true);
  });
});

describe('reading the customer', () => {
  it.each(['Gracias por la info. ¿Qué fechas hay en enero?', '¿Es mucho camino a pie?', 'Si no llego a las 9, ¿me esperan?', '¿Con dos días es suficiente?'])('keeps the chat open: %s', text => {
    expect(isSoftCloseMessage(text)).toBe(false);
  });
  it.each(['Gracias por la info', 'Ok, muchas gracias por la info', 'Es mucho', 'No me interesa', 'too much'])('still closes: %s', text => {
    expect(isSoftCloseMessage(text)).toBe(true);
  });

  it.each([
    ['13 y 14 de marzo', '13 de marzo'],
    ['del 22 al 25 de enero', '22 de enero'],
    ['30-31 enero', '30 de enero'],
    ['somos 4 y el 14 de marzo', '14 de marzo'],
    ['el 14 de marzo', '14 de marzo'],
    ['22 to 25 January', 'january 22'],
    ['16 o 23 de enero', '23 de enero'],
  ])('%s starts on %s', (text, date) => {
    expect(extractBookingFields(text).collected_date).toBe(date);
  });

  it('expands a range so a departure inside it counts as published', () => {
    const now = new Date('2026-12-29T15:00:00Z');
    expect(extractRequestedDayDates('del 22 al 25 de enero', now)).toEqual(['2027-01-22', '2027-01-23', '2027-01-24', '2027-01-25']);
    expect(extractRequestedDayDates('26 y 28 de enero', now)).toEqual(['2027-01-26', '2027-01-28']);
  });

  it.each([
    ['Somos 8 personas adultas y 2 de 13 años', 10],
    ['2 adultos y 1 de 8 años', 3],
    ['Voy con otra persona', 2],
    ['Quiero ir con una amiga', 2],
    ['Iría con un amigo', 2],
    ['Voy a ir con otra persona', 2],
    ['Voy con otra persona y mis 2 hijos', undefined],
    ['Voy con una amiga y su novio', undefined],
    ['Voy con una persona mayor y mi esposa', undefined],
    ['We are 2 adults and 1 of 8 years', 3],
    ['2 adultos, 14 de marzo', 2],
  ])('%s is %i people', (text, people) => {
    expect(extractBookingFields(text).collected_people).toBe(people);
  });

  it('reads an autocorrected plan name only right after the CORE/PRIME question', async () => {
    const seed = (question: string) => {
      stored('inbound', 'Chivor', 5);
      stored('outbound', question, 4);
    };
    repos.conversation.upsert(PHONE, { language: 'es', collected_people: 2 });
    seed('En Chivor, ¿con cuál seguimos: CORE o PRIME?');
    mockComplete.mockResolvedValue(llm('Perfecto. ¿Qué fecha les sirve?'));
    await processMessage({ repos, customerPhone: PHONE, message: 'Vote' });
    expect(repos.conversation.getCollectedPlan(PHONE)).toBe('core_2d1n_chivor');
  });

  it('one stray English message does not move the chat to English', () => {
    repos.conversation.upsert(PHONE, { language: 'es', reply_language: 'es' });
    stored('inbound', 'Quiero saber el precio para dos personas', 9);
    stored('inbound', 'Tenemos fecha para marzo', 8);
    expect(resolveTurnLanguage(repos, PHONE, 'Should I just do just him? I have a cat').language).toBe('en');
    stored('inbound', 'Should I just do just him? I have a cat', 7);
    repos.conversation.upsert(PHONE, { language: 'en', reply_language: 'en' });
    expect(resolveTurnLanguage(repos, PHONE, 'No').language).toBe('es');
    // Two English messages in a row are a real switch.
    stored('inbound', 'What is the price for the two of us?', 6);
    expect(resolveTurnLanguage(repos, PHONE, 'No').language).toBe('en');
  });
});

describe('fixed replies stay out of the way', () => {
  it('answers a child over the minimum age with the model', async () => {
    repos.conversation.upsert(PHONE, { language: 'es', collected_plan: 'core_2d1n_chivor' });
    mockComplete.mockResolvedValue(llm('Con 12 años va perfecto. ¿Qué fecha les sirve?'));
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'Vamos 2 adultos y un niño de 12 años' });
    expect(result.usedAi).toBe(true);
    expect(result.ownerAlertType).not.toBe('child_under_minimum_age');
  });

  it('separates a payment question from a message that asks more', () => {
    expect(isPaymentQuestionOnly('¿Cómo puedo pagar?')).toBe(true);
    expect(isPaymentQuestionOnly('¿Cuáles son los medios de pago y cuánto es el anticipo?')).toBe(true);
    expect(isPaymentQuestionOnly('¿Cómo pago y a qué hora salimos?')).toBe(false);
    expect(isPaymentQuestionOnly('¿Cómo pago? ¿A qué hora salimos?')).toBe(false);
    expect(isPaymentQuestionOnly('Ya hice el anticipo, ¿qué debo llevar?')).toBe(false);
  });

  it('asks the destination before photos, and uses the ad destination when there is one', async () => {
    mockComplete.mockResolvedValue(llm('Cada destino tiene las suyas. ¿Cuál quieres ver?\n[[FOTOS:mine]]'));
    stored('inbound', 'Hola, quiero información', 5);
    stored('outbound', '¿Viajas por tu cuenta, en pareja o en grupo?', 4);
    repos.conversation.upsert(PHONE, { language: 'es', collected_people: 2 });
    const none = await processMessage({ repos, customerPhone: PHONE, message: '¿Tienes fotos de la mina?' });
    expect(runtime()).toContain('FOTOS SIN DESTINO');
    expect(none.reply).toBe('Cada destino tiene las suyas. ¿Cuál quieres ver?');
    expect(none.shouldSendGalleryImages).toBe(false);

    const db2 = new Database(':memory:');
    migrate(db2);
    repos = createRepositories(db2);
    repos.conversation.upsert(PHONE, { language: 'es', collected_people: 2 });
    stored('inbound', 'C01 ¡Hola! Quiero saber cómo es el fin de semana en la mina de Chivor.', 5);
    stored('outbound', '¿Viajas por tu cuenta, en pareja o en grupo?', 4);
    mockComplete.mockResolvedValue(llm('Mira la mina por dentro. ¿Qué te llama más?\n[[FOTOS:mine]]'));
    const fromAd = await processMessage({ repos, customerPhone: PHONE, message: '¿Tienes fotos de la mina?' });
    expect(fromAd.requestedGalleryImages?.every(url => url.includes('/chivor/'))).toBe(true);
    db2.close();
  });

  it('a retargeting return that asks the price is answered first', async () => {
    repos.conversation.upsert(PHONE, { language: 'es', collected_people: 2, collected_plan: 'core_2d1n_chivor' });
    stored('inbound', 'Hola', 5_000);
    stored('outbound', '¿Viajas por tu cuenta, en pareja o en grupo?', 4_999);
    mockComplete.mockResolvedValue(llm('Para 2 personas, CORE queda en $950.000 COP. ¿Qué fecha les sirve?'));
    await processMessage({ repos, customerPhone: PHONE, message: 'R01 ¡Hola! ¿Cuánto vale para dos?' });
    expect(runtime()).toMatch(/RETORNO CON HISTORIAL|REGRESO:/);
    expect(runtime()).toContain('$950.000');
    expect(runtime()).not.toContain('en este turno solo diagnosticas el freno');
  });
});

describe('promises reach a person', () => {
  it.each([
    'Queda anotado que el equipo comercial le escribe a ventas@example.com con tarifas netas.',
    'Listo, lo consulto con el equipo y te confirmo si se puede abrir una fecha en diciembre.',
    'El 28 de noviembre lo valido con el equipo.',
    'Listo, lo reviso con el equipo para el 27 de marzo con 9 personas.',
  ])('pages the team: %s', reply => {
    expect(promisesTeamValidation(reply)).toBe(true);
  });
  it.each([
    '¿Quieres que lo revise con el equipo?',
    'Dime la fecha y la valido con el equipo.',
    'Para los 2, lo valido con el equipo cuando elijan.',
    'Con la fecha definida, la valido con el equipo.',
    'Si gustas, lo reviso con el equipo para marzo.',
    'El equipo valida el cupo de la que elijan.',
    'Con gusto. Cuando tengas la fecha, me escribes y la reviso con el equipo.',
    'Escríbenos al correo ventas@example.com si lo prefieres.',
  ])('is not a promise: %s', reply => {
    expect(promisesTeamValidation(reply)).toBe(false);
  });
});

describe('follow-up permission', () => {
  it.each(['Porfavor', 'por favor', 'Porfis', '¡Hola! ¡Claro que sí! Con gusto, escríbanos por aquí con novedades y fotos de la mina.'])('is a yes: %s', text => {
    expect(classifyConsentReply(text)).toBe('affirm');
    expect(isGreetingOnly(text)).toBe(false);
  });
  it.each([
    'Claro que sí, escríbame los datos de la cuenta para pagar el anticipo hoy mismo',
    'Sí, pero no me escriban más por este número, muchas gracias por todo',
    'Sí claro, me avisas cuánto queda para cuatro personas en marzo',
    'Sí, escríbame a qué hora sale el bus para llegar el sábado',
    'Claro que sí, escríbame y me dice las fechas de marzo por favor',
    'Sí claro, envíame fotos y me avisas el valor por aquí',
    'Sí claro, escríbeme por aquí si puedo llevar a mi perro',
    'Claro que sí, escríbame por aquí las fechas de marzo por favor',
    'Sí claro, avísame novedades por aquí. ¿Tienen parqueadero?',
    'Sí, somos cuatro personas y queremos ir a la mina en marzo',
    'Claro, yo te escribo cuando tenga la fecha con mi pareja definida',
  ])('is not a yes: %s', text => {
    expect(classifyConsentReply(text)).not.toBe('affirm');
  });

  it('a sales question while an ask is pending stays a sales turn', async () => {
    repos.conversation.upsert(PHONE, { language: 'es' });
    stored('inbound', 'Hola', 5);
    stored('outbound', '¿Te puedo escribir más adelante con novedades y fotos?', 4);
    repos.followupSubscription.ensureExists(PHONE);
    repos.followupSubscription.markAsked(PHONE, null);
    mockComplete.mockResolvedValue(llm('Claro. ¿Qué plan les interesa?'));
    await inbound(PHONE, 'Sí claro, me avisas cuánto queda para cuatro personas en marzo', 'sales-1');
    expect(repos.followupSubscription.getByPhone(PHONE)?.status).not.toBe('active');
    expect(repos.followupConsentGrant.latestCustomerDecision(PHONE)).toBeNull();
  });

  it('recognises an offer to write later, never an operational one', () => {
    expect(isFollowupOffer('Listo, para junio. ¿Quieres que te avise por acá cuando salgan las de junio?')).toBe(true);
    expect(isFollowupOffer('¿Te escribo más adelante por este WhatsApp con novedades y fotos de los planes?')).toBe(true);
    expect(isFollowupOffer('¿Te aviso apenas lo confirme?')).toBe(false);
    expect(isFollowupOffer('¿Te aviso cuando el equipo confirme el cupo?')).toBe(false);
    expect(isFollowupOffer('¿Te escribo más adelante o prefieres ver fechas?')).toBe(false);
  });

  it('records the yes to an untracked offer, but not one made by a teammate', async () => {
    const offer = '¿Quieres que te avise por acá cuando salgan las de junio?';
    repos.conversation.upsert(PHONE, { language: 'es' });
    stored('inbound', 'Para junio', 5);
    stored('outbound', offer, 4);
    mockComplete.mockResolvedValue(llm('Con gusto, te escribo cuando haya novedades. ¿Alguna duda del viaje?'));
    await inbound(PHONE, 'Si por favor', 'yes-1');
    expect(repos.followupSubscription.getByPhone(PHONE)?.status).toBe('active');
    expect(repos.followupConsentGrant.latestCustomerDecision(PHONE)?.decision).toBe('affirm');

    repos.conversation.upsert(OTHER, { language: 'es' });
    repos.message.addMessage({ customer_phone: OTHER, direction: 'outbound', message_type: 'text', body: offer, created_at: new Date(Date.now() - 60_000).toISOString(), sender: 'operator' });
    await inbound(OTHER, 'Si por favor', 'yes-2');
    expect(repos.followupSubscription.getByPhone(OTHER)?.status).not.toBe('active');
  });
});

describe('export', () => {
  it('names the author of each outbound and lists the photos sent', () => {
    repos.conversation.upsert(PHONE, { language: 'es' });
    stored('inbound', 'Hola', 5);
    stored('outbound', 'Hola, del bot', 4);
    stored('outbound', 'Hola, del equipo', 3, 'operator');
    repos.outboundMedia.record({
      customer_phone: PHONE, media_url: 'https://cdn.andeanscapes.com/x.jpg', media_id: 'g1', carried_reply: 0,
      flow: 'gallery', theme_site_id: 'chivor', theme_type: 'hotel', sequence: 0, sent_at: new Date().toISOString(),
    });
    const row = repos.transcripts.getDayActivity(new Date(Date.now() - 3_600_000).toISOString(), null, []).conversations[0];
    expect(row.messages.map(message => message.sender)).toEqual([undefined, 'bot', 'operator']);
    expect(row.photosSent).toEqual([{ at: expect.any(String), site: 'chivor', theme: 'hotel', flow: 'gallery' }]);
  });
});
