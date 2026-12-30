import { normalizeText } from './language-service.js';

// The customer wants a person, or asks whether this is a bot. Pure text matching on
// normalizeText() output (lowercase, no accents or punctuation).

const AI_WORD = '(?:ia|ai|bots?|chatbots?|robots?|contestador|maquinas?|inteligencia artificial|asistente virtual|artificial intelligence)';
const PERSON_ES = '(?:(?:un|una|uu|algun|alguna|la|el) )?(?:humano|humana|persona|asesor|asesora|agente|encargado|encargada|alguien)';
const PERSON_EN = '(?:a |an )?(?:real |actual )?(?:human|person|agent|someone|somebody)';
const ANSWER_ES = '(?:atienda|atiende|responda|responde|conteste|contesta|escriba)';
const TALK_ES = '(?:hablar|comunicarme|comunicarnos|conversar|chatear) con';
const TRANSFER_ES = '(?:pas[ea]me|pasenme|pasarme|comuni(?:ca|que)me|(?:me|nos) (?:pasas?|pasan|comunicas?|comunican|(?:puede|puedes|pueden) (?:pasar|comunicar))) con';
const NOT_EN = '(?:don t|do not|not)';

/** "No necesito hablar con un asesor", "prefiero no hablar con un humano". */
const DECLINED_PERSON = new RegExp(
  `\\b(?:(?:no (?:quiero|necesito|hace falta|es necesario)|prefiero no)(?: que me ${ANSWER_ES}| ${TALK_ES})? ${PERSON_ES}|${NOT_EN} (?:want|need)(?: to)?(?: (?:talk|speak|chat) (?:to|with))? ${PERSON_EN})\\b`,
  'g',
);

/**
 * The customer checks with someone on their own side: "déjame hablar con la persona con la que
 * pienso ir" (live 2026-07-26). "La persona con la que hablé ayer" is ours, and so is "un asesor
 * antes de pagar", so the plain "antes de" form needs "tengo que / voy a / déjame".
 */
const OWN_SIDE = new RegExp([
  `\\b${TALK_ES} ${PERSON_ES} (?:(?:con (?:la|el) (?:que|cual)|con quien)(?: (?:yo|me|nos|pienso|pensamos|quiero|queremos|vamos a|voy a))* (?:ir|irme|viajar|viaj[oe]|viajamos|viajaria|voy|vamos|iria|iriamos)|que (?:me acompana\\w*|viaja(?:ria)? conmigo|va conmigo|iria conmigo)|(?:de|en) (?:mi(?! (?:idioma|lengua|pais))|nuestra|nuestro|casa|la familia))\\b`,
  `\\b(?:tengo que|tenemos que|tendria que|debo|voy a|vamos a|dejame|dejeme) ${TALK_ES} (?:una persona|alguien) (?:antes de|primero)\\b`,
  `\\b(?:talk|speak|chat) (?:to|with) (?:the |a )?(?:${PERSON_EN}|person) (?:at home|at work|(?:in|from) my(?! (?:own )?(?:language|country))|i (?:m |am )?(?:travel|traveling|travelling|going|go) with|(?:who is |that is |who s )?(?:traveling|travelling|going|coming) with me)\\b`,
  `\\b(?:have to|need to|gotta|let me) (?:talk|speak|chat) (?:to|with) (?:someone|somebody) (?:before i|before we|first)\\b`,
].join('|'), 'g');

