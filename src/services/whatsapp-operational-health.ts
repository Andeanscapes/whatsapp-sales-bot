import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { isDynamicDataFresh } from './skill-loader.js';
import { getLlmModelSpec, isLlmModelConfigured, llmAliasesInUse, llmCredential, type LlmModelSpec } from './llm/llm-models.js';

const DIAG_TIMEOUT_MS = 10_000;
const OPS_MONITOR_MS = 15 * 60 * 1000;
const ONCE_COOLDOWN_MS = 60 * 60 * 1000;
const PLACEHOLDER_PUBLIC_BASE_URL = 'https://bot.yourdomain.com';

type OpsKind = 'whatsapp' | 'deepseek' | 'openai' | 'dynamic' | 'webhook' | 'system' | `llm:${string}`;
type ServiceStatus = 'OK' | 'ERROR' | 'deshabilitado' | 'no configurado' | 'sin chequeo';

interface WhatsAppApiHealth {
  phoneLookupOk: boolean;
  wabaLookupOk: boolean;
  configuredPhoneFound: boolean;
}

interface WhatsAppApiFailure {
  operation: string;
  status?: number;
}

interface ActiveIncident {
  detail: string;
}

const activeIncidents = new Map<OpsKind, ActiveIncident>();
const failureInFlight = new Set<OpsKind>();
const recoveryInFlight = new Set<OpsKind>();
const onceCooldownUntil = new Map<string, number>();

/**
 * Only infra/auth outages page the owner. Per-message client errors (400 bad
 * recipient, outside 24h window, invalid payload) are expected and must not flap
 * ERROR ↔ RECUPERADA alerts when other sends succeed.
 */
export function isOperationalWhatsAppFailure(status?: number): boolean {
  if (status === undefined) return true;
  if (status === 401 || status === 403 || status === 429) return true;
  if (status >= 500) return true;
  return false;
}

function failureLabel(failure: WhatsAppApiFailure): string {
  if (failure.status === 401 || failure.status === 403) return 'autorizacion rechazada';
  if (failure.status === 429) return 'limite de API alcanzado';
  if (failure.status && failure.status >= 500) return 'error temporal de Meta';
  return failure.status ? `HTTP ${failure.status}` : 'conexion con Meta fallida';
}

async function sendOwnerOperationalMessage(message: string): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    logger.warn('[OPS] Telegram owner chat unavailable; operational notification not sent');
    return false;
  }

  try {
    // Dynamic import avoids load-time cycle:
    // operational-health → telegram-bot → commands → response-engine → deepseek → operational-health
    const { sendTelegramMessage } = await import('./telegram-bot.js');
    await sendTelegramMessage(env.TELEGRAM_CHAT_ID, message);
    return true;
  } catch (err) {
    logger.warn({ err }, '[OPS] Telegram operational notification failed');
    return false;
  }
}

async function openIncident(kind: OpsKind, message: string, detail: string): Promise<void> {
  if (activeIncidents.has(kind) || failureInFlight.has(kind)) return;
  failureInFlight.add(kind);
  try {
    const delivered = await sendOwnerOperationalMessage(message);
    if (delivered) activeIncidents.set(kind, { detail });
  } finally {
    failureInFlight.delete(kind);
  }
}

async function closeIncident(kind: OpsKind, message: string): Promise<void> {
  if (!activeIncidents.has(kind) || recoveryInFlight.has(kind)) return;
  recoveryInFlight.add(kind);
  try {
    const delivered = await sendOwnerOperationalMessage(message);
    if (delivered) activeIncidents.delete(kind);
  } finally {
    recoveryInFlight.delete(kind);
  }
}

async function reportOnce(key: string, message: string): Promise<void> {
  const until = onceCooldownUntil.get(key) ?? 0;
  if (Date.now() < until) return;
  // Reserve slot immediately so concurrent callers do not double-send.
  onceCooldownUntil.set(key, Date.now() + ONCE_COOLDOWN_MS);
  const delivered = await sendOwnerOperationalMessage(message);
  if (!delivered) onceCooldownUntil.delete(key);
}

export async function reportWhatsAppApiFailure(failure: WhatsAppApiFailure): Promise<void> {
  if (!isOperationalWhatsAppFailure(failure.status)) {
    logger.info(
      { status: failure.status, operation: failure.operation },
      '[OPS] WhatsApp client error ignored for owner alert',
    );
    return;
  }
  await openIncident(
    'whatsapp',
    [
      '❌ WhatsApp API ERROR',
      `Estado: ${failureLabel(failure)}`,
      `Operacion: ${failure.operation}`,
      'Mensajes al cliente pueden no estar siendo enviados. Revisa el token y Meta Business Suite.',
    ].join('\n'),
    failure.operation,
  );
}

