import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import type { LlmClientInput, LlmResult } from '../services/llm/llm-client.js';
import type { LeadAnalysis } from '../services/lead-analyzer.js';
import { acceptsPersonOffer, isReviewPause } from '../services/reply-guard.js';
import { asksIfBot, consultsOwnPerson, isPersonRequest } from '../services/person-request.js';
import { isCommercialQualifiedLead } from '../services/meta-conversions.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

// The six chats where a customer noticed the bot (export 2026-12-29). Texts are anonymized.

const { mockComplete } = vi.hoisted(() => ({ mockComplete: vi.fn<(input: LlmClientInput) => Promise<LlmResult | null>>() }));
vi.mock('../services/llm/routed-llm-client.js', () => ({
  RoutedLlmClient: vi.fn().mockImplementation(function () {
    return { complete: mockComplete };
  }),
}));
vi.mock('../services/budget-guard.js', () => ({ checkBudget: vi.fn(() => ({ aiAllowed: true })) }));
vi.mock('../services/lead-analyzer.js', () => ({ analyzeLead: vi.fn((): Promise<LeadAnalysis | null> => Promise.resolve(null)) }));

import { processMessage } from '../services/response-engine.js';

const PHONE = '573009990801';
let repos: Repositories;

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

const runtime = (): string => mockComplete.mock.calls.at(-1)?.[0].systemPrompt.split('\nRUNTIME:\n').at(-1) ?? '';

beforeEach(() => {
  useAllSitesActive();
  const db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  mockComplete.mockReset();
  mockComplete.mockResolvedValue(llm('Claro, ya le avisé al equipo y una persona sigue contigo por acá.'));
});

describe('isPersonRequest', () => {
  it.each([
    'No me interesa que me atienda IA',
    'Quiero hablar con un humano',
    'Humano',
    'puedo hablar con un asesor?',
    'Esperaré a que una persona real me atienda, gracias',
    'Me perdieron como cliente dejando que un bot conteste y re pregunte todo',
    'no quiero hablar con un bot',
    'no quiero bot, quiero una persona real',
    'pásame con una asesora',
    'pueden pasarme con un asesor',
    'me atiende una persona por favor',
    '¿me puede atender una persona?',
    'necesito hablar con alguien',
    'quiero que me atienda alguien',
    'no quiero que me escriba un bot',
    'I want a human',
    'I do not want to talk to a bot',
    'Can someone from your team contact me?',
    'I don\'t want to talk to a bot',
    'Can I talk to a real person?',
    'necesito un asesor para reservar',
    'quiero hablar con un asesor antes de pagar',
    'quiero hablar con la persona con la que hablé ayer',
    'voy a hablar con la persona con la que viajo, pero quiero hablar con un asesor',
    'Can I speak to someone before I pay?',
    'quiero hablar con alguien en mi idioma',
    'I want to talk to someone in my language',
    'quiero hablar con el encargado del grupo',
  ])('"%s" asks for a person', message => {
    expect(isPersonRequest(message)).toBe(true);
  });

  it.each([
    'Estoy hablando con un bot o con una persona',
    '¿eres un bot?',
    'Era pa ver si es un bot',
    'Eres un chatbot, creo que con Claude',
    'quiero reservar para una persona',
    'quiero ir con una persona mayor',
    'necesito el precio por persona',
    'no me interesa la mina, prefiero la cabalgata',
    'no necesito hablar con un asesor, sigamos',
    'somos un grupo de 4 personas',
    'prefiero no hablar con un humano',
    'no me gusta la máquina de la mina',
    'quiero un guía humano',
    'me gustaría ir con un asesor de esmeraldas',
    'nos atendió una persona muy amable',
    'quiero hablar con mi esposa',
    'can I talk to someone who has been there?',
  ])('"%s" does not', message => {
    expect(isPersonRequest(message)).toBe(false);
  });

  it.each([
    'Déjame hablar con la persona con la que pienso ir y le confirmo',
    'voy a hablar con la persona con la que viajo',
    'tengo que hablar con una persona antes de decidir',
    'déjame hablar con alguien de mi familia',
    'voy a comunicarme con el encargado de mi grupo',
    'I need to talk to someone at home first',
    'let me talk to a person I travel with',
    'let me talk to the person I\'m going with',
  ])('"%s" is a pause with their own people', message => {
    expect(isPersonRequest(message)).toBe(false);
    expect(consultsOwnPerson(message)).toBe(true);
    expect(isReviewPause(message)).toBe(true);
  });

  it.each(['¿eres un bot?', 'Estoy hablando con un bot o con una persona', 'Era pa ver si es un bot', '¿eres una persona real?', 'am I talking to a bot?'])(
    '"%s" asks whether this is a bot', message => {
      expect(asksIfBot(message)).toBe(true);
    });

  it.each(['¿es una mina real?', '¿hablo con Alexandra?', '¿usan máquina en la mina?', 'eres muy amable'])('"%s" does not ask it', message => {
    expect(asksIfBot(message)).toBe(false);
  });

  it('reads a yes to the bot\'s offer of a person, and nothing else', () => {
    expect(acceptsPersonOffer('sí', '¿Prefieres que te pase con una persona del equipo?')).toBe(true);
    expect(acceptsPersonOffer('sí', '¿Viajas solo o con otra persona?')).toBe(false);
    expect(acceptsPersonOffer('sí', '¿Les reviso el cupo del 9?')).toBe(false);
    expect(acceptsPersonOffer('sí', '¿Quieres que siga con el equipo la validación del cupo?')).toBe(false);
    expect(acceptsPersonOffer('sí', '¿Paso la fecha al equipo?')).toBe(false);
  });
});

