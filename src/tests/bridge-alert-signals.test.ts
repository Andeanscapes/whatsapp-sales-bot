import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { isCallRequest, isCupoOfferAccepted, isPriceObjectionMessage } from '../services/reply-guard.js';

vi.mock('../services/telegram-bot.js', () => ({ sendTelegramMessage: vi.fn(), sendTelegramPhoto: vi.fn(), sendTelegramVoice: vi.fn(), sendTelegramDocument: vi.fn(), startTelegramBot: vi.fn() }));
const { looksLikePaymentReceipt } = await import('../routes/whatsapp-webhook.route.js');
type Extracted = Parameters<typeof looksLikePaymentReceipt>[1];

describe('a yes to the bot availability offer', () => {
  it.each([
    ['Si porfa', '¿Revisamos el cupo del 9 de enero?'],
    ['sí', '¿Les reviso cupo para el 16?'],
    ['dale', 'Para 3 queda en $1.425.000. ¿Vamos con el 27?'],
    ['yes', 'Shall I check availability for January 9th?'],
  ])('%s to "%s" is a request to check the date', (message, question) => {
    expect(isCupoOfferAccepted(message, question)).toBe(true);
  });

  it.each([
    ['no por ahora', '¿Revisamos el cupo del 9 de enero?'],
    ['sí', '¿Te mando fotos del hospedaje?'],
    ['sí', '¿Vamos con el PRIME?'],
    ['¿cuánto vale?', '¿Les reviso cupo para el 16?'],
  ])('%s to "%s" is not', (message, question) => {
    expect(isCupoOfferAccepted(message, question)).toBe(false);
  });
});

describe('asking for a person or a call (live 2026-12-14)', () => {
  it.each([
    'Alexandra, puedo comunicarme con uu humano y tener una conversación?',
    'Alexandra, puedo comunicarme con un humano y tener una conversación?',
    'Quedo atenta para una llamada, gracias',
    'quiero hablar con una persona',
    'Can I talk to a real person?',
    'llámame porfa',
  ])('"%s" is a call/human request', message => {
    expect(isCallRequest(message)).toBe(true);
  });

  it.each([
    '¿hay señal para llamadas en la mina?',
    'las minas me llaman la atención',
    'somos un grupo de 4 personas',
  ])('"%s" is not', message => {
    expect(isCallRequest(message)).toBe(false);
  });
});

describe('price objection wording', () => {
  it.each(['El costo es elevado déjame reviso', 'el precio está muy alto', 'el valor me parece algo elevado', 'a bit pricey'])('"%s" is an objection', message => {
    expect(isPriceObjectionMessage(message)).toBe(true);
  });

  it.each(['el mirador es alto', 'qué incluye el valor?', 'la mina queda en lo alto'])('"%s" is not', message => {
    expect(isPriceObjectionMessage(message)).toBe(false);
  });
});

describe('payment receipt heuristic', () => {
  let repos: Repositories;
  const PHONE = '573000000401';
  const image = (text: string): Extracted => ({ id: `wamid-${text.length}`, from: PHONE, type: 'image', text, media: { id: 'm1', mimeType: 'image/jpeg' }, timestamp: '' });

  beforeEach(() => {
    const db = new Database(':memory:');
    migrate(db);
    repos = createRepositories(db);
    repos.conversation.upsert(PHONE, { language: 'es' });
  });

  it('a captioned receipt counts', () => {
    expect(looksLikePaymentReceipt(repos, image('Te envío el comprobante para reservar'))).toBe(true);
  });

  it('a bare photo counts only after we sent payment data', () => {
    expect(looksLikePaymentReceipt(repos, image(''))).toBe(false);
    // The deposit percentage alone is not payment data: it is in almost every close.
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'Si hay cupo, el anticipo para reservar es del 25%. ¿La iniciamos?', created_at: new Date().toISOString() });
    expect(looksLikePaymentReceipt(repos, image(''))).toBe(false);
    repos.message.addMessage({ customer_phone: PHONE, direction: 'outbound', message_type: 'text', body: 'El anticipo es del 25% por Nequi o Mercado Pago.', created_at: new Date().toISOString() });
    expect(looksLikePaymentReceipt(repos, image(''))).toBe(true);
  });
});
