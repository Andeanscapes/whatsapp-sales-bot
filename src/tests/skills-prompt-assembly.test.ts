import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { loadSkills, type Skills } from '../services/skill-loader.js';
import { allSitesActivePayload, useAllSitesActive } from './helpers/all-sites-catalog.js';
import {
  assembleSystemPrompt,
  dayPlanRequested,
  renderBusinessData,
  renderCatalog,
  USED_EMOJIS_RUNTIME_LABEL,
} from '../services/skills-prompt-assembly.js';
import {
  assertReferentPacksExist,
  assertReferentAttributionMatches,
  getEntrySalesComposition,
  getReferentDisplayNames,
  getSalesComposition,
  renderReferentStrategies,
} from '../services/sales-composition.js';
import { getActiveExperience, getSiteCommonQuestions } from '../services/product-registry.js';
import { isTransportObjectionMessage } from '../services/reply-guard.js';
import { PRICING_NOT_AVAILABLE, AVAILABILITY_NOT_AVAILABLE } from '../services/dynamic-data-service.js';

describe('skills-prompt-assembly', () => {
  it('prioritizes a current price objection over closing from a stored date', () => {
    const prompt = assembleSystemPrompt({
      skills: loadSkills(), priceGiven: true, priceObjectionThisTurn: true, salesPhase: 'closing',
      collectedFields: { plan: 'prime_2d1n_coscuez', personas: 2, fecha: '14 de noviembre' },
    });
    expect(prompt).toContain('OBJECION DE PRECIO:');
    expect(prompt).not.toContain('PRECIO YA ENTREGADO:');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3b');
    expect(prompt).not.toContain('INTENCION DE RESERVA:');
  });

  // Live ES 2026-11-29: "ok gracias" after a two-plan quote got "¿Ya tienen un mes en mente?".
  it.each([['es', /revisar el cupo de esta fecha publicada: 5 de diciembre\. Nunca preguntes qué mes/], ['en', /check availability for this published date: December 5\. Never ask which month/]] as const)(
    'acknowledgment after a quote names one published date (%s)',
    (lang, expected) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-29T15:00:00Z'));
      try {
        const prompt = assembleSystemPrompt({
          skills: loadSkills(), lang, priceGiven: true, latestCustomerMessage: lang === 'en' ? 'ok thanks' : 'ok gracias',
          collectedFields: { site: 'chivor', personas: 2 },
        });
        expect(prompt).toMatch(lang === 'en' ? /ACKNOWLEDGMENT AFTER A QUOTE:/ : /ACUSE TRAS COTIZACION:/);
        expect(prompt).toMatch(expected);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  describe('transport objection', () => {
    it('allows a standalone transport price before plan selection', () => {
      const prompt = assembleSystemPrompt({
        skills: loadSkills(), collectedFields: { personas: 1 },
        latestCustomerMessage: 'que vale el transporte puerta a puerta?',
      });
      const cue = prompt.match(/PRICE GATE ACTIVO:[^\n]*/)?.[0] ?? '';
      expect(cue).toContain('No escribas precios ni totales de planes');
      expect(cue).toContain('Si pregunta solo por transporte, responde su precio del CATALOGO por separado');
      expect(prompt).not.toContain('QUOTE LOCK: escribe');
    });
    const transportObjection = (extra: Record<string, unknown> = {}, transportObjectionThisTurn = true) => assembleSystemPrompt({
      skills: loadSkills(), priceGiven: true, priceObjectionThisTurn: true, transportObjectionThisTurn,
      collectedFields: { plan: 'prime_2d1n_chivor', personas: 1, ...extra },
    });

    it('keeps the plan and prices it without transport instead of downselling', () => {
      const prompt = transportObjection({ transporte: 'from_bogota' });
      const cue = prompt.match(/OBJECION DE TRANSPORTE:[^\n]*/)?.[0] ?? '';
      expect(cue).toContain('prime_2d1n_chivor para 1 personas queda en $960.000 COP sin transporte');
      expect(cue).toContain('core_2d1n_chivor: $620.000 COP');
      expect(cue).not.toContain('2.660.000');
      expect(prompt).not.toContain('OBJECION DE PRECIO:');
      expect(prompt).not.toContain('PRECIO YA ENTREGADO:');
    });

    it('carries no site facts: logistics come from the catalog', () => {
      const cue = transportObjection().match(/OBJECION DE TRANSPORTE:[^\n]*/)?.[0] ?? '';
      expect(cue).not.toMatch(/\bbus\b|carro propio|\bpueblo\b|\bmina\b|TRANSPORTE PRIVADO de CLARIFICACIONES/i);
      expect(cue).toContain('CATALOGO de este sitio');
    });

    it('leaves a plain price objection on the cheaper-plan cue', () => {
      const prompt = transportObjection({}, false);
      expect(prompt).toContain('OBJECION DE PRECIO:');
      expect(prompt).not.toContain('OBJECION DE TRANSPORTE:');
    });

    it('never displaces a T3b close', () => {
      const prompt = assembleSystemPrompt({
        skills: loadSkills(), priceGiven: true, priceObjectionThisTurn: false, transportObjectionThisTurn: true,
        collectedFields: { plan: 'prime_2d1n_chivor', personas: 1, fecha: '14 de noviembre' },
      });
      expect(prompt).not.toContain('OBJECION DE TRANSPORTE:');
    });
  });

  describe('isTransportObjectionMessage', () => {
    it.each([
      'esta algo costoso el plan en particular el transporte',
      'el transporte es muy caro',
      'me pesa mucho el transporte puerta a puerta',
      'the transfer is too expensive',
      'el plan no es caro pero el transporte es costoso',
      'no sé, el transporte es muy caro',
      'no se el transporte es caro',
    ])('matches a transport cost objection: %s', message => {
      expect(isTransportObjectionMessage(message)).toBe(true);
    });

    it.each([
      'es caro, ¿incluye transporte?',
      'esta muy caro el plan',
      'que vale el transporte puerta a puerta?',
      'como es el transporte, me recogen en un punto?',
      'el transporte no está caro, el plan sí',
      'the transfer is not expensive but the plan is too much',
      'el transporte no es caro',
      'no es tan caro el transporte',
      'el transporte no está tan costoso, el plan sí',
    ])('does not match: %s', message => {
      expect(isTransportObjectionMessage(message)).toBe(false);
    });
  });

  it('renders the trip-reality and private-transport clarifications for Chivor', () => {
    const prompt = assembleSystemPrompt({ skills: loadSkills(), lang: 'es' });
    expect(prompt).toContain('VALOR DEL VIAJE');
    expect(prompt).toContain('REGIONES:');
    expect(prompt).toContain('TRANSPORTE PRIVADO (por que cuesta lo que cuesta)');
  });

  it('a chosen day plan quote says it is a long day; overnight plans do not', () => {
    const lockLine = (plan: string): string =>
      /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas: 2, plan } }))?.[0] ?? '';
    expect(lockLine('basic_1d_chivor')).toContain('Plan de un solo día: obligatorio en esta misma respuesta, di que es un día largo');
    expect(lockLine('core_2d1n_chivor')).not.toContain('Plan de un solo día');
  });

  it('QUOTE LOCK states the start point, the plan name on a three-plan site and the size limit', () => {
    const lockLine = (extra: Partial<Parameters<typeof assembleSystemPrompt>[0]> = {}): string =>
      /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas: 2, plan: 'core_2d1n_chivor' }, ...extra }))?.[0] ?? '';
    const lock = lockLine();
    expect(lock).toContain('APERTURA DE COTIZACION obligatoria antes del total: aplica whatsapp-sales.skill.md §FASE 3 "Apertura de cotización" con PLAN_CON_NOCHE=si; IDEAS_OBLIGATORIAS=1,2; DURACION=2D/1N; INICIO=parque principal de Chivor, Boyacá; LLEGADA=por cuenta del cliente.');
    // Sales wording lives in the skill MD, never in the cue (invariants 1 and 9).
    expect(lock).not.toMatch(/tarde ni para todos|afternoon plan|4x4, guía, hacienda/);
    expect(lock).toContain('Nunca digas que incluye transporte desde su ciudad');
    expect(lock).toMatch(/Nombra el plan como CORE[^;]*; con 3 opciones no lo llames esencial ni completa/);
    expect(lock).toContain('Máximo 340 caracteres');
    const basic = lockLine({ collectedFields: { site: 'chivor', personas: 2, plan: 'basic_1d_chivor' } });
    expect(basic).toContain('Plan de un solo día');
    expect(basic).toContain('PLAN_CON_NOCHE=no');
    expect(basic).not.toContain('IDEAS_OBLIGATORIAS');
    const withTransport = lockLine({ collectedFields: { site: 'chivor', personas: 2, plan: 'core_2d1n_chivor', transporte: 'from_bogota' } });
    expect(withTransport).toContain('LLEGADA=no la menciones');
    expect(withTransport).not.toContain('INICIO=');
    expect(withTransport).not.toContain('Nunca digas que incluye transporte');
    const t3a = lockLine({ collectedFields: { site: 'chivor', personas: 2, plan: 'core_2d1n_chivor', fecha: 'sábado 28 de noviembre' }, dateSelectedThisTurn: true });
    expect(t3a).toContain('QUOTE LOCK:');
    expect(t3a).not.toContain('APERTURA DE COTIZACION');
    // A return (retarget marker with real history) diagnoses first; a NEW R01 lead from the
    // culture videos is a first contact and gets the normal quote (owner brief 2026-11-12).
    const retarget = lockLine({ entryMarker: { code: 'R01', temperature: 'retargeting' }, retargetingWithHistory: true });
    expect(retarget).not.toContain('APERTURA DE COTIZACION');
    expect(retarget).not.toContain('Máximo 340 caracteres');
    const newR01 = lockLine({ entryMarker: { code: 'R01', temperature: 'retargeting' } });
    expect(newR01).toContain('APERTURA DE COTIZACION');
    expect(newR01).not.toContain('Turno de retorno');
  });

  // Release 2.5.0 eval: a question on the destination turn is answered first and the regions are
  // only named; without one the regions are explained. Both keep the answer-first line.
  it('SITIO PENDIENTE answers a question first and only names the regions', () => {
    const sitio = (extra: Partial<Parameters<typeof assembleSystemPrompt>[0]>): string =>
      /SITIO PENDIENTE:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { personas: 2 }, ...extra }))?.[0] ?? '';
    const withQuestion = sitio({ otherQuestionThisTurn: true });
    expect(withQuestion).toContain('El cliente hizo otra pregunta: respóndela primero');
    expect(withQuestion).toContain('planes y precios esperan al destino');
    expect(withQuestion).toContain('Máximo 380 caracteres');
    expect(withQuestion).not.toContain('Explica las regiones según SITE_SELECTION');
    const plain = sitio({});
    expect(plain).toContain('Explica las regiones según SITE_SELECTION');
    expect(plain).toContain('Si el cliente hizo otra pregunta, respóndela en una frase antes.');
    expect(plain).toContain('Máximo 320 caracteres');
    // A price question keeps the default branch plus the price note.
    const price = sitio({ pendingPriceQuestion: true, entryMarker: { code: 'C01', temperature: 'cold' } });
    expect(price).toContain('Explica las regiones según SITE_SELECTION');
    expect(price).toContain('depende del destino');
  });

  it('the start point never says getting there is theirs when they asked for transport', () => {
    const runtime = (fields: Record<string, unknown>, extra: Partial<Parameters<typeof assembleSystemPrompt>[0]> = {}): string =>
      assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: fields, ...extra }).split('\nRUNTIME:').at(-1) ?? '';
    const options = runtime({ site: 'chivor', personas: 2, transporte: 'from_bogota' });
    expect(options).toContain('OPCIONES DE PLAN ESTE TURNO');
    expect(options).not.toContain('llegar es por cuenta del cliente');
    expect(options).not.toContain('punto de inicio y que llegar es por su cuenta');
    const priced = runtime({ site: 'chivor', personas: 2, transporte: 'from_bogota' }, { pendingPriceQuestion: true, entryMarker: { code: 'C01', temperature: 'cold' } });
    expect(priced).not.toContain('llegar es por cuenta del cliente');
    expect(runtime({ site: 'chivor', personas: 2 })).toContain('llegar es por cuenta del cliente');
  });

  it('the plan-options turn names the start point, the recommended plan and the day plan', () => {
    const options = /OPCIONES DE PLAN ESTE TURNO:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas: 2 } }))?.[0] ?? '';
    expect(options).toMatch(/PUNTO DE INICIO: inicia y termina en parque principal de Chivor/);
    expect(options).toMatch(/Obligatorio: escribe la palabra "recomendado"[^\n]*junto a CORE/);
    expect(options).toContain("Obligatorio: abre la respuesta con ese punto de inicio");
    // Handoff 2026-11-18: the day plan only when asked for; then last, said as a single day.
    expect(options).not.toContain('BASIC');
    const asked = /OPCIONES DE PLAN ESTE TURNO:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas: 2 }, latestCustomerMessage: '¿tienen pasadía?' }))?.[0] ?? '';
    expect(asked).toMatch(/BASIC: di que es un solo día, con ida y regreso el mismo día; va al final/);
    expect(asked.indexOf('CORE')).toBeLessThan(asked.indexOf('BASIC'));
    expect(options).toContain('Un solo párrafo, máximo 280 caracteres');
    expect(options).toContain('sin precios');
  });

  it('a generic destination comparison compares by place, not by vehicle', () => {
    const cue = /SITIO PENDIENTE:[^\n]*/.exec(assembleSystemPrompt({ skills: useAllSitesActive(), lang: 'es', collectedFields: { personas: 2 } }))?.[0] ?? '';
    useAllSitesActive();
    expect(cue).toContain('Compara por el lugar');
    expect(cue).toContain('no describas ningún destino por su vía, el 4x4 o lo offroad');
  });

  // Live EN 2026-11-18: a Chivor CORE close stated the Coscuez 50% deposit.
  it.each([
    ['core_2d1n_chivor', '25%'], ['basic_1d_chivor', '30%'], ['core_2d1n_coscuez', '50%'],
  ])('the T3b close carries the anticipo of %s only', (plan, deposit) => {
    const prompt = assembleSystemPrompt({ skills: useAllSitesActive(), lang: 'es', priceGiven: true, collectedFields: { personas: 2, plan, fecha: '28 de noviembre' } });
    useAllSitesActive();
    const t3b = /ESTADO DE TURNO: T3b[^\n]*/.exec(prompt)?.[0] ?? '';
    expect(t3b).toContain(`ANTICIPO DE ESTE PLAN: ${deposit};`);
  });

  it('QUOTE LOCK with no published date says the team verifies, never a held spot', () => {
    const payload = allSitesActivePayload() as { experiences: Record<string, { sites: Record<string, { availability: { dates: unknown[] } }> }> };
    for (const experience of Object.values(payload.experiences)) experience.sites.chivor.availability.dates = [];
    const lock = /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: useAllSitesActive(payload), lang: 'es', collectedFields: { personas: 2, plan: 'core_2d1n_chivor' } }))?.[0] ?? '';
    useAllSitesActive();
    expect(lock).toContain('Para 2 personas');
    expect(lock).toContain('el equipo verifica la disponibilidad; no prometas ni apartes cupo');
    expect(lock).not.toContain('Sin dia elegido');
  });

  it('QUOTE LOCK without a chosen day recommends one published date', () => {
    const lockLine = (collectedFields: Record<string, unknown>): string =>
      /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields }))?.[0] ?? '';
    const noDay = lockLine({ personas: 2, plan: 'prime_2d1n_chivor' });
    expect(noDay).toMatch(/Sin dia elegido: recomienda solo esta fecha publicada \(\d{1,2} de [a-z]+\)/);
    expect(noDay).toContain('No listes varias fechas');
    expect(noDay).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(noDay).toContain('Para 2 personas');
    // The fixture's December dates pass: pin the clock and reload the catalog under it (the
    // transform drops past dates), or this fails from 2026-12-20 on.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T15:00:00Z'));
    try {
      useAllSitesActive();
      const december = lockLine({ personas: 2, plan: 'prime_2d1n_chivor', fecha: 'diciembre' });
      const offered = /recomienda solo esta fecha publicada \(([^)]+)\)/.exec(december)?.[1] ?? '';
      expect(offered).toMatch(/^\d{1,2} de diciembre$/);
    } finally {
      vi.useRealTimers();
      useAllSitesActive();
    }
    expect(lockLine({ personas: 1, plan: 'core_2d1n_chivor' })).toContain('Para 1 persona,');
    const retargetLock = (quoteRequestedThisTurn: boolean): string => /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', entryMarker: { code: 'R01', temperature: 'retargeting' }, retargetingWithHistory: true, quoteRequestedThisTurn, collectedFields: { personas: 1, plan: 'prime_2d1n_chivor' } }))?.[0] ?? '';
    // A return without a price question gets no total (live ES 2026-11-18: the model priced it anyway).
    expect(retargetLock(false)).toBe('');
    const retarget = retargetLock(true);
    expect(retarget).not.toContain('Sin dia elegido');
    expect(retarget).toContain('Turno de retorno: diagnostica el freno primero');
    expect(retarget).not.toContain('Este turno entrega ese total');
    const english = /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'en', collectedFields: { personas: 2, plan: 'prime_2d1n_chivor' } }))?.[0] ?? '';
    expect(english).toMatch(/\((?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}/);
  });

  it('cues a repeated review pause not to resend the price, only when the summary was already sent', () => {
    const base = { skills: loadSkills(), lang: 'es', priceGiven: true, collectedFields: { plan: 'core_2d1n_chivor', personas: 2 } };
    expect(runtimeSection(assembleSystemPrompt({ ...base, pauseSummaryAlreadySent: true }))).toContain('PAUSA CON RESUMEN YA ENVIADO');
    expect(runtimeSection(assembleSystemPrompt(base))).not.toContain('PAUSA CON RESUMEN YA ENVIADO');
    expect(runtimeSection(assembleSystemPrompt({ ...base, priceGiven: false, pauseSummaryAlreadySent: true }))).not.toContain('PAUSA CON RESUMEN YA ENVIADO');
  });

  it('tells the model dogs may enter the Chivor mine with the group, on every plan', () => {
    const skills = loadSkills();
    const prompt = assembleSystemPrompt({ skills, lang: 'es', collectedFields: { plan: 'core_2d1n_chivor', personas: 2, mascota: 'yes' } });
    expect(prompt).toMatch(/perros pueden entrar a la mina con el grupo/i);
    expect(prompt).toMatch(/pets allowed: .*Chivor.*perros pueden entrar a la mina/i);
    const chivorPlans = getActiveExperience(skills).plans.filter(plan => plan.siteId === 'chivor');
    expect(chivorPlans.length).toBeGreaterThan(0);
    for (const plan of chivorPlans) {
      expect(plan.shortDescription, plan.id).toMatch(/perros pueden entrar a la mina/i);
    }
    expect(prompt).not.toMatch(/la mascota no (?:entra|ingresa)|no (?:entran|ingresan) a la mina/i);
  });

  it.each([
    { plan: 'prime_2d1n_coscuez' },
    { personas: 2 },
  ])('does not assert no cheaper plan when comparison inputs are missing: %j', collectedFields => {
    const prompt = assembleSystemPrompt({
      skills: loadSkills(), priceGiven: true, priceObjectionThisTurn: true, collectedFields,
    });
    expect(prompt).toContain('OBJECION DE PRECIO: COMPARACION INCOMPLETA');
    expect(prompt).not.toContain('No hay una alternativa de plan con menor precio');
  });

  it('reports incomplete pricing instead of no cheaper plans', () => {
    const skills = structuredClone(loadSkills());
    getActiveExperience(skills).pricing.items = [];
    const prompt = assembleSystemPrompt({
      skills, priceGiven: true, priceObjectionThisTurn: true,
      collectedFields: { plan: 'prime_2d1n_coscuez', personas: 2 },
    });
    expect(prompt).toContain('OBJECION DE PRECIO: COMPARACION INCOMPLETA');
    expect(prompt).not.toContain('No hay una alternativa de plan con menor precio');
  });

  it('assembles sales skill + catalog + business data markers', () => {
    const skills = withLivePricing(loadSkills());
    const prompt = assembleSystemPrompt({ skills, lang: 'es' });

    expect(prompt).toContain('WHATSAPP SALES SKILL');
    expect(prompt).toContain('CATALOG PROTOCOL');
    expect(prompt).toContain('ENTRY STRATEGY');
    expect(prompt).toContain('COLD INFO HANDLER');
    expect(prompt).toContain('ESTRATEGIAS DE VENTA');
    expect(prompt).toContain('Cuando: cliente comparte necesidad');
    expect(prompt).not.toContain('Private Source B');
    expect(prompt).toContain('## CATALOGO');
    expect(prompt).toContain('## DATOS DEL NEGOCIO');
    expect(prompt).toContain('shortBrandIntro:');
    expect(prompt).toContain('1–3 líneas');
    expect(prompt).toContain('Language: es');
  });

  it('renders gallery type ids from the registry instead of site ids', () => {
    const base = loadSkills();
    const experience = getActiveExperience(base);
    const experienceId = experience.id;
    const chivorPlan = experience.plans.find(p => p.siteId === 'chivor');
    const skills: Skills = {
      ...base,
      dynamicMedia: {
        ownerImage: null,
        planImages: [],
        galleryImages: [{
          experienceId,
          siteId: 'chivor',
          url: 'https://cdn.example.com/gallery/lodging.jpg',
          caption: '',
          type: 'lodging_fixture',
        }],
        siteTypes: { [`${experienceId}/chivor`]: ['lodging_fixture'] },
        typeKeywords: { [`${experienceId}/chivor`]: { lodging_fixture: ['rest_fixture'] } },
      },
    };

    expect(chivorPlan).toBeDefined();
    const runtime = runtimeSection(assembleSystemPrompt({
      skills,
      selectedExperienceId: experienceId,
      collectedFields: { plan: chivorPlan?.id },
    }));

    expect(runtime).toContain('TEMAS DE GALERIA DISPONIBLES: lodging_fixture');
    expect(runtime).not.toContain('TEMAS DE GALERIA DISPONIBLES: chivor');
  });

  it('exposes delivered gallery state without adding sales copy in runtime', () => {
    const runtime = runtimeSection(assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      galleryShown: true,
    }));

    expect(runtime).toContain('GALERIA_YA_MOSTRADA: true');
  });

  it('exposes the current photo request and independent remaining image budget', () => {
    const runtime = runtimeSection(assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      galleryRequestThemes: ['hotel_fixture', 'car_fixture'],
      galleryImagesRemaining: 3,
    }));

    expect(runtime).toContain('PEDIDO DE FOTOS ESTE TURNO: hotel_fixture, car_fixture.');
    expect(runtime).toContain('CUPO_FOTOS_RESTANTE: 3.');
  });

  it('renders the exact validated media marker in the corrective retry instruction', () => {
    const runtime = runtimeSection(assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      galleryRequestThemes: ['hotel_fixture', 'car_fixture'],
      galleryRetryInstruction: true,
    }));

    expect(runtime).toContain('termina literalmente con [[FOTOS:hotel_fixture,car_fixture]]');
    expect(runtime).not.toContain('[[FOTOS:tema]]');
  });

  it('requires the corrective rewrite to end visible copy with one advancing question', () => {
    const runtime = runtimeSection(assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      galleryRequestThemes: ['car_fixture'],
      galleryRetryInstruction: true,
      advanceQuestionRetryInstruction: true,
    }));

    expect(runtime).toContain('CORRECCION PREGUNTA:');
    expect(runtime).toContain('terminar con exactamente una pregunta de avance');
    expect(runtime).toContain('[[FOTOS:car_fixture]]');
  });

  it('the quote-opening cue points at a section the sales skill actually has', () => {
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'prompts', 'whatsapp-sales.skill.md'), 'utf-8');
    expect(skill).toContain('**Apertura de cotización:** si QUOTE LOCK trae `APERTURA DE COTIZACION`');
    for (const key of ['PLAN_CON_NOCHE', 'IDEAS_OBLIGATORIAS', 'DURACION', 'INICIO', 'LLEGADA=no la menciones']) expect(skill).toContain(key);
  });

  it('names a recommended plan only when the catalog flags one', () => {
    const optionsLine = (skills: Skills): string =>
      /OPCIONES DE PLAN ESTE TURNO:[^\n]*/.exec(assembleSystemPrompt({ skills, lang: 'es', collectedFields: { site: 'chivor', personas: 2 } }))?.[0] ?? '';
    expect(optionsLine(loadSkills())).toMatch(/"recomendado"[^\n]*junto a CORE/);
    const payload = allSitesActivePayload() as { experiences: Record<string, { sites: Record<string, { plans: Record<string, { recommended?: boolean }> }> }> };
    for (const experience of Object.values(payload.experiences)) {
      for (const site of Object.values(experience.sites)) for (const plan of Object.values(site.plans)) delete plan.recommended;
    }
    const unflagged = optionsLine(useAllSitesActive(payload));
    expect(unflagged).toContain('OPCIONES DE PLAN ESTE TURNO:');
    expect(unflagged).not.toContain('recomendado');
  });

  it('the quote opening takes inclusions from the plan catalog, never a fixed list (Coscuez has no hacienda or 4x4)', () => {
    const lock = /QUOTE LOCK:[^\n]*/.exec(assembleSystemPrompt({ skills: useAllSitesActive(), lang: 'es', collectedFields: { site: 'coscuez', personas: 2, plan: 'core_2d1n_coscuez' } }))?.[0] ?? '';
    expect(lock).toContain('APERTURA DE COTIZACION');
    expect(lock).not.toMatch(/hacienda|4x4/i);
  });

  it('omits cross-site ambiguous themes until a plan selects the site', () => {
    const base = useAllSitesActive();
    const experience = getActiveExperience(base);
    const plan = experience.plans.find(candidate => candidate.siteId === 'chivor');
    expect(plan).toBeDefined();
    const skills: Skills = {
      ...base,
      dynamicMedia: {
        ownerImage: null,
        planImages: [],
        galleryImages: [
          { experienceId: experience.id, siteId: 'chivor', url: 'https://cdn.example.com/chivor.jpg', caption: '', type: 'lodging_fixture' },
          { experienceId: experience.id, siteId: 'other', url: 'https://cdn.example.com/other.jpg', caption: '', type: 'lodging_fixture' },
          { experienceId: experience.id, siteId: 'chivor', url: 'https://cdn.example.com/mine.jpg', caption: '', type: 'mine_fixture' },
        ],
        siteTypes: {
          [`${experience.id}/chivor`]: ['lodging_fixture', 'mine_fixture'],
          [`${experience.id}/other`]: ['lodging_fixture'],
        },
        typeKeywords: {},
      },
    };

    const unresolved = runtimeSection(assembleSystemPrompt({ skills }));
    const scoped = runtimeSection(assembleSystemPrompt({
      skills,
      collectedFields: { plan: plan!.id },
    }));

    // When site is pending (2+ sites, no site chosen), no themes are advertised.
    expect(unresolved).not.toContain('TEMAS DE GALERIA DISPONIBLES');
    expect(unresolved).toContain('SITIO PENDIENTE');
    // When a site is chosen via plan, only that site's themes are shown.
    expect(scoped).toContain('TEMAS DE GALERIA DISPONIBLES: lodging_fixture, mine_fixture');
  });

  it('uses the selected experience when resolving the plan site for gallery themes', () => {
    const base = loadSkills();
    const first = getActiveExperience(base);
    const secondPlan = { ...first.plans[0], id: 'second_plan', siteId: 'second_site' };
    const second = { ...first, id: 'second_experience', plans: [secondPlan] };
    const skills: Skills = {
      ...base,
      andeanScapes: {
        ...base.andeanScapes,
        experiences: [first, second],
      },
      dynamicMedia: {
        ownerImage: null,
        planImages: [],
        galleryImages: [
          { experienceId: second.id, siteId: 'second_site', url: 'https://cdn.example.com/second.jpg', caption: '', type: 'shared_fixture' },
          { experienceId: second.id, siteId: 'other_site', url: 'https://cdn.example.com/other.jpg', caption: '', type: 'shared_fixture' },
        ],
        siteTypes: {
          [`${second.id}/second_site`]: ['shared_fixture'],
          [`${second.id}/other_site`]: ['shared_fixture'],
        },
        typeKeywords: {},
      },
    };

    const runtime = runtimeSection(assembleSystemPrompt({
      skills,
      selectedExperienceId: second.id,
      collectedFields: { plan: secondPlan.id },
    }));

    expect(runtime).toContain('TEMAS DE GALERIA DISPONIBLES: shared_fixture');
  });

  it('embeds the C03 no-invented-state, single-date and published-vs-available guardrails', () => {
    const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es' });
    // Assert the distinctive clause of each rule, not a phrase like "esa fecha"
    // that already occurs several times in the sales skill — that would pass
    // even if the guardrail were deleted.
    expect(prompt).toContain('Están pensando en algún mes en particular');
    expect(prompt).toContain('Hagas referencia a un estado que no existe');
    expect(prompt).toContain('Si no está en RUNTIME, no lo nombre');
    expect(prompt).toContain('Una sola fecha publicada');
    expect(prompt).toContain('salida programada');
    expect(prompt).toContain('cliente puede frenar el cierre');
    expect(prompt).toContain('quieres que iniciemos la reserva');
    expect(prompt).toContain('primera respuesta donde el cliente elige un plan');
    // Regression anchor: no-question endings survive budget trims only via the
    // explicit POST-CTA exception, not via a blanket "no question needed" license.
    expect(prompt).toContain('cierre ya confirmado donde solo falta el equipo');
    expect(prompt).toContain('te falta un dato: pregunta');
  });

  it('orders the skills so entry strategy precedes the first-turn handler', () => {
    const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es' });
    const at = (needle: string) => {
      const index = prompt.indexOf(needle);
      expect(index).toBeGreaterThan(-1);
      return index;
    };

    // Matched on the H1 headings: the skills cross-reference each other by name in
    // their body text, so a bare substring finds the reference, not the section.
    // cold-info-handler reads the segment contract that entry-strategy establishes,
    // so swapping those two silently degrades every first-contact reply.
    const order = [
      '# SELLER PERSONALITY',
      '# ENTRY STRATEGY',
      '# COLD INFO HANDLER',
      '# WHATSAPP SALES SKILL',
      '# ANDEAN SCAPES — CATALOG PROTOCOL',
      'ESTRATEGIAS DE VENTA (principios internos',
      '## CATALOGO (experiencias activas',
      '## DATOS DEL NEGOCIO (precios',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('keeps referent identities out of the prompt and tokens substituted', () => {
    const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es' });

    // Referent attribution is audit-only metadata in the CDN feed; the anonymized
    // packs are the only referent content the model may see.
    for (const name of getReferentDisplayNames()) {
      expect(prompt).not.toContain(name);
    }
    expect(prompt).not.toContain('Hermanas Carvajalino');
    expect(prompt).not.toContain('{{OWNER_NAME}}');
    expect(prompt).not.toContain('{{PARTNER_NAME}}');
    expect(prompt).not.toMatch(/\{\{PERSONA_[A-Z_]+\}\}/);
  });

  it('keeps the owner as the persona when no BOT_PERSONA_* is set', () => {
    const keys = ['OWNER_NAME', 'PARTNER_NAME', 'BOT_PERSONA_NAME', 'BOT_PERSONA_FULL_NAME', 'BOT_PERSONA_GENDER'] as const;
    const previous = keys.map(key => [key, process.env[key]] as const);
    process.env.OWNER_NAME = 'Heinner';
    process.env.PARTNER_NAME = 'Alexandra';
    for (const key of ['BOT_PERSONA_NAME', 'BOT_PERSONA_FULL_NAME', 'BOT_PERSONA_GENDER'] as const) delete process.env[key];
    try {
      const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es' });
      expect(prompt).toContain('Eres Heinner, ~35, cofundador de Andean Scapes.');
      expect(prompt).toContain('habla de ti en masculino');
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('keeps the campaign segment angle on the plan-options turn', () => {
    const skills = loadSkills();
    const input = { skills, lang: 'es' as const, collectedFields: { personas: 2, site: 'chivor' }, entryMarker: { code: 'C02', temperature: 'cold' as const } };
    const withSegment = assembleSystemPrompt(input);
    expect(withSegment).toContain('OPCIONES DE PLAN ESTE TURNO:');
    expect(withSegment).toContain('Obligatorio: nombra explícitamente en esa frase el ángulo de ruta o vehículo del ENTRY_SEGMENT');
    expect(withSegment).toContain('el de niños o familia, solo si el grupo los incluye');
    expect(withSegment).toContain('Nunca digas "familiar"/"family" si es pareja o viaja solo');
    const options = /OPCIONES DE PLAN ESTE TURNO:[^\n]*/.exec(withSegment)?.[0] ?? '';
    // The obligatory recommendation comes after the angle, so the angle cannot crowd it out.
    expect(options.indexOf('ENTRY_SEGMENT')).toBeLessThan(options.indexOf('Obligatorio: escribe la palabra'));
    const organic = assembleSystemPrompt({ ...input, entryMarker: undefined });
    expect(organic).not.toContain('ángulo de ruta o vehículo del ENTRY_SEGMENT');
  });

  // Live ES CI 2026-12-14: the C01/C02 diagnosisQuestion names BASIC and was copied verbatim
  // over the plan menu, offering the day plan nobody asked for.
  it('drops segment lines naming a plan the customer did not ask for, keeping the angle', () => {
    const skills = loadSkills();
    const input = { skills, lang: 'es' as const, collectedFields: { personas: 2, site: 'chivor' }, entryMarker: { code: 'C02', temperature: 'cold' as const } };
    const segment = (latestCustomerMessage: string): string =>
      /ENTRY_SEGMENT C02[^\n]*\n(?:\s{4}[^\n]*\n?)*/.exec(assembleSystemPrompt({ ...input, latestCustomerMessage }))?.[0] ?? '';
    const menu = segment('pareja');
    expect(menu).toContain('valueHook:');
    expect(menu).not.toMatch(/diagnosisQuestion:[^\n]*BASIC/);
    expect(menu).not.toMatch(/\bBASIC\b|pasad[ií]a/i);
    expect(assembleSystemPrompt({ ...input, latestCustomerMessage: 'pareja' })).toMatch(/OPCIONES DE PLAN ESTE TURNO:[^\n]*no copies esa pregunta ni nombres planes fuera de esta lista/);
    expect(segment('pareja, ¿hay pasadía?')).toMatch(/diagnosisQuestion:[^\n]*BASIC/);
    expect(/ENTRY_SEGMENT C02[^\n]*\n(?:\s{4}[^\n]*\n?)*/.exec(assembleSystemPrompt({ ...input, collectedFields: { site: 'chivor' }, entryOpeningTurn: true }))?.[0]).toMatch(/diagnosisQuestion:/);
  });

  it('asks for the name on a greeting-photo turn only', () => {
    const skills = withLivePricing(loadSkills());
    expect(assembleSystemPrompt({ skills, lang: 'es', greetingPhotoTurn: true })).toContain('FOTO DE SALUDO:');
    expect(assembleSystemPrompt({ skills, lang: 'en', greetingPhotoTurn: true })).toContain('GREETING PHOTO:');
    expect(assembleSystemPrompt({ skills, lang: 'es' })).not.toContain('FOTO DE SALUDO:');
    expect(assembleSystemPrompt({ skills, lang: 'es', greetingPhotoTurn: true, returning: 'previous chat' })).not.toContain('FOTO DE SALUDO:');
  });

  it('speaks as the configured persona, with the owner as her partner', () => {
    const keys = ['OWNER_NAME', 'PARTNER_NAME', 'BOT_PERSONA_NAME', 'BOT_PERSONA_FULL_NAME', 'BOT_PERSONA_GENDER'] as const;
    const previous = keys.map(key => [key, process.env[key]] as const);
    Object.assign(process.env, {
      OWNER_NAME: 'Heinner',
      PARTNER_NAME: 'Alexandra',
      BOT_PERSONA_NAME: 'Alexandra',
      BOT_PERSONA_FULL_NAME: 'Alexandra Burgos',
      BOT_PERSONA_GENDER: 'female',
    });
    try {
      const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es' });
      expect(prompt).toContain('Eres Alexandra Burgos, ~35, cofundadora de Andean Scapes.');
      // The partner appears only in the trust vignette, never in the self-introduction.
      expect(prompt.match(/Heinner/g)).toHaveLength(1);
      expect(prompt).toContain('Soy Alexandra Burgos, de Andean Scapes');
      expect(prompt).toContain('habla de ti siempre en femenino');
      expect(prompt).not.toMatch(/\bcofundador\b/);
      expect(prompt).toContain('No nombres a nadie más del equipo.');
      expect(prompt).not.toMatch(/Con Heinner armamos/);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('renders catalog narrative without inventing prices in catalog block', () => {
    const skills = withLivePricing(loadSkills());
    const exp = getActiveExperience(skills);
    const catalog = renderCatalog(skills);

    expect(catalog).toContain(exp.id);
    expect(catalog).toContain(exp.name);
    expect(catalog).toContain('PLANS:');
    expect(catalog).toContain(exp.plans[0]?.name);
  });

  it('renders dynamic prices in business data and keeps payment phones out', () => {
    const skills = withLivePricing(loadSkills());
    skills.dynamicData = {
      experiences: {},
      media: null,
      payments: {
        currency: 'COP',
        deposit: {
          type: 'percentage',
          value: 15,
          label: 'Anticipo',
          calculationRule: 'x * 0.15',
          remainingBalance: { type: 'percentage', value: 85, label: 'Saldo' },
        },
        methods: [{
          id: 'nequi',
          name: 'Nequi',
          type: 'mobile_transfer',
          enabled: true,
          currency: 'COP',
          requiresPaymentProof: true,
        }],
        confirmation: { automatic: false, requiresTeamValidation: true, message: 'Validar primero.' },
        displayPolicy: {
          showMethodsAfterAvailabilityValidation: true,
          showWhenCustomerAsks: true,
          neverRequestFullPaymentWithoutConfirmation: true,
        },
      },
      referentAttribution: {
        profileId: 'andean-scapes-co',
        version: 1,
        sources: {
          'referent.a': { role: 'cold-open', sourceLabel: 'Private Source A' },
        },
      },
    };

    const business = renderBusinessData(skills);
    const prompt = assembleSystemPrompt({ skills });
    const exp = getActiveExperience(skills);
    const coupleItem = exp.pricing.items.find(i => i.couplePrice != null && i.publiclyShow);
    expect(coupleItem?.couplePrice).toBeTruthy();

    expect(business).toContain('methods_enabled: Nequi');
    expect(business).toContain('deposit: 15%');
    expect(business).toContain(String(coupleItem!.couplePrice!.toLocaleString('es-CO')));
    expect(prompt).not.toContain('3009900001');
    expect(prompt).not.toContain('+573009900001');
    expect(prompt).not.toContain('https://pay.example/secret');
    expect(prompt).not.toContain('Transfiere al');
    expect(prompt).not.toMatch(/\b3\d{9}\b/);
    expect(prompt).not.toContain('Private Source A');
  });

  it('marks pricing unavailable when items empty', () => {
    const skills = withUnavailablePricing(loadSkills());
    const business = renderBusinessData(skills);
    expect(business).toContain('PRICING: NO DISPONIBLE — el equipo confirma');
  });

  it('does not use static payment facts when loaded dynamic data omits payments', () => {
    const skills = loadSkills();
    skills.dynamicData = { experiences: {}, media: null, payments: null };

    const business = renderBusinessData(skills);

    expect(business).toContain('PAYMENTS (global): NO DISPONIBLE');
    expect(business).not.toContain('deposit: 15%');
    expect(business).not.toContain('methods_enabled: Nequi');
  });

  it('includes selected experience and known fields in runtime block', () => {
    const skills = loadSkills();
    const expId = getActiveExperience(skills).id;
    const prompt = assembleSystemPrompt({
      skills,
      selectedExperienceId: expId,
      collectedFields: { personas: 2, plan: 'couple' },
      salesPhase: 'pricing',
      customerContext: { people: 2, transport: 'own_car' },
    });

    expect(prompt).toContain(`EXPERIENCIA ACTIVA: ${expId}`);
    expect(prompt).toContain('LO QUE YA SABEMOS DE ESTE CLIENTE');
    expect(prompt).toContain('personas: 2');
    expect(prompt).toContain('CONTINUACION:');
    expect(prompt).toContain('SALES PHASE ACTUAL: pricing');
    expect(prompt).toContain('People: 2');
    expect(prompt).toContain('Transport mentioned: own_car');
  });

  it('injects an authoritative quote lock when group and plan are known', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 5, plan: planId },
    });

    expect(prompt).toContain('QUOTE LOCK:');
    expect(prompt).toContain('Para 5 personas, el plan queda en');
    expect(prompt).toContain('Copia esas personas y ese total');
  });

  // The price gate lives in whatsapp-sales.skill.md: no quote before the plan is
  // chosen. Injecting a total for plans[0] would override it with an
  // "authoritative" figure for a plan the customer never picked.
  it('omits the quote lock when the group is known but the plan is not', () => {
    const skills = withLivePricing(loadSkills());
    expect(getActiveExperience(skills).plans.length).toBeGreaterThan(1);

    const prompt = assembleSystemPrompt({ skills, collectedFields: { personas: 5 } });

    expect(prompt).not.toContain('QUOTE LOCK:');
    expect(prompt).toContain('PRICE GATE ACTIVO:');
    expect(prompt).toContain('No escribas precios ni totales');
  });

  it('injects T3a instruction when date accepted but price not given', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre' },
      priceGiven: false,
      dateSelectedThisTurn: true,
    });

    expect(prompt).toContain('ESTADO DE TURNO: T3a');
    expect(prompt).toContain('eligió una fecha concreta en este inbound');
    expect(prompt).toContain('QUOTE LOCK:');
    const t3bIdx = prompt.indexOf('ESTADO DE TURNO: T3b');
    const t3aIdx = prompt.indexOf('ESTADO DE TURNO: T3a');
    expect(t3bIdx).toBe(-1);
    expect(t3aIdx).toBeGreaterThan(-1);
  });

  it('does not force T3a from a date persisted on an earlier turn', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre' },
      priceGiven: false,
      latestCustomerMessage: '¿Qué incluye el plan?',
    });

    expect(prompt).not.toContain('ESTADO DE TURNO: T3a');
    expect(prompt).toContain('QUOTE LOCK:');
  });

  it('keeps T3a authoritative when the date-selection message also asks how to reserve', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre' },
      priceGiven: false,
      dateSelectedThisTurn: true,
      latestCustomerMessage: 'El 14, ¿cómo reservo?',
    });

    expect(prompt).toContain('ESTADO DE TURNO: T3a');
    expect(prompt).not.toContain('INTENCION DE RESERVA:');
  });

  it('injects T3b instruction when date accepted and price already given', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre' },
      priceGiven: true,
    });

    expect(prompt).toContain('ESTADO DE TURNO: T3b');
    expect(prompt).toContain('fecha concreta y el precio ya fue entregado');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3a');
  });

  it('replaces the T3b cue with the reservation-requested variant when the customer asked to book', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre', transporte: 'own' },
      priceGiven: true,
      reservationRequestedThisTurn: true,
    });

    expect(prompt).toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
    expect(prompt).toContain('DATO OPERATIVO FALTANTE: nombre');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3b. Hay fecha concreta');
    expect(prompt).not.toContain('pregunta si inicias la reserva');
  });

  it('ignores the reservation-requested flag outside a T3b turn', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId },
      priceGiven: true,
      reservationRequestedThisTurn: true,
    });

    expect(prompt).not.toContain('ESTADO DE TURNO: T3b RESERVA PEDIDA');
  });

  it('injects POST-CTA with the next useful missing field after close CTA acceptance', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 2, plan: planId, date: 'sábado 14 de noviembre', transporte: 'own' },
      priceGiven: true,
      closeCtaAcceptedThisTurn: true,
    });

    expect(prompt).toContain('ESTADO DE TURNO: POST-CTA');
    expect(prompt).toContain('DATO OPERATIVO FALTANTE: nombre');
    expect(prompt).not.toContain('ESTADO DE TURNO: T3b');
  });

  it('does not force a question in POST-CTA when operational fields are complete', () => {
    const skills = withLivePricing(loadSkills());
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: {
        nombre: 'Heinner', personas: 2, plan: planId,
        date: 'sábado 14 de noviembre', transporte: 'own',
      },
      priceGiven: true,
      closeCtaAcceptedThisTurn: true,
    });

    expect(prompt).toContain('DATO OPERATIVO FALTANTE: ninguno');
  });

  it('locks a single-plan experience without needing an explicit plan choice', () => {
    const skills = withLivePricing(loadSkills());
    const exp = getActiveExperience(skills);
    const allPlans = exp.plans;
    exp.plans = [allPlans[0]];

    try {
      const prompt = assembleSystemPrompt({ skills, collectedFields: { personas: 2 } });
      expect(prompt).toContain('QUOTE LOCK:');
    } finally {
      exp.plans = allPlans;
    }
  });

  it('formats the locked total like the catalog prices so the model can copy it verbatim', () => {
    const skills = withLivePricing(loadSkills());
    const exp = getActiveExperience(skills);
    exp.plans = exp.plans.map(plan => ({ ...plan, calculation: 'couple_half_from_five' }));
    const planId = getActiveExperience(skills).plans[0].id;
    const prompt = assembleSystemPrompt({
      skills,
      collectedFields: { personas: 5, plan: planId },
    });

    // couple 1.000.000 / 2 * 5, rendered es-CO exactly as PLANS_PRICES renders it.
    // Keep the authorized amount and its copy instruction adjacent for weaker models.
    expect(prompt).toContain('QUOTE LOCK');
    expect(prompt).toContain('$2.500.000');
    expect(prompt).toContain('Para 5 personas, el plan queda en $2.500.000 COP');
    expect(prompt).not.toContain('2,500,000');
  });

  it('grounds safety-critical FAQs in the catalog so the LLM never improvises them', () => {
    const skills = loadSkills();
    const prompt = assembleSystemPrompt({ skills });
    const physicalRecovery = getSiteCommonQuestions(skills, getActiveExperience(skills), 'chivor')
      .find(q => q.intent === 'physical_recovery' && q.lang === 'es')?.answer;
    const leadTime = getSiteCommonQuestions(skills, getActiveExperience(skills), 'chivor')
      .find(q => q.intent === 'reservation_lead_time' && q.lang === 'es')?.answer;

    expect(physicalRecovery).toBeTruthy();
    expect(prompt).toContain('SAFETY_FAQ');
    expect(prompt).toContain(physicalRecovery!);
    if (leadTime) expect(prompt).toContain(leadTime);
  });

  it('emits PLAN ACTIVO state when a plan is known, and omits it otherwise', () => {
    const skills = loadSkills();
    const planId = getActiveExperience(skills).plans[0].id;

    const withPlan = assembleSystemPrompt({ skills, collectedFields: { plan: planId } });
    expect(withPlan).toContain(`PLAN ACTIVO: ${planId}`);

    const withoutPlan = assembleSystemPrompt({ skills, collectedFields: { personas: 2 } });
    expect(withoutPlan).not.toMatch(/^PLAN ACTIVO:/m);
  });

  it('includes personality skill before sales skill in the assembled prompt', () => {
    const skills = loadSkills();
    const prompt = assembleSystemPrompt({ skills });

    expect(prompt).toContain('SELLER PERSONALITY');
    expect(prompt).toContain('VIÑETAS FIJAS');
    expect(prompt).toContain('APERTURA');
    // Personality must appear before sales methodology.
    const persIdx = prompt.indexOf('SELLER PERSONALITY');
    const salesIdx = prompt.indexOf('WHATSAPP SALES SKILL');
    expect(persIdx).toBeGreaterThan(-1);
    expect(salesIdx).toBeGreaterThan(persIdx);
  });

  it('renders referent strategy without exposing referent metadata', () => {
    const prompt = assembleSystemPrompt({ skills: loadSkills() });

    expect(prompt).toContain('ESTRATEGIA PRINCIPAL');
    expect(prompt).toContain('Cuando: cliente comparte necesidad');
    // No display name of ANY loaded pack may reach the prompt.
    for (const name of getReferentDisplayNames()) {
      expect(prompt).not.toContain(name);
    }
  });

  it('orders referents by weight and renders sub-threshold packs as summary only', () => {
    const { profile, referents } = getSalesComposition();
    const block = renderReferentStrategies();
    const sorted = [...profile.referents].sort((a, b) => b.weight - a.weight);

    expect(block.indexOf('ESTRATEGIA PRINCIPAL')).toBeLessThan(block.indexOf('ESTRATEGIA COMPLEMENTARIA'));
    expect(block.split('ESTRATEGIA ').length - 1).toBeLessThanOrEqual(profile.renderRules.maxReferents);

    const lowest = sorted[sorted.length - 1];
    if (lowest.weight < profile.renderRules.fullContentMinWeight) {
      const pack = referents.get(lowest.packId)!;
      expect(block).toContain(pack.summary);
      expect(block).not.toContain(pack.keyPoints[0].do);
    }
  });

  it('excludes zero-weight referents from the rendered block', () => {
    const { referents } = getSalesComposition();
    const pack = referents.get('referent.b')!;
    const block = renderReferentStrategies({
      referents,
      profile: {
        profileId: 'test',
        version: 1,
        referents: [
          { packId: 'referent.b', weight: 50 },
          { packId: 'referent.g', weight: 0 },
        ],
        entryStrategies: {
          cold: [{ packId: 'referent.b', weight: 50 }],
          funnel: [{ packId: 'referent.b', weight: 50 }],
          retargeting: [{ packId: 'referent.b', weight: 50 }],
        },
        renderRules: { fullContentMinWeight: 10, maxReferents: 4 },
        tokenBudget: { systemPromptMaxTokens: 13000 },
      },
    });

    expect(block).toContain(pack.keyPoints[0].do);
    expect(block).not.toContain(referents.get('referent.g')!.summary);
  });

  it('rejects a profile that references a missing referent pack', () => {
    expect(() => assertReferentPacksExist({
      profileReferentIds: ['referent.does-not-exist'],
      available: new Set(['referent.b']),
    })).toThrow(/referent.does-not-exist/);
  });

  it('rejects remote attribution that does not match the local profile and packs', () => {
    const { profile, referents } = getSalesComposition();
    const sources = Object.fromEntries(
      [...referents.keys()].map(packId => [packId, { role: 'test', sourceLabel: 'Private Source' }]),
    );

    expect(() => assertReferentAttributionMatches({ profileId: 'other-profile', version: profile.version, sources }))
      .toThrow(/does not match/);
    delete sources['referent.a'];
    expect(() => assertReferentAttributionMatches({ profileId: profile.profileId, version: profile.version, sources }))
      .toThrow(/missing=\[referent.a\]/);
    expect(() => assertReferentAttributionMatches({
      profileId: profile.profileId,
      version: profile.version + 1,
      sources: Object.fromEntries(
        [...referents.keys()].map(packId => [packId, { role: 'test', sourceLabel: 'Private Source' }]),
      ),
    })).toThrow(/version/);
  });

  it('renders the REGRESO cue and drops CONTINUACION on a return turn', () => {
    const prompt = assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      lang: 'es',
      collectedFields: { personas: 2, plan: 'core_2d1n_chivor' },
      returning: 'hace 3 días · plan=core_2d1n_chivor · frenos=transporte',
    });

    expect(prompt).toContain('REGRESO: hace 3 días');
    expect(prompt).toContain('LO QUE YA SABEMOS DE ESTE CLIENTE');
    expect(prompt).not.toContain('CONTINUACION:');
  });

  it('keeps both the reopen compliance cue and REGRESO on a return after opt-out', () => {
    const prompt = assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      lang: 'es',
      returning: 'hace 5 días · sin plan guardado',
      followupReopenedThisTurn: true,
    });

    expect(prompt).toContain('REGRESO: hace 5 días');
    expect(prompt).toContain('CONVERSACION REACTIVADA POR EL CLIENTE');
  });

  it('renders REGRESO without an ad code', () => {
    const prompt = assembleSystemPrompt({ skills: withLivePricing(loadSkills()), lang: 'es', returning: 'hace 4 días · sin plan guardado' });

    expect(prompt).toContain('REGRESO: hace 4 días');
  });

  it('keeps CONTINUACION on a same-session turn without REGRESO', () => {
    const prompt = assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      lang: 'es',
      collectedFields: { personas: 2, plan: 'core_2d1n_chivor' },
    });

    expect(prompt).toContain('CONTINUACION:');
    expect(prompt).not.toContain('REGRESO: hace');
  });

  it('a duration two plans share lists every plan, never "that duration is one plan"', () => {
    const cue = (latestCustomerMessage: string, collectedFields: Record<string, unknown> = { site: 'chivor' }): string =>
      /DURACION COMPARTIDA:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields, latestCustomerMessage }))?.[0] ?? '';
    const opener = cue('D04 Hola, quiero ir en carro al plan 2D/1N en la mina de Chivor. ¿Fechas?');
    const [shared, alternative = ''] = opener.split('Obligatorio en esta misma respuesta');
    expect(shared).toMatch(/\bCORE\b/);
    expect(shared).toMatch(/\bPRIME\b/);
    expect(shared).not.toMatch(/\bBASIC\b/);
    // Handoff 2026-11-18: the day plan is an alternative only when the customer asked for one.
    expect(alternative).not.toMatch(/\bBASIC\b/);
    expect(cue('quiero el 2D/1N o algo de un solo día').split('Obligatorio en esta misma respuesta')[1] ?? '').toMatch(/\bBASIC\b/);
    expect(cue('Quiero algo de 2 días y 1 noche')).toMatch(/\bPRIME\b/);
    expect(cue('quiero el pasadía 1D/0N')).toBe('');
    expect(cue('quiero el 2D/1N', { site: 'chivor', plan: 'core_2d1n_chivor' })).toBe('');
    expect(cue('Hola, quiero información')).toBe('');
  });

  // A bare "día" used to count as a day-trip request, so a date question brought BASIC back.
  it.each([
    ['¿hay pasadía?', true], ['algo sin noche', true], ['solo tenemos un día', false], ['ida y vuelta el mismo día?', true],
    ['está muy caro', true], ['is there a day trip?', true], ['something cheaper', true], ['one-day option?', true],
    ['¿qué día salen?', false], ['el día 28 nos sirve', false], ['buen día', false], ['what day do you leave?', false],
    ['somos 2', false], [null, false],
  ] as const)('day-plan intent in %j is %s', (message, expected) => {
    expect(dayPlanRequested(message)).toBe(expected);
  });

  it('first reply to an ad lead carries the APERTURA cue and never a price anchor', () => {
    const line = (input: Parameters<typeof assembleSystemPrompt>[0]): string =>
      /APERTURA DE ANUNCIO: primer mensaje[^\n]*/.exec(assembleSystemPrompt(input))?.[0] ?? '';
    const base = { skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor' } } as const;
    const cold = line({ ...base, entryMarker: { code: 'C01', temperature: 'cold' }, adOpeningTurn: true });
    expect(cold).toMatch(/por su cuenta, en pareja o en grupo/);
    expect(cold).toMatch(/Sin precios/);
    expect(cold).toContain('no hace falta que sepa de esmeraldas');
    expect(line({ ...base, entryMarker: { code: 'R01', temperature: 'retargeting' }, adOpeningTurn: true })).not.toBe('');
    expect(line({ ...base, entryMarker: null, adOpeningTurn: true })).not.toBe('');
    expect(line({ ...base, entryMarker: { code: 'C01', temperature: 'cold' } })).toBe('');
    expect(line({ ...base, entryMarker: { code: 'C01', temperature: 'cold' }, adOpeningTurn: true, returning: 'hace 4 dias' })).toBe('');
    const prompt = assembleSystemPrompt({ ...base, entryMarker: { code: 'C01', temperature: 'cold' }, adOpeningTurn: true });
    expect(prompt).not.toMatch(/PRECIO DESDE|PRICE ANCHOR/);
  });

  it('a price asked before the group is known is quoted per plan for that group, from the catalog', () => {
    const line = (personas: number, extra: Partial<Parameters<typeof assembleSystemPrompt>[0]> = {}): string =>
      /PRECIO PEDIDO SIN PLAN:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas }, pendingPriceQuestion: true, ...extra }))?.[0] ?? '';
    const solo = line(1);
    expect(solo).toMatch(/CORE[^|]*\$620\.000/);
    expect(solo).toMatch(/PRIME[^|]*\$960\.000/);
    expect(solo).not.toMatch(/370\.000|550\.000|670\.000/);
    expect(solo).not.toMatch(/480\.000|740\.000/);
    expect(solo).toMatch(/PUNTO DE INICIO: [^\n]*Chivor/);
    expect(solo).toMatch(/CORE: \$[\d.]+ COP \(recomendado\)/);
    expect(solo).toMatch(/Obligatorio: conserva la etiqueta "recomendado" que trae el total de CORE/);
    expect(solo).not.toMatch(/menciona primero/);
    expect(solo).toMatch(/Obligatorio: sin acuse inicial [^;]*; la respuesta empieza directamente con una frase de valor \(lo que incluye, en palabras de cliente: [^)]*\)[^.]*con a lo sumo tres de esas cosas, sin lista y sin cifras/);
    expect(solo).not.toMatch(/\(anticipo/);
    expect(solo).toMatch(/no menciones anticipo/);
    expect(solo).toMatch(/Un solo párrafo, máximo 350 caracteres/);
    const english = /PRECIO PEDIDO SIN PLAN:[^\n]*/.exec(assembleSystemPrompt({ skills: loadSkills(), lang: 'en', collectedFields: { site: 'chivor', personas: 1 }, pendingPriceQuestion: true, entryMarker: { code: 'C01', temperature: 'cold' } }))?.[0] ?? '';
    expect(english).toMatch(/Give all these totals now.*Maximum 320 characters/);
    expect(solo).toContain('Tras cada total, a lo sumo cuatro palabras con su diferencia');
    expect(solo).toContain('Esa pregunta va en máximo 8 palabras, sin repetir las diferencias');
    // Named plans are quoted as asked; one missing at the site quotes nothing (never a partial comparison).
    const named = line(2, { requestedPlanIds: ['prime_2d1n_chivor', 'core_2d1n_chivor'] });
    expect(named).toMatch(/PRIME: \$1\.700\.000 COP \| CORE: \$950\.000 COP \(recomendado\)\./);
    expect(named).not.toContain('BASIC');
    expect(line(2, { requestedPlanIds: ['core_2d1n_chivor', 'prime_2d1n_coscuez'] })).toBe('');
    const couple = line(2);
    expect(couple).toMatch(/CORE[^|]*\$950\.000/);
    expect(couple).toMatch(/PRIME[^|]*\$1\.700\.000/);
    expect(line(2, { lang: 'en' })).toMatch(/2 people[^\n]*\$950,000[^\n]*\$1,700,000/);
    expect(line(2, { pendingPriceQuestion: false })).toBe('');
    expect(line(2, { priceGiven: true })).toBe('');
    expect(line(2, { returning: 'hace 4 dias' })).toBe('');
    expect(line(2, { collectedFields: { site: 'chivor', personas: 2, plan: 'core_2d1n_chivor' } })).toBe('');
    const gated = assembleSystemPrompt({ skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', personas: 2 }, pendingPriceQuestion: true });
    expect(gated).not.toContain('PRICE GATE ACTIVO:');
    expect(gated).not.toContain('OPCIONES DE PLAN ESTE TURNO:');
  });

  it('answers an English booking question before asking for the specific departure', () => {
    const input = {
      skills: loadSkills(), lang: 'en', priceGiven: true,
      collectedFields: { plan: 'core_2d1n_chivor', personas: 2, fecha: 'January' },
      latestCustomerMessage: 'How can I book for January?',
    };
    const prompt = assembleSystemPrompt(input);
    expect(prompt).toMatch(/T8 BEFORE DATE SELECTION:.*checks availability.*deposit.*method names only/);
    expect(prompt).not.toMatch(/PRECIO YA ENTREGADO:.*solo fechas/);
    expect(assembleSystemPrompt({ ...input, latestCustomerMessage: 'What dates are there in January?' })).not.toContain('T8 BEFORE DATE SELECTION:');
    expect(assembleSystemPrompt({ ...input, collectedFields: { ...input.collectedFields, fecha: 'January 9' } })).not.toContain('T8 BEFORE DATE SELECTION:');
  });

  it('never tells the ad opener the conversation is already advanced', () => {
    const input = { skills: loadSkills(), lang: 'es', collectedFields: { site: 'chivor', idioma: 'es', dateStatus: 'unasked' } } as const;
    expect(assembleSystemPrompt({ ...input, entryOpeningTurn: true, adOpeningTurn: true })).not.toContain('CONTINUACION:');
    expect(assembleSystemPrompt(input)).toContain('CONTINUACION:');
  });

  it('renders campaign strategy without exposing referent names', () => {
    const prompt = assembleSystemPrompt({
      skills: withLivePricing(loadSkills()),
      lang: 'es',
      entryMarker: { code: 'R01', temperature: 'retargeting' },
      priorContext: 'historial local disponible; plan=core_2d1n_chivor · precio ya entregado',
    });

    expect(prompt).toContain('ENTRADA: retargeting (R01)');
    expect(prompt).toContain('CONTEXTO PREVIO: historial local disponible');
    const retargetPack = getEntrySalesComposition('retargeting').profile.referents[0].packId;
    expect(prompt).toContain('Continúa desde los últimos datos confirmados sin repetir.');
    expect(prompt).toContain('Estructura clara: (1) valida lo dicho, (2) suma un dato factual, (3) cierra con un siguiente paso específico.');
    expect(prompt).toContain('Resume en una línea: grupo + plan + lo que falta (validar disponibilidad y pago).');
    expect(retargetPack).toBe('referent.h');
    expect(prompt).not.toContain('Private Source H');
  });

  it('lists the emojis already used in the thread so the model rotates', () => {
    const skills = loadSkills();
    const prompt = assembleSystemPrompt({ skills, lang: 'es', usedEmojis: ['🙌', '🌿'] });

    expect(runtimeSection(prompt)).toContain(`${USED_EMOJIS_RUNTIME_LABEL}: 🙌 🌿`);
    expect(runtimeSection(prompt)).toContain('no repitas ninguno de estos');
  });

  // The skills tell the model to consult this RUNTIME block by name. Renaming the
  // constant without updating them would point the instruction at nothing.
  it('keeps the emoji-rotation label in sync with the prompt skills that cite it', () => {
    const promptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'prompts');
    for (const file of ['seller-personality.skill.md', 'whatsapp-sales.skill.md']) {
      expect(readFileSync(join(promptsDir, file), 'utf-8')).toContain('EMOJIS YA USADOS');
    }
    expect(USED_EMOJIS_RUNTIME_LABEL).toContain('EMOJIS YA USADOS');
  });

  // Asserted against the RUNTIME section only: the static personality skill also
  // mentions the phrase (it tells the model where the list comes from), so a
  // whole-prompt negative assertion would be vacuous.
  it('adds no emoji-rotation line when nothing was used yet', () => {
    const skills = loadSkills();
    expect(runtimeSection(assembleSystemPrompt({ skills, lang: 'es', usedEmojis: [] }))).not.toContain('EMOJIS YA USADOS');
    expect(runtimeSection(assembleSystemPrompt({ skills, lang: 'es' }))).not.toContain('EMOJIS YA USADOS');
  });

  // The proactive consent cue is pushed last on purpose so it overrides sales-turn
  // cues; the rotation line must not displace it.
  it('keeps the consent-ask cue after the emoji-rotation line', () => {
    const skills = loadSkills();
    const prompt = assembleSystemPrompt({
      skills, lang: 'es', usedEmojis: ['🙌'], proactiveMode: 'consent_ask',
    });

    expect(prompt.indexOf('EMOJIS YA USADOS')).toBeLessThan(prompt.indexOf('ESTADO DE TURNO: PERMISO-SEGUIMIENTO'));
  });

  // Scoped to the §PERMISO-SEGUIMIENTO body on purpose: a bare `prompt.toContain`
  // matches anywhere in a ~94k-char Spanish prompt, so it passes even if the rule
  // is deleted from this section. See mdSection().
  it('requires an explicit permission close and forbids inviting a decline', () => {
    const section = mdSection(
      assembleSystemPrompt({ skills: loadSkills(), lang: 'es', proactiveMode: 'consent_ask' }),
      '### PERMISO-SEGUIMIENTO (',
    );

    expect(section).toContain('permiso explícito');
    expect(section).toContain('UNA sola pregunta explícita');
    expect(section).toContain('WhatsApp');
    // The ask must be answerable with a bare affirmation, which is what
    // classifyConsentReply() can actually recognise.
    expect(section).toContain('"sí" suelto');
    expect(section).toContain('Nunca asumas el permiso');
    // Guard restored after review: `declined` never auto-reopens (AGENTS.md
    // invariant 10), so an invited "no" permanently kills follow-up.
    expect(section).toContain('no invites a un "no"');
    expect(section).not.toContain('te revise disponibilidad en otro mes');
    // Sales policy (owner, 2026-11-01): the ask never offers an exit from contact,
    // and the motives are named as statements, not questions.
    expect(section).toContain('Nunca ofrezcas dejar de recibir mensajes');
    expect(section).toContain('sin signos de interrogación');
  });

  it('keeps the post-stop variant consistent with the permission close', () => {
    const section = mdSection(
      assembleSystemPrompt({ skills: loadSkills(), lang: 'es', proactiveMode: 'consent_ask', reaskAfterOptOut: true }),
      '### PERMISO-SEGUIMIENTO-POST-PARADA',
    );

    // The variant cites the base section; it must not cite a rule the base no
    // longer has ("pregunta de beneficio" was the pre-permission wording).
    expect(section).toContain('pregunta de permiso');
    expect(section).not.toContain('pregunta de beneficio');
    // A post-stop lead is the most likely to decline, so the exit door that used
    // to live here must stay removed and stay explicitly banned.
    expect(section).toContain('prohibición de invitar a un "no"');
    // The blocker statement is for an ordinary silence, not for a customer who once asked to stop.
    expect(section).toContain('no** nombres motivos');
    expect(section).not.toContain('lo dejamos así');
  });

  it('asks for the post-stop variant only when re-asking after an opt-out', () => {
    const skills = loadSkills();
    const plain = runtimeSection(assembleSystemPrompt({ skills, lang: 'es', proactiveMode: 'consent_ask' }));
    const reask = runtimeSection(assembleSystemPrompt({
      skills, lang: 'es', proactiveMode: 'consent_ask', reaskAfterOptOut: true,
    }));

    expect(plain).not.toContain('POST-PARADA');
    expect(reask).toContain('POST-PARADA');
    // The variant is ADDITIVE: dropping the base section is what let the model
    // omit the mandatory marker.
    expect(reask).toContain('§PERMISO-SEGUIMIENTO');
    expect(reask).toContain('[[FOLLOWUP_CONSENT]]');
    // Blockers are named on an ordinary silence only, never to a customer who asked to stop.
    expect(plain).toContain('no nombres uno que ya resolvio');
    expect(reask).toContain('No nombres motivos de no seguir');
    expect(reask).not.toContain('no nombres uno que ya resolvio');
  });

  // The output contract must be the LAST thing the model reads, ending on the
  // literal token it has to emit. Anything appended after it puts text between the
  // contract and the marker.
  describe('consent ask — output contract placement', () => {
    const skills = loadSkills();
    const variants = {
      base: { proactiveMode: 'consent_ask' as const },
      retry: { proactiveMode: 'consent_ask' as const, consentAskRetryInstruction: true },
      postStop: { proactiveMode: 'consent_ask' as const, reaskAfterOptOut: true },
      // These two cues are pushed after the consent block in source order.
      consentAccepted: { proactiveMode: 'consent_ask' as const, consentAcceptedThisTurn: true },
      reopened: { proactiveMode: 'consent_ask' as const, followupReopenedThisTurn: true },
    };

    it.each(Object.entries(variants))('ends the whole prompt with the marker (%s)', (_label, extra) => {
      const prompt = assembleSystemPrompt({ skills, lang: 'es', ...extra });

      expect(prompt.trimEnd().endsWith('[[FOLLOWUP_CONSENT]]')).toBe(true);
    });

    it('states the consequence of omitting the marker', () => {
      const runtime = runtimeSection(assembleSystemPrompt({ skills, lang: 'es', proactiveMode: 'consent_ask' }));

      expect(runtime).toContain('FORMATO OBLIGATORIO DE ESTE TURNO');
      expect(runtime).toContain('se descarta');
    });

    // The root cause of the production exhaustion: the input signal used to be
    // `[[PROACTIVE_FOLLOWUP_CONSENT_TURN]]`, so the turn carried two identically
    // shaped `[[…]]` tokens with opposite instructions and the model dropped both.
    it('keeps the input signal out of the [[...]] namespace', () => {
      const runtime = runtimeSection(assembleSystemPrompt({ skills, lang: 'es', proactiveMode: 'consent_ask' }));

      expect(runtime).not.toContain('[[PROACTIVE_FOLLOWUP_CONSENT_TURN]]');
      expect(runtime).toContain('SYSTEM_EVENT: PROACTIVE_FOLLOWUP_CONSENT_TURN');
      // The only bracketed token KIND in a consent-ask runtime is the one to emit.
      // It legitimately appears several times (state cue, direction note, contract).
      expect([...new Set(runtime.match(/\[\[[A-Z_:]+/g))]).toEqual(['[[FOLLOWUP_CONSENT']);
    });

    it('spells out which token is input and which is output', () => {
      const runtime = runtimeSection(assembleSystemPrompt({ skills, lang: 'es', proactiveMode: 'consent_ask' }));

      expect(runtime).toContain('Distinción de control');
      expect(runtime).toContain('ENTRADA');
      expect(runtime).toContain('SALIDA');
    });

    it('adds no output contract to an ordinary inbound turn', () => {
      const runtime = runtimeSection(assembleSystemPrompt({ skills, lang: 'es' }));

      expect(runtime).not.toContain('FORMATO OBLIGATORIO DE ESTE TURNO');
      expect(runtime).not.toContain('[[FOLLOWUP_CONSENT]]');
    });
  });

  it('adds consent correction guidance only on retry attempts', () => {
    const skills = loadSkills();
    const first = runtimeSection(assembleSystemPrompt({
      skills, lang: 'es', proactiveMode: 'consent_ask',
    }));
    const retry = runtimeSection(assembleSystemPrompt({
      skills, lang: 'es', proactiveMode: 'consent_ask', consentAskRetryInstruction: true,
    }));

    expect(first).not.toContain('CORRECCION PERMISO:');
    expect(retry).toContain('CORRECCION PERMISO:');
    expect(retry).toContain('[[FOLLOWUP_CONSENT]]');
  });

  // A reask flag on an ordinary inbound turn must not smuggle a proactive
  // permission cue into a normal sales reply.
  it('ignores reaskAfterOptOut when the turn is not a consent ask', () => {
    const skills = loadSkills();
    const runtime = runtimeSection(assembleSystemPrompt({ skills, lang: 'es', reaskAfterOptOut: true }));

    expect(runtime).not.toContain('POST-PARADA');
    expect(runtime).not.toContain('ESTADO DE TURNO: PERMISO-SEGUIMIENTO');
  });

  // The consent ask has to be able to reference real context, but the model may
  // only see what the customer actually gave us. Plan ids come from the registry:
  // an invented id would make the assertion pass while encoding a nonexistent
  // product in the suite.
  describe('consent ask — carried context', () => {
    const skills = loadSkills();
    const planId = getActiveExperience(skills).plans[0].id;

    it('carries the collected context the ask is allowed to reference', () => {
      const runtime = runtimeSection(assembleSystemPrompt({
        skills, lang: 'es', proactiveMode: 'consent_ask',
        collectedFields: { plan: planId, personas: 2, fecha: '14 de noviembre' },
      }));

      expect(runtime).toContain(`PLAN ACTIVO: ${planId}`);
      expect(runtime).toContain('personas: 2');
      expect(runtime).toContain('fecha: 14 de noviembre');
      expect(runtime).toContain('ESTADO DE TURNO: PERMISO-SEGUIMIENTO');
    });

    // With nothing collected the ask still has to run, and RUNTIME must not
    // fabricate a plan/date for the model to "remember".
    it('still asks when no context was collected, inventing none', () => {
      const runtime = runtimeSection(assembleSystemPrompt({
        skills, lang: 'es', proactiveMode: 'consent_ask', collectedFields: {},
      }));

      expect(runtime).toContain('ESTADO DE TURNO: PERMISO-SEGUIMIENTO');
      expect(runtime).toContain('[[FOLLOWUP_CONSENT]]');
      expect(runtime).not.toContain('PLAN ACTIVO:');
      expect(runtime).not.toContain('LO QUE YA SABEMOS');
    });

    // Collected fields alone would otherwise leave the sales-turn cues in play;
    // the consent cue is pushed last precisely so it overrides them.
    it('suppresses the sales script even when the lead looks qualified', () => {
      const runtime = runtimeSection(assembleSystemPrompt({
        skills, lang: 'es', proactiveMode: 'consent_ask',
        collectedFields: { plan: planId, personas: 2, fecha: '14 de noviembre' },
        priceGiven: true, dateSelectedThisTurn: true,
      }));

      expect(runtime).toContain('Prohibido preguntar por fecha, plan, precio, personas, reserva o pago');
      expect(runtime.indexOf('ESTADO DE TURNO: PERMISO-SEGUIMIENTO'))
        .toBeGreaterThan(runtime.indexOf('PLAN ACTIVO:'));
    });
  });

});