describe('a request for a person reaches the team', () => {
  it('"No me interesa que me atienda IA" pages the team instead of the Instagram goodbye', async () => {
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'No me interesa que me atienda IA' });

    expect(result.reply).toContain('una persona sigue contigo');
    expect(result.shouldAlertOwner).toBe(true);
    expect(result.ownerAlertType).toBe('human_requested');
    expect(result.conversationMode).toBe('human_pending');
    expect(result.softClosed).toBe(false);
    expect(runtime()).toContain('PIDE UNA PERSONA');
    // No closing question on this turn, so no corrective rewrite either.
    expect(mockComplete).toHaveBeenCalledTimes(1);
    expect(isCommercialQualifiedLead(result.ownerAlertType, 100)).toBe(false);
  });

  it('stops selling while the customer waits, then sells again once the bot has the chat back', async () => {
    await processMessage({ repos, customerPhone: PHONE, message: 'quiero hablar con una persona' });
    mockComplete.mockResolvedValue(llm('Sí claro, el parqueadero es seguro.'));
    const waiting = await processMessage({ repos, customerPhone: PHONE, message: '¿el carro queda seguro?' });
    expect(runtime()).toContain('ESPERA A UNA PERSONA');
    expect(waiting.reply).toBe('Sí claro, el parqueadero es seguro.');

    repos.conversation.setMode(PHONE, 'bot');
    await processMessage({ repos, customerPhone: PHONE, message: '¿y el almuerzo?' });
    expect(runtime()).not.toContain('ESPERA A UNA PERSONA');
  });

  it.each(['voy a hablar con la persona con la que viajo', 'tengo que hablar con una persona antes de decidir'])(
    '"%s" after a quote keeps the lead with the bot and the couple a couple', async message => {
      repos.conversation.upsert(PHONE, { collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
      mockComplete.mockResolvedValue(llm('Claro, háblenlo con calma. ¿Hay algo que quieran tener claro antes?'));
      const result = await processMessage({ repos, customerPhone: PHONE, message });
      expect(result.shouldAlertOwner).toBe(false);
      expect(repos.conversation.getMode(PHONE)).toBe('bot');
      expect(Number(repos.conversation.getByPhone(PHONE)?.collected_people)).toBe(2);
      expect(runtime()).not.toContain('PIDE UNA PERSONA');
    });

  it('answers a closed lead who asks for a person', async () => {
    repos.conversation.upsert(PHONE, { soft_closed_at: new Date().toISOString() });
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'quiero un asesor' });
    expect(result.shouldSendReply).toBe(true);
    expect(result.ownerAlertType).toBe('human_requested');
  });

  it('pages the team even when the model fails', async () => {
    mockComplete.mockResolvedValue(null);
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'quiero hablar con un humano' });
    expect(result.shouldAlertOwner).toBe(true);
    expect(repos.conversation.getMode(PHONE)).toBe('human_pending');
  });

  it('asking whether it is a bot pages nobody', async () => {
    mockComplete.mockResolvedValue(llm('Sí, te responde un asistente de Andean Scapes. ¿Cuántos viajan?'));
    const result = await processMessage({ repos, customerPhone: PHONE, message: '¿eres un bot?' });
    expect(result.shouldAlertOwner).toBe(false);
    expect(runtime()).toContain('PREGUNTA SI ES BOT');
    expect(runtime()).not.toContain('PIDE UNA PERSONA');
  });

  it.each(['quiero hablar con una persona', 'Estoy hablando con un bot o con una persona?', 'que me atienda una persona real', 'eres una persona?', '¿me puede atender una persona?', 'me atiende una persona por favor'])(
    '"%s" never turns a couple into a group of one', async message => {
      repos.conversation.upsert(PHONE, { collected_people: 2, collected_plan: 'core_2d1n_chivor' });
      repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: '¿Viajas por tu cuenta, en pareja o en grupo?', created_at: new Date().toISOString() });
      await processMessage({ repos, customerPhone: PHONE, message });
      expect(Number(repos.conversation.getByPhone(PHONE)?.collected_people)).toBe(2);
    });

  it('still reads "sería para una persona" as one traveller', async () => {
    await processMessage({ repos, customerPhone: PHONE, message: 'sería para una persona' });
    expect(Number(repos.conversation.getByPhone(PHONE)?.collected_people)).toBe(1);
  });

  it('never claims a booking is being validated because a person was requested', async () => {
    await processMessage({ repos, customerPhone: PHONE, message: 'quiero hablar con una persona' });
    mockComplete.mockResolvedValue(llm('Con gusto, eso lo ves con la persona del equipo apenas tengas fecha.'));
    const result = await processMessage({ repos, customerPhone: PHONE, message: '¿cuáles son los métodos de pago?' });
    expect(result.reply).toBe('Con gusto, eso lo ves con la persona del equipo apenas tengas fecha.');
    expect(result.ownerAlertType).not.toBe('reservation_handoff');
  });

  it('a yes to the bot checking the spot with the team stays a booking answer', async () => {
    repos.conversation.upsert(PHONE, { collected_people: 2, collected_plan: 'core_2d1n_chivor', price_given_at: new Date().toISOString() });
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: '¿Quieres que siga con el equipo la validación del cupo?', created_at: new Date().toISOString() });
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'sí' });
    expect(result.ownerAlertType).not.toBe('human_requested');
    expect(runtime()).not.toContain('PIDE UNA PERSONA');
  });

  it('never reopens an opted-out customer', async () => {
    repos.optOut.setOptOut(PHONE);
    const result = await processMessage({ repos, customerPhone: PHONE, message: 'no quiero que me escriba un bot, no me escriban mas' });
    expect(result.ownerAlertType).not.toBe('human_requested');
    expect(repos.conversation.getMode(PHONE)).toBe('bot');
  });
});