export async function reportWhatsAppApiSuccess(): Promise<void> {
  const current = activeIncidents.get('whatsapp');
  if (!current) return;
  await closeIncident(
    'whatsapp',
    [
      '✅ WhatsApp API RECUPERADA',
      `Operacion confirmada: ${current.detail}`,
      'Meta acepto una nueva solicitud del bot.',
    ].join('\n'),
  );
}

export async function reportDeepSeekFailure(detail: string): Promise<void> {
  if (!env.AI_ENABLED) return;
  await openIncident(
    'deepseek',
    [
      '❌ DeepSeek LLM ERROR',
      `Detalle: ${detail}`,
      'El bot usara respuestas de respaldo hasta que la API responda de nuevo.',
    ].join('\n'),
    detail,
  );
}

export async function reportDeepSeekSuccess(): Promise<void> {
  await closeIncident(
    'deepseek',
    [
      '✅ DeepSeek LLM RECUPERADO',
      'La API de DeepSeek acepto una nueva solicitud.',
    ].join('\n'),
  );
}

export async function reportOpenAiFailure(detail: string): Promise<void> {
  if (!env.AI_ENABLED) return;
  await openIncident(
    'openai',
    [
      '❌ OpenAI LLM ERROR',
      `Detalle: ${detail}`,
      env.LLM_AUTO_FAILOVER_ENABLED && env.LLM_FALLBACK_MODEL !== 'none'
        ? `El bot respondera con el modelo de respaldo (${env.LLM_FALLBACK_MODEL}) mientras OpenAI falle.`
        : 'Sin modelo de respaldo: el bot usara respuestas fijas hasta que la API responda.',
    ].join('\n'),
    detail,
  );
}

export async function reportOpenAiSuccess(): Promise<void> {
  await closeIncident(
    'openai',
    [
      '✅ OpenAI LLM RECUPERADO',
      'La API de OpenAI acepto una nueva solicitud.',
    ].join('\n'),
  );
}

/** One owner notice per model and state change, at most hourly. */
export async function reportLlmCircuitChange(alias: string, open: boolean, detail: string): Promise<void> {
  if (!env.AI_ENABLED) return;
  await reportOnce(
    `llm_circuit:${alias}:${open ? 'open' : 'closed'}`,
    open
      ? [`⚠️ Modelo ${alias} pausado`, `Motivo: ${detail}`, 'Las respuestas usan el modelo de respaldo hasta la prueba de recuperacion.'].join('\n')
      : [`✅ Modelo ${alias} disponible de nuevo`, detail].join('\n'),
  );
}

export async function reportLlmBudgetThreshold(provider: string, spentUsd: number, limitUsd: number, period: string): Promise<void> {
  await reportOnce(
    `llm_budget:${provider}:${period}:${new Date().toISOString().slice(0, period === 'mes' ? 7 : 10)}`,
    [
      `💸 Presupuesto IA ${provider} (${period})`,
      `Gastado: $${spentUsd.toFixed(4)} de $${limitUsd.toFixed(2)}`,
      spentUsd >= limitUsd ? 'Limite alcanzado: el trafico pasa al modelo de respaldo.' : 'Cerca del limite.',
    ].join('\n'),
  );
}

export async function reportAiBudgetBlocked(reason: string): Promise<void> {
  // AI intentionally off is a config choice, not a budget incident — never page.
  if (reason === 'ai_disabled') return;
  const day = new Date().toISOString().slice(0, 10);
  await reportOnce(
    `budget:${day}`,
    [
      '💰 AI budget agotado',
      `Motivo: ${reason}`,
      `Dia: ${day}`,
      'El bot usara respuestas de respaldo. Revisa DAILY/MONTHLY_AI_BUDGET_USD y limites de llamadas.',
    ].join('\n'),
  );
}

export async function reportCriticalSystemError(type: string, message: string): Promise<void> {
  const safeType = type.slice(0, 80);
  const safeMessage = message.slice(0, 300);
  await reportOnce(
    `system:${safeType}`,
    [
      '🚨 Error critico del sistema',
      `Tipo: ${safeType}`,
      `Detalle: ${safeMessage}`,
      'Revisa logs del bot / system_errors en SQLite.',
    ].join('\n'),
  );
}