/** Only the per-turn RUNTIME block, so assertions cannot match the static skills. */
function runtimeSection(prompt: string): string {
  const marker = '\nRUNTIME:';
  const idx = prompt.lastIndexOf(marker);
  return idx === -1 ? '' : prompt.slice(idx + marker.length);
}

/**
 * A single `###` block of a skill MD, so a rule assertion cannot be satisfied by
 * a coincidental match elsewhere in the ~94k-char assembled prompt.
 */
function mdSection(prompt: string, heading: string): string {
  const start = prompt.indexOf(heading);
  expect(start, `section not found: ${heading}`).toBeGreaterThan(-1);
  const rest = prompt.slice(start + heading.length);
  const end = rest.indexOf('\n### ');
  return end === -1 ? rest : rest.slice(0, end);
}

function withLivePricing(skills: Skills): Skills {
  const exp = skills.andeanScapes.experiences[0];
  const orig = exp.pricing;
  exp.pricing = {
    currency: 'COP',
    lastUpdated: '2026-01-01',
    items: [
      {
        id: 'couple',
        planId: exp.plans[0]?.id ?? 'plan_a',
        label: 'Pareja',
        couplePrice: 1_000_000,
        peopleIncluded: 2,
        publiclyShow: true,
      },
      {
        id: 'solo',
        planId: exp.plans[0]?.id ?? 'plan_a',
        label: 'Individual',
        pricePerPerson: 550_000,
        publiclyShow: true,
      },
    ],
    botRules: ['REMOTE: test rule', ...orig.businessRules],
    businessRules: orig.businessRules,
  };
  exp.availability = {
    ...exp.availability,
    botRule: 'Use published dates only.',
    availableDates: [
      { date: '2099-08-17', status: 'available', slotsApprox: null },
      { date: '2099-08-18', status: 'limited', slotsApprox: 2 },
    ],
  };
  return skills;
}

function withUnavailablePricing(skills: Skills): Skills {
  return {
    ...skills,
    andeanScapes: {
      ...skills.andeanScapes,
      experiences: skills.andeanScapes.experiences.map((experience, index) =>
        index === 0
          ? {
              ...experience,
              pricing: {
                ...experience.pricing,
                items: [],
                botRules: [PRICING_NOT_AVAILABLE],
              },
              availability: {
                ...experience.availability,
                availableDates: [],
                botRule: AVAILABILITY_NOT_AVAILABLE,
              },
            }
          : experience,
      ),
    },
  };
}
