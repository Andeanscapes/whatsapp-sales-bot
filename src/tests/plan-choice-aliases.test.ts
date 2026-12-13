import { afterEach, describe, expect, it } from 'vitest';
import { detectPlan, detectQuoteScenario, extractBookingFields } from '../services/qualification-engine.js';
import { getActiveExperience } from '../services/product-registry.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

// 2.7.0 export (2026-12): plan choices said as mine counts, and families of 4 quoted for 2.
describe('plan choice by mine count (catalog selectionAliases, Chivor)', () => {
  afterEach(() => {
    useAllSitesActive();
  });

  it.each([
    ['quiero vivir las 2', 'prime_2d1n_chivor'],
    ['mejor las dos minas', 'prime_2d1n_chivor'],
    ['solo una mina está bien', 'core_2d1n_chivor'],
    ['una sola mina', 'core_2d1n_chivor'],
  ])('%s → %s', (message, planId) => {
    const experience = getActiveExperience(useAllSitesActive());
    expect(detectPlan(message, experience, 'chivor')).toBe(planId);
  });
});

describe('family headcount', () => {
  it.each([
    ['voy con mi esposa y mis 2 hijos', 4],
    ['mi pareja y yo con nuestros dos hijos', 4],
    ['my wife and our 3 kids', 5],
    ['somos 5, mi esposa y mis 2 hijos', 5],
    ['mis dos hijos', 3],
  ] as const)('%s → %i people', (message, people) => {
    expect(extractBookingFields(message).collected_people).toBe(people);
  });
});

describe('family what-if stays hypothetical (invariant 18)', () => {
  it('"¿y si voy con mi esposa y mis 2 hijos?" is quoted, never stored', () => {
    expect(detectQuoteScenario('¿y si voy con mi esposa y mis 2 hijos?', 4, 2)).toEqual({ people: [4], hypothetical: true, transportAsked: false });
    expect(detectQuoteScenario('voy con mi esposa y mis 2 hijos, ¿cuánto sería?', 4, 2)).toBeNull();
  });
});

describe('neutral group question (no assumed gender)', () => {
  it('"por mi cuenta" answers our group question as one traveller, and only that question', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { migrate } = await import('../db/migrate.js');
    const { createRepositories } = await import('../db/repositories/index.js');
    const { contextAwareExtract } = await import('../services/qualification-engine.js');
    const db = new Database(':memory:');
    migrate(db);
    const repos = createRepositories(db);
    const ask = (phone: string, question: string): void => {
      repos.conversation.upsert(phone, { language: 'es' });
      repos.message.addMessage({ customer_phone: phone, direction: 'outbound', message_type: 'text', body: question, created_at: new Date().toISOString() });
    };
    ask('573000000301', 'Soy Alexandra. ¿Viajarías por tu cuenta, en pareja o en grupo?');
    expect(contextAwareExtract('Por mi cuenta', repos, '573000000301', {}).collected_people).toBe(1);
    ask('573000000302', '¿Cómo piensas llegar a Chivor?');
    expect(contextAwareExtract('llego por mi cuenta en carro', repos, '573000000302', {}).collected_people).toBeUndefined();
    db.close();
  });
});