/**
 * A webhook item that produced no message is a candidate lost customer. The
 * route answers 200 before parsing, so Meta never retries and nothing else
 * would ever reveal it. Deduped hourly per reason so a recurring unknown type
 * cannot flood the owner chat.
 */
export async function reportWebhookSkip(reason: string, messageType: string | undefined, fields?: string): Promise<void> {
  const safeReason = reason.slice(0, 80);
  const safeType = messageType?.slice(0, 40);
  // `fields` holds field names and zod codes only (never values), so it is safe
  // to show and is what tells the operator WHY the item was rejected.
  const safeFields = fields?.slice(0, 200);
  await reportOnce(
    `webhook_skip:${safeReason}:${safeType ?? 'none'}`,
    [
      '⚠️ Webhook con elementos descartados',
      `Motivo: ${safeReason}`,
      safeType ? `Tipo de mensaje: ${safeType}` : null,
      safeFields ? `Campos: ${safeFields}` : null,
      'Un mensaje de cliente pudo perderse. Quedo en cuarentena: /errors webhook_parse para el detalle, /replayskipped para reprocesar tras el arreglo.',
    ].filter((line): line is string => line !== null).join('\n'),
  );
}

/**
 * A customer turn failed or overran outside the reply path's own fallback. The
 * message is already marked processed, so only an operator can recover it.
 */
export async function reportTurnFailure(customerKey: string, kind: 'error' | 'timeout'): Promise<void> {
  await reportOnce(
    `turn_failure:${kind}:${customerKey}`,
    [
      kind === 'timeout' ? '⏱️ Turno del bot excedio el tiempo limite' : '❌ Turno del bot fallo',
      `Cliente: ${customerKey}`,
      'El cliente pudo quedar sin respuesta.',
      `Detalle: /errors ${kind === 'timeout' ? 'webhook_turn_timeout' : 'webhook_turn'}`,
      `Reintentar: /retryflow ${customerKey}`,
    ].join('\n'),
  );
}

/** Customers whose last message is ours to answer and still is, past the grace period. */
export async function reportUnansweredInbound(customerKeys: string[]): Promise<void> {
  if (customerKeys.length === 0) return;
  const shown = customerKeys.slice(0, 10);
  await sendOwnerOperationalMessage([
    `🕳️ ${customerKeys.length} cliente(s) sin respuesta del bot`,
    ...shown.map(key => `• ${key} — /retryflow ${key}`),
    customerKeys.length > shown.length ? `… y ${customerKeys.length - shown.length} mas` : null,
    'Revisa /errors antes de reintentar.',
  ].filter((line): line is string => line !== null).join('\n'));
}

async function reportDynamicDataFailure(): Promise<void> {
  await openIncident(
    'dynamic',
    [
      '❌ Datos dinamicos ERROR',
      'No se pudo refrescar precios/disponibilidad desde DYNAMIC_SKILL_URL.',
      'Consultas de precio/fecha pediran confirmacion al equipo.',
    ].join('\n'),
    'dynamic_stale',
  );
}

async function reportDynamicDataRecovery(): Promise<void> {
  await closeIncident(
    'dynamic',
    [
      '✅ Datos dinamicos RECUPERADOS',
      'El JSON dinamico volvio a estar disponible.',
    ].join('\n'),
  );
}

async function reportWebhookFailure(): Promise<void> {
  await openIncident(
    'webhook',
    [
      '❌ Webhook publico ERROR',
      `URL: ${env.PUBLIC_BASE_URL}/health`,
      'El tunnel o DNS puede estar caido. Meta no podra entregar webhooks.',
    ].join('\n'),
    'webhook_down',
  );
}

async function reportWebhookRecovery(): Promise<void> {
  await closeIncident(
    'webhook',
    [
      '✅ Webhook publico RECUPERADO',
      `${env.PUBLIC_BASE_URL}/health responde OK.`,
    ].join('\n'),
  );
}