const PERSON_REQUEST = [
  new RegExp(`\\b(?:${TALK_ES}|${TRANSFER_ES}) ${PERSON_ES}\\b`),
  new RegExp(`\\b(?:me|nos) (?:(?:puede|pueden|podria|podrian) )?(?:${ANSWER_ES}|atender|responder|contestar|escribir)(?: por favor)? ${PERSON_ES}\\b`),
  new RegExp(`\\b(?:puede|pueden|podria) (?:atenderme|responderme|contestarme|atendernos) ${PERSON_ES}\\b`),
  new RegExp(`\\b${PERSON_ES} (?:real |de verdad |del equipo )?(?:que )?(?:me|nos) ${ANSWER_ES}\\b`),
  new RegExp(`\\b(?:puede|podria) ${PERSON_ES} (?:atenderme|responderme|contestarme|escribirme)\\b`),
  // Only the person itself: "un guía humano" and "un asesor de esmeraldas" are about the trip.
  /\b(?:quiero|quisiera|prefiero|necesito|espero a|esperare a|me gustaria) (?:a )?(?:un|una) (?:humano|humana|persona real|persona de verdad|asesor|asesora)\b(?! (?:de|en)\b)/,
  /^(?:un |una |a )?(?:humano|humana|persona real|asesor|asesora|agente|human|real person|agent)(?: por favor| porfa| please)?$/,
  // "someone who has been there" is a reference request, not a handover.
  new RegExp(`\\b(?:talk|speak|chat) (?:to|with) ${PERSON_EN}\\b(?! (?:who|that)\\b)`),
  /\b(?:want|need|prefer|rather have) (?:a |an )?(?:real |actual )?(?:human|real person|actual person|live agent)\b(?! guide)/,
  /\b(?:can|could) (?:someone|somebody|a person|a human)(?: from (?:your|the) team)? (?:contact|call|text|answer|write to|talk to) me\b/,
  // "No me interesa que me atienda IA": live 2026-08-17 it got the Instagram goodbye.
  new RegExp(`\\b(?:no (?:me )?(?:interesa|quiero|gusta|deseo)|odio) (?:${TALK_ES}|que me ${ANSWER_ES}) (?:un |una |la )?${AI_WORD}\\b`),
  new RegExp(`\\b(?:${NOT_EN} (?:want|like)|hate)(?: to)? (?:talk|talking|speak|speaking|chat|chatting|deal|dealing) (?:to|with) (?:a |an )?${AI_WORD}\\b`),
  /\b(?:no (?:quiero|me gustan?)|odio|(?:don t|do not) (?:want|like)|hate) (?:un |los |la |a )?(?:ia|ai|bots?|chatbots?|robots?)\b/,
  // "me perdieron como cliente dejando que un bot conteste" (live 2026-08-08).
  new RegExp(`\\bque (?:un |una |la )?${AI_WORD} (?:me |nos )?${ANSWER_ES}\\b`),
];

/** The message names a bot or an AI: the reply must not dodge it. */
export function mentionsAssistant(text: string): boolean {
  return new RegExp(`\\b${AI_WORD}\\b`).test(normalizeText(text));
}

const IDENTITY_QUESTION = /\b(?:(?:eres|sos|es usted|esto es|hablo con|hablando con|chateando con|si es|are you|is this|talking to|speaking with|chatting with)(?: (?:un|una|a|an|real|con|solo|just))* (?:ia|ai|bot|chatbot|robot|inteligencia artificial|asistente virtual|humano|humana|human|persona real|persona de verdad|real person)|(?:eres|es usted|hablo con|hablando con|chateando con|are you|talking to) (?:una persona|a person))\b/;

/** "¿Eres un bot?", "¿eres una persona real?": answered honestly, without paging anyone. */
export function asksIfBot(text: string): boolean {
  return IDENTITY_QUESTION.test(normalizeText(text));
}

/**
 * The customer wants a person instead of the assistant. Asking whether this is a bot is not a
 * request: the model answers that one honestly and keeps going.
 */
export function isPersonRequest(text: string): boolean {
  const norm = normalizeText(text).replace(DECLINED_PERSON, ' ').replace(OWN_SIDE, ' ').trim();
  return PERSON_REQUEST.some(pattern => pattern.test(norm));
}

/** The customer will check with their own companion or family: a pause, never a handover. */
export function consultsOwnPerson(text: string): boolean {
  return normalizeText(text).search(OWN_SIDE) >= 0 && !isPersonRequest(text);
}

/**
 * "¿Me puede atender una persona?" names us, not a traveller: it stored a group of 1 and the
 * couple was then quoted for one. Same for the person the customer will consult. "Para una persona" stays a headcount.
 */
export function withoutPersonOnOurSide(text: string): string {
  return isPersonRequest(text) || asksIfBot(text) || consultsOwnPerson(text)
    ? text.replace(/(?<!\b(?:para|somos|soy|voy)\s+)\b(?:una\s+(?:persona|humana|asesora|ia|m[aá]quina)|un\s+(?:bot|chatbot|robot|humano|asesor|agente))\b/gi, '')
    : text;
}

// Names a person on purpose: "¿siga con el equipo la validación del cupo?" is a booking
// question, and its "sí" must stay a booking answer.
const PERSON_OFFER = /\b(?:pase|paso|comunique|comunico|hables|hablar|siga|sigas) con (?:una persona|un humano|un asesor|una asesora|alguien)\b|\b(?:una persona|un humano|alguien)(?: del equipo)? (?:te|le|les) (?:atienda|escriba|responda|llame)\b|\b(?:put you through to|connect you (?:to|with)|(?:talk|speak) (?:to|with)) (?:a |an )?(?:real )?(?:person|human|someone)\b/;

/** The bot's own question offered to bring a person into the chat. */
export function offersPerson(assistantQuestion: string): boolean {
  return PERSON_OFFER.test(normalizeText(assistantQuestion));
}
