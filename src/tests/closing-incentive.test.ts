import { afterEach, describe, expect, it, vi } from 'vitest';
import { dynamicDataSchema } from '../services/dynamic-data-schema.js';
import { assembleSystemPrompt } from '../services/skills-prompt-assembly.js';
import { getActiveClosingIncentive, getActiveExperience } from '../services/product-registry.js';
import { isReservationIntentOrConfirmation } from '../services/response-engine.js';
import { findFieldsNewerThanProdBot } from '../scripts/lib/catalog-compat.js';
import { allSitesActivePayload, useAllSitesActive } from './helpers/all-sites-catalog.js';

// Owner-approved urgency (2026-12): only on the T3b / POST-CTA close, never after expiry.
const TEXT = 'Las tarifas 2026 se mantienen para salidas de enero y febrero si la reserva queda en firme (anticipo) antes del 31 de diciembre de 2026.';
const INCENTIVE = { text: TEXT, validUntil: '2026-12-31' };

type Payload = { experiences: Record<string, Record<string, unknown>> };

function withIncentive(incentive: unknown): unknown {
  const payload = allSitesActivePayload() as Payload;
  for (const experience of Object.values(payload.experiences)) experience.closingIncentive = incentive;
  return payload;
}

function prompt(input: Partial<Parameters<typeof assembleSystemPrompt>[0]>): string {
  const skills = useAllSitesActive(withIncentive(INCENTIVE));
  const planId = getActiveExperience(skills).plans[0].id;
  return assembleSystemPrompt({
    skills,
    lang: 'es',
    collectedFields: { personas: 2, plan: planId, date: 'sábado 16 de enero' },
    ...input,
  });
}

describe('closing incentive', () => {
  afterEach(() => {
    vi.useRealTimers();
    useAllSitesActive();
  });

  it('is valid through the last Bogotá day and gone the next one', () => {
    const skills = useAllSitesActive(withIncentive(INCENTIVE));
    const experience = getActiveExperience(skills);
    // 2026-12-31 23:30 Bogotá is 2027-01-01 04:30 UTC.
    expect(getActiveClosingIncentive(experience, new Date('2027-01-01T04:30:00Z'))).toBe(TEXT);
    expect(getActiveClosingIncentive(experience, new Date('2027-01-01T05:30:00Z'))).toBeNull();
  });

  it('rides on the T3b close and POST-CTA only, before expiry', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T15:00:00Z'));
    expect(prompt({ priceGiven: true })).toContain('INCENTIVO DE CIERRE (solo en este cierre');
    expect(prompt({ priceGiven: true })).toContain(TEXT);
    expect(prompt({ priceGiven: true, closeCtaAcceptedThisTurn: true })).toContain(TEXT);
    expect(prompt({ priceGiven: false, dateSelectedThisTurn: true })).not.toContain(TEXT);
    expect(prompt({ priceGiven: false, collectedFields: { personas: 2 } })).not.toContain(TEXT);
  });

  it('never appears after expiry', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-02T15:00:00Z'));
    expect(prompt({ priceGiven: true })).not.toContain(TEXT);
    expect(prompt({ priceGiven: true }).split('\nRUNTIME:').at(-1)).not.toContain('INCENTIVO DE CIERRE');
  });

  it('is schema-checked and flagged as newer than the production bot', () => {
    expect(dynamicDataSchema.safeParse(withIncentive(INCENTIVE)).success).toBe(true);
    expect(dynamicDataSchema.safeParse(withIncentive({ text: TEXT, validUntil: '2026-12-32' })).success).toBe(false);
    expect(dynamicDataSchema.safeParse(withIncentive({ text: TEXT })).success).toBe(false);
    expect(findFieldsNewerThanProdBot(withIncentive(INCENTIVE)).join(' ')).toContain('closingIncentive');
  });
});

describe('T3a action question', () => {
  it('a "sí" to "¿Vamos con el 27?" routes like the old "¿qué te parece?"', () => {
    expect(isReservationIntentOrConfirmation('Si', 'El 27 de marzo entonces. Para 2 personas, CORE queda en $1.000.000 COP. ¿Vamos con el 27?')).toBe(true);
    expect(isReservationIntentOrConfirmation('Si', 'El 27 de marzo entonces. Para 2 personas, CORE queda en $1.000.000 COP. ¿Qué te parece?')).toBe(true);
  });
});

describe('T3a pattern scope', () => {
  it('a plan question is not booking intent', () => {
    expect(isReservationIntentOrConfirmation('Si', 'Por lo que buscas, PRIME encaja. ¿Vamos con el PRIME?')).toBe(false);
    expect(isReservationIntentOrConfirmation('Si', 'El 27 entonces. ¿Seguimos con esa fecha?')).toBe(true);
  });
});