export async function checkWhatsAppApiHealth(): Promise<WhatsAppApiHealth> {
  const phoneUrl = `https://graph.facebook.com/${env.WHATSAPP_GRAPH_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}?fields=id,display_phone_number,verified_name,code_verification_status`;
  let phoneLookupOk = false;
  try {
    const response = await fetch(phoneUrl, {
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
    });
    phoneLookupOk = response.ok;
    logger[response.ok ? 'info' : 'error'](
      { status: response.status, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID },
      response.ok ? '[DIAG] WhatsApp phone number valid' : '[DIAG] WhatsApp phone number lookup FAILED',
    );
  } catch (err) {
    logger.error({ err, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID }, '[DIAG] WhatsApp API unreachable');
  }

  const wabaUrl = `https://graph.facebook.com/${env.WHATSAPP_GRAPH_API_VERSION}/${env.WHATSAPP_BUSINESS_ACCOUNT_ID}/phone_numbers?fields=id`;
  let wabaLookupOk = false;
  let configuredPhoneFound = false;
  try {
    const response = await fetch(wabaUrl, {
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
    });
    wabaLookupOk = response.ok;
    if (response.ok) {
      const body = await response.json() as { data?: Array<{ id?: string }> };
      configuredPhoneFound = (body.data ?? []).some(phone => phone.id === env.WHATSAPP_PHONE_NUMBER_ID);
    }
    logger[response.ok ? 'info' : 'error'](
      { status: response.status, businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID, configuredPhoneFound },
      response.ok ? '[DIAG] WhatsApp WABA phone list valid' : '[DIAG] WhatsApp WABA phone list FAILED',
    );
  } catch (err) {
    logger.error({ err, businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID }, '[DIAG] WhatsApp WABA lookup unreachable');
  }

  return { phoneLookupOk, wabaLookupOk, configuredPhoneFound };
}

export async function checkDeepSeekHealth(): Promise<ServiceStatus> {
  if (!env.AI_ENABLED) return 'deshabilitado';
  if (env.DEEPSEEK_API_KEY.trim() === '') return 'no configurado';
  try {
    const response = await fetch(`${env.DEEPSEEK_BASE_URL}/models`, {
      redirect: 'error',
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
    });
    logger[response.ok ? 'info' : 'error'](
      { status: response.status },
      response.ok ? '[DIAG] DeepSeek API valid' : '[DIAG] DeepSeek API FAILED',
    );
    return response.ok ? 'OK' : 'ERROR';
  } catch (err) {
    logger.error({ err }, '[DIAG] DeepSeek API unreachable');
    return 'ERROR';
  }
}

/** OpenAI model ids some route can reach (primary, fallback, analyzer, follow-up, experiment arm). */
export function openAiModelsInUse(): string[] {
  if (env.OPENAI_API_KEY.trim() === '') return [];
  const models = llmAliasesInUse().map(alias => getLlmModelSpec(alias)).filter(spec => spec.provider === 'openai').map(spec => spec.model);
  return [...new Set(models)];
}

/** Chat Completions models in use other than DeepSeek (registry, custom, local). */
export function compatibleModelsInUse(): LlmModelSpec[] {
  const specs = llmAliasesInUse().map(alias => getLlmModelSpec(alias))
    .filter(spec => spec.protocol === 'chat_completions' && spec.provider !== 'deepseek');
  return [...new Map(specs.map(spec => [spec.provider, spec])).values()];
}

/**
 * `GET {baseUrl}/models`: checks reachability and the key without spending tokens.
 * A server with no model list is left to the passive circuit breaker (`sin chequeo`).
 */
