import { afterEach, describe, expect, it } from 'vitest';
import { dynamicDataSchema } from '../services/dynamic-data-schema.js';
import { assembleSystemPrompt } from '../services/skills-prompt-assembly.js';
import { isCallRequest } from '../services/reply-guard.js';
import { findFieldsNewerThanProdBot } from '../scripts/lib/catalog-compat.js';
import { allSitesActivePayload, useAllSitesActive } from './helpers/all-sites-catalog.js';

// §PERMISO-CONCEDIDO (owner decision 2026-12): thanks, one open doubt question and, only
// when the catalog carries `callbackOffer`, the offer that the team can call.
const HOURS = 'lunes a viernes de 8 a.m. a 6 p.m.';

type Payload = { experiences: Record<string, Record<string, unknown>> };

function withCallback(offer: unknown): unknown {
  const payload = allSitesActivePayload() as Payload;
  for (const experience of Object.values(payload.experiences)) experience.callbackOffer = offer;
  return payload;
}

function runtime(input: Partial<Parameters<typeof assembleSystemPrompt>[0]>, payload?: unknown): string {
  const skills = useAllSitesActive(payload);
  return assembleSystemPrompt({ skills, lang: 'es', collectedFields: {}, ...input }).split('\nRUNTIME:').at(-1) ?? '';
}

describe('consent accepted: open question and call offer', () => {
  afterEach(() => {
    useAllSitesActive();
  });

  it('without the catalog field the bot never offers a call', () => {
    const cue = runtime({ consentAcceptedThisTurn: true });
    expect(cue).toContain('ESTADO DE TURNO: PERMISO-CONCEDIDO');
    expect(cue).toContain('Sin LLAMADA: no ofrezcas llamadas.');
  });

  it('with the catalog field the cue carries the team hours and never asks for the number', () => {
    const cue = runtime({ consentAcceptedThisTurn: true }, withCallback({ teamHours: HOURS }));
    expect(cue).toContain(`LLAMADA: ofrece que el equipo le puede llamar a este número, en horario ${HOURS}`);
    expect(cue).toContain('No pidas su número.');
    expect(runtime({}, withCallback({ teamHours: HOURS }))).not.toContain('LLAMADA:');
  });

  it('the field is schema-checked and flagged as newer than the production bot', () => {
    expect(dynamicDataSchema.safeParse(withCallback({ teamHours: HOURS })).success).toBe(true);
    expect(dynamicDataSchema.safeParse(withCallback({ teamHours: '' })).success).toBe(false);
    expect(dynamicDataSchema.safeParse(withCallback({ teamHours: HOURS, phone: 'x' })).success).toBe(false);
    expect(findFieldsNewerThanProdBot(withCallback({ teamHours: HOURS })).join(' ')).toContain('callbackOffer');
  });

  it.each(['sí, llámame', 'me pueden llamar mañana?', 'Llámenme por favor', 'yes, call me', 'could you call me later?', '¿me llaman mañana?', 'sí, que me llamen'])(
    'detects a call request: %s', (text) => {
      expect(isCallRequest(text)).toBe(true);
    });

  it.each(['sí', 'cómo se llama el hotel?', 'me llamo Ana', 'sí, ¿cómo se llega?', 'yes please', 'las minas me llaman la atención', '¿cómo me llamas en el grupo?'])(
    'is not a call request: %s', (text) => {
      expect(isCallRequest(text)).toBe(false);
    });
});
