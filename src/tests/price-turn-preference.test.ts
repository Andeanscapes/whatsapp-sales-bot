import { afterEach, describe, expect, it } from 'vitest';
import { assembleSystemPrompt } from '../services/skills-prompt-assembly.js';
import { useAllSitesActive } from './helpers/all-sites-catalog.js';

// A stated preference (mines, horseback, overnight, budget) goes to one published date's
// availability, never back to "¿qué te importa más?" (2.7.0 export, 2026-12).
function runtime(lang: 'es' | 'en'): string {
  const skills = useAllSitesActive();
  return assembleSystemPrompt({
    skills,
    lang,
    collectedFields: { site: 'chivor', personas: 2 },
    pendingPriceQuestion: true,
    entryMarker: { code: 'C01', temperature: 'cold' },
  }).split('\nRUNTIME:').at(-1) ?? '';
}

describe('price turn with a known group', () => {
  afterEach(() => {
    useAllSitesActive();
  });

  it('ES: a stated preference skips the "what matters more" question', () => {
    const cue = runtime('es');
    expect(cue).toContain('PRECIO PEDIDO SIN PLAN');
    expect(cue).toContain('pregunta si les reviso cupo para la próxima fecha publicada en DATOS (una sola, nunca una lista), nunca qué le importa más');
  });

  it('EN: a stated preference skips the "what matters more" question', () => {
    const cue = runtime('en');
    expect(cue).toContain('PRECIO PEDIDO SIN PLAN');
    expect(cue).toContain('ask whether to check availability for the next published date in DATOS (one date, never a list), never what matters more');
  });
});

describe('price asked with no group and no plan', () => {
  afterEach(() => {
    useAllSitesActive();
  });

  const cue = (input: Partial<Parameters<typeof assembleSystemPrompt>[0]>): string => assembleSystemPrompt({
    skills: useAllSitesActive(),
    lang: 'es',
    collectedFields: { site: 'chivor' },
    latestCustomerMessage: 'Precio',
    quoteRequestedThisTurn: true,
    ...input,
  }).split('\nRUNTIME:').at(-1) ?? '';

  it('a bare "Precio" mid-chat asks the group and never assumes a couple', () => {
    expect(cue({})).toContain('PRECIO SIN GRUPO');
  });

  it('the opener and a known group keep their own cues', () => {
    expect(cue({ entryOpeningTurn: true })).not.toContain('PRECIO SIN GRUPO');
    expect(cue({ collectedFields: { site: 'chivor', personas: 2 } })).not.toContain('PRECIO SIN GRUPO');
    expect(cue({ collectedFields: { site: 'chivor', plan: 'core_2d1n_chivor' } })).toContain('GRUPO DESCONOCIDO');
  });
});