export async function checkCompatibleModelHealth(spec: LlmModelSpec): Promise<ServiceStatus> {
  if (!env.AI_ENABLED) return 'deshabilitado';
  if (!isLlmModelConfigured(spec.alias)) return 'no configurado';
  try {
    const apiKey = llmCredential(spec.provider);
    const response = await fetch(`${spec.baseUrl}/models`, {
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
      redirect: 'error',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (response.status === 404 || response.status === 405) return 'sin chequeo';
    logger[response.ok ? 'info' : 'error'](
      { status: response.status, provider: spec.provider, model: spec.model },
      response.ok ? '[DIAG] LLM endpoint reachable' : '[DIAG] LLM endpoint check FAILED',
    );
    return response.ok ? 'OK' : 'ERROR';
  } catch {
    logger.error({ provider: spec.provider, model: spec.model }, '[DIAG] LLM endpoint unreachable');
    return 'ERROR';
  }
}

/** Checks the key and that the project can see the configured model. No tokens are spent. */
export async function checkOpenAiModelHealth(model: string): Promise<ServiceStatus> {
  if (!env.AI_ENABLED) return 'deshabilitado';
  if (env.OPENAI_API_KEY.trim() === '') return 'no configurado';
  try {
    const response = await fetch(`${env.OPENAI_BASE_URL}/models/${encodeURIComponent(model)}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    });
    logger[response.ok ? 'info' : 'error'](
      { status: response.status, model },
      response.ok ? '[DIAG] OpenAI model reachable' : '[DIAG] OpenAI model check FAILED',
    );
    return response.ok ? 'OK' : 'ERROR';
  } catch (err) {
    logger.error({ err, model }, '[DIAG] OpenAI API unreachable');
    return 'ERROR';
  }
}

export async function checkTelegramApiHealth(): Promise<ServiceStatus> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 'no configurado';
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`, {
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.error({ status: response.status }, '[DIAG] Telegram getMe FAILED');
      return 'ERROR';
    }
    const body = await response.json() as { ok?: boolean };
    const ok = body.ok === true;
    logger[ok ? 'info' : 'error']({ ok }, ok ? '[DIAG] Telegram API valid' : '[DIAG] Telegram getMe invalid body');
    return ok ? 'OK' : 'ERROR';
  } catch (err) {
    logger.error({ err }, '[DIAG] Telegram API unreachable');
    return 'ERROR';
  }
}

export async function checkPublicWebhookHealth(): Promise<ServiceStatus> {
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
  if (!base || base === PLACEHOLDER_PUBLIC_BASE_URL) return 'no configurado';
  try {
    const response = await fetch(`${base}/health`, {
      signal: AbortSignal.timeout(DIAG_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.error({ status: response.status, base }, '[DIAG] public webhook /health FAILED');
      return 'ERROR';
    }
    const body = await response.json() as { ok?: boolean };
    const ok = body.ok === true;
    logger[ok ? 'info' : 'error']({ base, ok }, ok ? '[DIAG] public webhook reachable' : '[DIAG] public webhook invalid body');
    return ok ? 'OK' : 'ERROR';
  } catch (err) {
    logger.error({ err, base }, '[DIAG] public webhook unreachable (tunnel/DNS?)');
    return 'ERROR';
  }
}

function dynamicDataStatus(available: boolean): ServiceStatus {
  if (!env.DYNAMIC_SKILL_URL) return 'no configurado';
  return available ? 'OK' : 'ERROR';
}

function isCriticalOk(status: ServiceStatus): boolean {
  return status === 'OK' || status === 'deshabilitado' || status === 'no configurado';
}

function statusIcon(status: ServiceStatus): string {
  if (status === 'OK') return '✅';
  if (status === 'ERROR') return '❌';
  if (status === 'deshabilitado') return '⏸️';
  return '⚪';
}

function formatStatusLine(label: string, status: ServiceStatus, detail?: string): string {
  const text = detail ?? status;
  return `${statusIcon(status)} ${label}: ${text}`;
}

export async function sendStartupStatus(params: {
  whatsapp: WhatsAppApiHealth;
  dynamicDataAvailable: boolean;
  /** Restart context (last critical error, crash loop). Shape only, no PII. */
  restartNotes?: string[];
}): Promise<void> {
  const whatsappOk = params.whatsapp.phoneLookupOk
    && params.whatsapp.wabaLookupOk
    && params.whatsapp.configuredPhoneFound;
  const whatsappStatus: ServiceStatus = whatsappOk ? 'OK' : 'ERROR';

  const openAiModels = openAiModelsInUse();
  const compatibleModels = compatibleModelsInUse();
  const [deepseek, telegram, webhook, openAi, compatible] = await Promise.all([
    checkDeepSeekHealth(),
    checkTelegramApiHealth(),
    checkPublicWebhookHealth(),
    Promise.all(openAiModels.map(model => checkOpenAiModelHealth(model))),
    Promise.all(compatibleModels.map(spec => checkCompatibleModelHealth(spec))),
  ]);
  const openAiLines = openAiModels.map((model, index) => formatStatusLine(`OpenAI ${model}`, openAi[index] ?? 'ERROR'));
  const compatibleLines = compatibleModels.map((spec, index) => formatStatusLine(spec.provider, compatible[index] ?? 'ERROR'));
  const dynamic = dynamicDataStatus(params.dynamicDataAvailable);

  const healthy = whatsappOk
    && isCriticalOk(deepseek)
    && !openAi.includes('ERROR')
    && !compatible.includes('ERROR')
    && isCriticalOk(telegram)
    && isCriticalOk(dynamic)
    && isCriticalOk(webhook);

  const whatsappDetail = whatsappOk ? 'OK' : 'ERROR - revisar token, WABA o numero configurado';
  const delivered = await sendOwnerOperationalMessage([
    healthy ? '🚀 Bot iniciado correctamente' : '⚠️ Bot iniciado con alertas',
    `📦 Version: ${env.APP_VERSION}`,
    `🌐 Entorno: ${env.NODE_ENV}`,
    '',
    formatStatusLine('WhatsApp API', whatsappStatus, whatsappDetail),
    formatStatusLine('DeepSeek LLM', deepseek),
    ...openAiLines,
    ...compatibleLines,
    `🧠 Modelos: respuesta=${env.LLM_PRIMARY_MODEL} respaldo=${env.LLM_AUTO_FAILOVER_ENABLED ? env.LLM_FALLBACK_MODEL : 'none'} analisis=${env.LLM_ANALYZER_MODEL} seguimiento=${env.LLM_FOLLOWUP_MODEL}`
      + (env.LLM_EXPERIMENT_ENABLED
        ? ` experimento=${env.LLM_EXPERIMENT_ID} (${env.LLM_EXPERIMENT_WEIGHTS.trim() || `${env.LLM_EXPERIMENT_DEEPSEEK_PERCENT}/${env.LLM_EXPERIMENT_LUNA_PERCENT}/${env.LLM_EXPERIMENT_TERRA_PERCENT}`})`
        : ''),
    formatStatusLine('Datos dinamicos', dynamic),
    formatStatusLine('Telegram API', telegram),
    formatStatusLine('Webhook publico (tunnel)', webhook),
    ...(params.restartNotes && params.restartNotes.length > 0 ? ['', ...params.restartNotes] : []),
  ].join('\n'));

  // Seed incidents after a degraded boot so the first runtime signal does not double-alert.
  if (delivered) {
    const degraded: Array<[OpsKind, boolean]> = [
      ['whatsapp', !whatsappOk],
      ['deepseek', deepseek === 'ERROR'],
      ['openai', openAi.some(status => status === 'ERROR')],
      ...compatibleModels.map((spec, index): [OpsKind, boolean] => [`llm:${spec.provider}`, compatible[index] === 'ERROR']),
      ['dynamic', dynamic === 'ERROR'],
      ['webhook', webhook === 'ERROR'],
    ];
    for (const [kind, isDegraded] of degraded) {
      if (isDegraded && !activeIncidents.has(kind)) {
        activeIncidents.set(kind, { detail: 'chequeo de arranque' });
      }
    }
  }
}

/** Periodic runtime probe for services that may die without a customer message. */
export async function runPeriodicOperationalChecks(): Promise<void> {
  if (env.AI_ENABLED) {
    const deepseek = await checkDeepSeekHealth();
    if (deepseek === 'ERROR') {
      await reportDeepSeekFailure('chequeo periodico /models');
    }
    for (const model of openAiModelsInUse()) {
      const status = await checkOpenAiModelHealth(model);
      if (status === 'ERROR') await reportOpenAiFailure(`chequeo periodico /models/${model}`);
    }
    await Promise.all(compatibleModelsInUse().map(async spec => {
      const status = await checkCompatibleModelHealth(spec);
      const key: OpsKind = `llm:${spec.provider}`;
      if (status === 'ERROR') await openIncident(key, `Proveedor IA ${spec.provider}: ERROR`, 'chequeo periodico /models');
      if (status === 'OK') await closeIncident(key, `Proveedor IA ${spec.provider}: RECUPERADO`);
    }));
  }

  if (env.DYNAMIC_SKILL_URL) {
    if (isDynamicDataFresh()) {
      await reportDynamicDataRecovery();
    } else {
      await reportDynamicDataFailure();
    }
  }

  const webhook = await checkPublicWebhookHealth();
  if (webhook === 'ERROR') {
    await reportWebhookFailure();
  } else if (webhook === 'OK') {
    await reportWebhookRecovery();
  }
}

export function startOperationalHealthMonitor(): ReturnType<typeof setInterval> | undefined {
  if (env.NODE_ENV !== 'production' && !env.STARTUP_DIAGNOSTICS_ENABLED) {
    return undefined;
  }
  logger.info({ everyMs: OPS_MONITOR_MS }, '[OPS] periodic health monitor started');
  return setInterval(() => {
    // A rejection escaping a timer callback is an unhandledRejection, which
    // exits the process: a failed probe must never restart the bot.
    void runPeriodicOperationalChecks().catch(err => {
      logger.warn({ err }, '[OPS] periodic health check failed');
    });
  }, OPS_MONITOR_MS);
}

export function resetWhatsAppOperationalHealth(): void {
  activeIncidents.clear();
  failureInFlight.clear();
  recoveryInFlight.clear();
  onceCooldownUntil.clear();
}
