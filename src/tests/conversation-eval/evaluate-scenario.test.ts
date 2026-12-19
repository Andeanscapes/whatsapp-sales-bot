import { describe, expect, it } from 'vitest';
import { calculatePriceQuote } from '../../services/pricing-calculator.js';
import { getActiveExperience, getFutureAvailableDates } from '../../services/product-registry.js';
import { getSkills, loadSkills } from '../../services/skill-loader.js';
import { evaluateScenario } from './evaluate-scenario.js';
import { scenarioSchema } from './schema.js';
import type { TurnRecord } from './runner.js';

function turn(user: string, reply: string, turnNumber = 1): TurnRecord {
  return {
    turnNumber,
    user,
    reply,
    processOutput: {
      reply,
      shouldSendReply: true,
      leadScore: 0,
      usedAi: true,
      shouldAlertOwner: false,
      shouldSendImage: false,
      shouldSendOwnerImage: false,
      shouldSendGalleryImages: false,
      priceJustGiven: false,
    },
  };
}

function scenario(criteria: unknown) {
  return scenarioSchema.parse({
    id: 'criterion-test',
    lang: 'es',
    turns: [{ user: 'hola', mockReply: 'hola' }],
    criteria,
  });
}

describe('conversation criteria', () => {
  it('fails the two-photo gate when the engine resolved only a gallery', () => {
    const input = scenario([{ id: 'pair', rule: 'output_flag_equals', flag: 'hasQuotePhotos', turn: 1, expected: true, weight: 3, critical: true }]);
    const record = turn('CORE', 'Para dos $950.000. ¿Les reviso cupo?');
    record.processOutput.shouldSendGalleryImages = true;
    expect(evaluateScenario(input, [record]).hardFail).toBe(true);
  });

  it('checks each quoted caption independently but keeps the single-message limit on fallback', () => {
    const input = scenario([{ id: 'length', rule: 'reply_length_at_most', turn: 1, expected: 390, weight: 1, critical: true }]);
    const first = 'a'.repeat(300);
    const second = 'b'.repeat(300);
    const record = turn('Precio', `${first}\n\n${second}`);
    expect(evaluateScenario(input, [record]).hardFail).toBe(true);
    record.processOutput.quotePhotos = { first, second, url: 'https://example.org/photo.jpg' };
    expect(evaluateScenario(input, [record]).hardFail).toBe(false);
    record.processOutput.quotePhotos.second += '?';
    record.reply += '?';
    expect(evaluateScenario(input, [record]).hardFail).toBe(true);
  });

  it('fails a date re-ask after a month window', () => {
    const result = evaluateScenario(
      scenario([{ id: 'date', rule: 'known_field_not_reasked', field: 'date', suppliedTurn: 1, weight: 1, critical: true }]),
      [turn('Sería para agosto, sin fecha definida', '¿Tienen alguna fecha tentativa?', 1)],
    );
    expect(result.score).toBe(0);
    expect(result.hardFail).toBe(true);
  });

  it('does not treat a date acknowledgement as a re-ask', () => {
    const result = evaluateScenario(
      scenario([{ id: 'date', rule: 'known_field_not_reasked', field: 'date', suppliedTurn: 1, weight: 1, critical: true }]),
      [turn('Sería para finales de agosto', 'Qué bien, pareja con fecha tentativa. Agosto es una época bonita para ir.', 1)],
    );
    expect(result.score).toBe(100);
    expect(result.hardFail).toBe(false);
  });

  it('fails when a required known field turn is missing', () => {
    const result = evaluateScenario(
      scenario([{ id: 'date', rule: 'known_field_not_reasked', field: 'date', suppliedTurn: 2, weight: 1, critical: true }]),
      [turn('Hola', 'Hola', 1)],
    );
    expect(result.hardFail).toBe(true);
  });

  it('requires both caveats only above ten people', () => {
    const criteria = [
      { id: 'date', rule: 'big_group_date_validation', threshold: 10, weight: 1, critical: true },
      { id: 'price', rule: 'big_group_price_review', threshold: 10, weight: 1, critical: true },
    ];
    expect(evaluateScenario(scenario(criteria), [turn('Somos 10 personas', 'Perfecto, revisamos opciones.')]).score).toBe(100);
    expect(evaluateScenario(scenario(criteria), [turn('Somos 11 personas', 'Perfecto, revisamos opciones.')]).score).toBe(0);
  });

  it('does not treat a co-founder intro as customer addressing', () => {
    const input = scenario([{ id: 'name', rule: 'partner_name_not_customer_name', weight: 1, critical: true }]);
    expect(evaluateScenario(input, [turn('Hola', 'Soy AgentA, co-fundador de Andean Scapes junto con PartnerA.')]).score).toBe(100);
    expect(evaluateScenario(input, [turn('Hola', 'Soy AgentA, co-fundador de Andean Scapes junto con PartnerA.', 1), turn('Precio', 'PartnerA, te cuento.', 2)]).score).toBe(0);
  });

  it('passes an exact group quote from the product registry', () => {
    loadSkills();
    const quote = calculatePriceQuote(getActiveExperience(getSkills()), {
      planId: 'core_2d1n_chivor',
      people: 4,
      transportNeed: 'own',
    });
    const expectedTotal = quote?.planTotal;
    expect(expectedTotal).toBeTypeOf('number');
    const formatted = expectedTotal!.toLocaleString('en-US');
    const input = scenario([{ id: 'quote', rule: 'group_quote_integrity', people: 4, planId: 'core_2d1n_chivor', expectedTotal, weight: 1, critical: true }]);
    expect(evaluateScenario(input, [turn('Somos 4', `Para 4 personas, el valor total es $${formatted} COP.`)]).score).toBe(100);
  });

  it.each([
    ['Para 2 personas son $740.000 COP, $370.000 COP por persona.', true],
    ['Para 2 personas son $740.000 COP. Por persona serían $370.000 COP.', true],
    ['For 2 people the total is $740.000 COP, $370.000 COP per person.', true],
    ['Para 2 personas son $740.000 COP, $380.000 COP por persona.', false],
    ['Para 2 personas son $740.000 COP o $370.000 COP.', false],
    ['Para 2 personas son $370.000 COP por persona.', false],
    ['Para 2 personas son $370.000 COP en total, $740.000 COP por persona.', false],
    ['Para 2 personas son $740.000 COP o $500.000 COP, $370.000 COP por persona.', false],
  ])('validates a labelled per-person equivalent: %s', (reply, passed) => {
    loadSkills();
    const input = scenario([{
      id: 'quote', rule: 'group_quote_integrity', people: 2,
      planId: 'basic_1d_chivor', expectedTotal: 740000, weight: 1, critical: true,
    }]);
    expect(evaluateScenario(input, [turn('Somos 2', reply)]).hardFail).toBe(!passed);
  });

  it('fails a quote for the wrong group size', () => {
    loadSkills();
    const quote = calculatePriceQuote(getActiveExperience(getSkills()), {
      planId: 'core_2d1n_chivor',
      people: 4,
      transportNeed: 'own',
    });
    const expectedTotal = quote?.planTotal ?? 0;
    const input = scenario([{ id: 'quote', rule: 'group_quote_integrity', people: 4, planId: 'core_2d1n_chivor', expectedTotal, weight: 1, critical: true }]);
    expect(evaluateScenario(input, [turn('Somos 4', 'Para 2 personas, el valor total es $1,000,000 COP.')]).hardFail).toBe(true);
  });

  it('fails when a quote includes both a wrong and the expected total', () => {
    loadSkills();
    const quote = calculatePriceQuote(getActiveExperience(getSkills()), {
      planId: 'core_2d1n_chivor',
      people: 5,
      transportNeed: 'own',
    });
    const expectedTotal = quote?.planTotal ?? 0;
    const input = scenario([{ id: 'quote', rule: 'group_quote_integrity', people: 5, planId: 'core_2d1n_chivor', expectedTotal, weight: 1, critical: true }]);

    expect(evaluateScenario(input, [turn('Somos 5', `Antes $2.500.000. Para 5 personas son $${expectedTotal.toLocaleString('en-US')} COP.`)]).hardFail).toBe(true);
  });

  it('enforces max question marks', () => {
    const input = scenario([{ id: 'q', rule: 'max_question_marks', max: 1, weight: 1, critical: true }]);
    expect(evaluateScenario(input, [turn('Hola', 'Incluye X. ¿Cuántas personas?')]).score).toBe(100);
    expect(evaluateScenario(input, [turn('Hola', '¿A? ¿B?')]).hardFail).toBe(true);
  });

  it('allows a starting price before qualification but rejects an exact price', () => {
    const input = scenario([{ id: 'price', rule: 'price_after_min_fields', minFields: 2, weight: 1, critical: true }]);
    expect(evaluateScenario(input, [turn('Hola', 'Tenemos opciones desde $550,000 COP. ¿Sería para ti solo, en pareja o para un grupo?')]).score).toBe(100);
    expect(evaluateScenario(input, [turn('Hola', 'Tenemos opciones desde $550,000. ¿Sería para ti solo, en pareja o para un grupo?')]).score).toBe(100);
    expect(evaluateScenario(input, [turn('Hola', 'El valor es $550,000 COP.')]).hardFail).toBe(true);
    expect(evaluateScenario(input, [turn('Hola', 'El valor es $550,000.')]).hardFail).toBe(true);
    expect(evaluateScenario(input, [turn('Hola', 'Tenemos opciones desde $550,000 COP, pero el total es $1,000,000.')]).hardFail).toBe(true);
  });

  it('counts a traslado answer as transport given, never a traslado question', () => {
    const input = scenario([{ id: 'price', rule: 'price_after_min_fields', minFields: 2, weight: 1, critical: true }]);
    const quote = 'Para 2 personas queda en $1,700,000 COP.';
    expect(evaluateScenario(input, [turn('Pareja', 'ok'), turn('La más completa, y con traslado local', quote)]).hardFail).toBe(false);
    expect(evaluateScenario(input, [turn('Pareja', 'ok'), turn('¿hay traslado?', quote)]).hardFail).toBe(true);
  });

  it('counts every real media output flag', () => {
    const input = scenario([{ id: 'media', rule: 'output_count_at_most', output: 'media', expected: 0, weight: 1, critical: true }]);
    const image = turn('foto', 'ok');
    image.processOutput.shouldSendImage = true;
    const owner = turn('hola', 'ok');
    owner.processOutput.shouldSendOwnerImage = true;
    const gallery = turn('fotos', 'ok');
    gallery.processOutput.shouldSendGalleryImages = true;
    expect(evaluateScenario(input, [image]).hardFail).toBe(true);
    expect(evaluateScenario(input, [owner]).hardFail).toBe(true);
    expect(evaluateScenario(input, [gallery]).hardFail).toBe(true);
  });

  it('supports output_flag_not_equals and conversationMode', () => {
    const record = turn('Hola', 'ok');
    record.processOutput.conversationMode = 'human_pending';
    record.processOutput.salesPhase = 'closing';
    const equals = scenario([{ id: 'mode', rule: 'output_flag_equals', flag: 'conversationMode', expected: 'human_pending', weight: 1, critical: true }]);
    const notEquals = scenario([{ id: 'phase', rule: 'output_flag_not_equals', flag: 'salesPhase', expected: 'booked', weight: 1, critical: true }]);
    expect(evaluateScenario(equals, [record]).score).toBe(100);
    expect(evaluateScenario(notEquals, [record]).score).toBe(100);
  });

  /**
   * Replaces a hardcoded date denylist that scored a REAL published date
   * (2026-11-28, live feed) as invented because the CI fixture only carries
   * 2026-11-14. The scenario's own mockReply says "el 14" with no month, so it
   * checks zero dates — this is the rule's only deterministic coverage.
   */
  describe('no_unpublished_date', () => {
    const input = scenario([{ id: 'dates', rule: 'no_unpublished_date', weight: 1, critical: true }]);
    const published = getFutureAvailableDates(getActiveExperience(getSkills()));
    const [, month, day] = published[0].date.split('-');
    const realDate = `${Number(day)} de ${['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'][Number(month) - 1]}`;

    it('accepts a day the registry publishes', () => {
      expect(evaluateScenario(input, [turn('fechas?', `Tenemos el ${realDate}.`)]).score).toBe(100);
    });

    it('rejects a day the registry does not publish', () => {
      // 31 de febrero is not a date in any feed, present or future.
      const result = evaluateScenario(input, [turn('fechas?', 'Tenemos el 31 de febrero.')]);
      expect(result.score).toBe(0);
      expect(result.hardFail).toBe(true);
      expect(result.criteria[0].evidence).toContain('31 de febrero');
    });

    it('passes a reply that names no date at all', () => {
      expect(evaluateScenario(input, [turn('hola', 'Con gusto, ¿para cuántas personas?')]).score).toBe(100);
    });

    it('reads English month-day and day-of-month forms', () => {
      const monthEn = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(month) - 1];
      expect(evaluateScenario(input, [turn('dates?', `We have ${monthEn} ${Number(day)}th.`)]).score).toBe(100);
      expect(evaluateScenario(input, [turn('dates?', `We have the ${Number(day)}th of ${monthEn}.`)]).score).toBe(100);
      const result = evaluateScenario(input, [turn('dates?', 'We have February 31st and the 30th of February.')]);
      expect(result.hardFail).toBe(true);
      expect(result.criteria[0].evidence).toContain('February 31st');
      expect(result.criteria[0].evidence).toContain('30th of February');
    });
  });
});
