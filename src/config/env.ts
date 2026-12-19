import { z } from 'zod';
import dotenv from 'dotenv';
import {
  BUILT_IN_LLM_ALIASES,
  modelAlias,
  type ModelAlias,
  buildLlmRegistry,
  llmRegistryAliases,
  parseExperimentWeights,
  type LlmRegistry,
} from './llm-registry.js';

dotenv.config({ path: process.env.ENV_FILE ?? '.env.dev' });

function boolFromEnv(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.toLowerCase() === 'true' || v === '1';
  return Boolean(v);
}

const boolSchema = z.preprocess(boolFromEnv, z.boolean());

const KNOWN_PLACEHOLDER_URLS = new Set(['https://bot.yourdomain.com']);
const PRODUCTION_SECRET_KEYS = [
  'WHATSAPP_VERIFY_TOKEN',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'DEEPSEEK_API_KEY',
] as const;

const deepseekBaseUrlSchema = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && url.hostname === 'api.deepseek.com';
}, 'DEEPSEEK_BASE_URL must use https://api.deepseek.com');
const openaiBaseUrlSchema = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && url.hostname === 'api.openai.com';
}, 'OPENAI_BASE_URL must use https://api.openai.com');
export const LLM_MODEL_ALIAS_VALUES = BUILT_IN_LLM_ALIASES;
const experimentPercent = z.union([z.number(), z.string().trim().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(0).max(100));
// Any alias the catalog knows (built-in, LLM_CUSTOM_* or LLM_MODELS_*); membership is checked below.
const llmModelAliasSchema = z.string().trim().toLowerCase().pipe(modelAlias).transform((alias): ModelAlias => alias);
const llmFallbackSchema = z.union([z.literal('none'), llmModelAliasSchema]);
const OPENAI_ALIASES = new Set<string>(['luna', 'terra']);
const optionalNumber = z.preprocess(value => (value === '' || value === undefined ? undefined : value), z.coerce.number().nonnegative().optional());
const optionalPositiveInt = z.preprocess(value => (value === '' || value === undefined ? undefined : value), z.coerce.number().int().positive().optional());
export const envSchema = z.object({
  APP_VERSION: z.string().default('1.0'),
  NODE_ENV: z.enum(['production', 'development', 'test']).default('production'),
  PORT: z.coerce.number().catch(3000),
  HOST: z.string().default('127.0.0.1'),
  STARTUP_DIAGNOSTICS_ENABLED: boolSchema.default(false),
  WEBHOOK_OWNER_ONLY_ENABLED: boolSchema.default(false),
  PUBLIC_BASE_URL: z.string().default('https://bot.yourdomain.com'),
  PUBLIC_TOUR_URL: z.string().default('https://your-public-site.com/experiences/emerald-mining-tour'),

  WHATSAPP_VERIFY_TOKEN: z.string().min(1),
  WHATSAPP_ACCESS_TOKEN: z.string().min(1),
  WHATSAPP_APP_SECRET: z.string().min(1),
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().min(1),
  WHATSAPP_GRAPH_API_VERSION: z.string().default('v24.0'),

  OWNER_NAME: z.string().min(1),
  PARTNER_NAME: z.string().min(1),
  // Who the bot speaks as. Empty = OWNER_NAME. Routing, alerts and commands keep OWNER_NAME.
  BOT_PERSONA_NAME: z.string().default(''),
  BOT_PERSONA_FULL_NAME: z.string().default(''),
  BOT_PERSONA_GENDER: z.enum(['male', 'female']).default('male'),
  // First reply of a new conversation ships media.ownerImage with the reply as caption.
  PERSONA_GREETING_IMAGE_ENABLED: boolSchema.default(false),

  OWNER_PERSONAL_WHATSAPP_NUMBER: z.string().min(1),
  ALERT_CHANNEL: z.enum(['telegram', 'whatsapp', 'log']).default('telegram'),
  HOT_LEAD_THRESHOLD: z.coerce.number().catch(85),
  URGENT_LEAD_THRESHOLD: z.coerce.number().catch(95),
  MAX_OWNER_WHATSAPP_ALERTS_PER_CUSTOMER_PER_DAY: z.coerce.number().catch(1),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
  TELEGRAM_POLLING_ENABLED: boolSchema.default(true),
  LEAD_ROUTING_JSON: z.string().default(''),
  REPORT_EXCLUDED_PHONES: z.string().default(''),
  BRIDGE_FLOW: z.coerce.number().refine(n => n >= 0 && n <= 100, 'must be 0-100').catch(-1),
  BRIDGE_SCORE_THRESHOLD: z.coerce.number().refine(n => n >= 0 && n <= 100, 'must be 0-100').catch(75),
  AI_ENABLED: boolSchema.default(true),
  // Required whenever a route can reach DeepSeek (the default); see the refine below.
  DEEPSEEK_API_KEY: z.string().default(''),
  DEEPSEEK_BASE_URL: deepseekBaseUrlSchema.default('https://api.deepseek.com'),
  // `deepseek-v4-flash` was retired 2026-09-10 and is only temporarily routed to V4.1-Flash.
  // `deepseek-flash` follows DeepSeek's updates; the served version is logged on change.
  DEEPSEEK_MODEL: z.string().default('deepseek-flash'),
  DEEPSEEK_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().catch(800),
  // 32768 was a guess and was ~8x too low, which made `measure:prompt` fail the
  // context check on a prompt the model accepts without complaint. Probed against the
  // live API on 2026-08-14: `deepseek-v4-flash` accepted a 260,085-token prompt
  // (`/chat/completions`, max_tokens=1, no error). 65536 keeps a 4x margin below what
  // is proven while leaving ~30k of slack over the measured worst case (~34.9k).
  // Raising this cannot inflate cost on its own: history is separately capped by
  // DEEPSEEK_HISTORY_MAX_CHARS. Re-probe before assuming a different model's limit.
  DEEPSEEK_CONTEXT_WINDOW_TOKENS: z.coerce.number().int().positive().catch(65536),
  DEEPSEEK_HISTORY_MAX_CHARS: z.coerce.number().int().positive().catch(12000),
  DEEPSEEK_TEMPERATURE: z.coerce.number().catch(0.2),
  // DeepSeek PEAK prices (deepseek-flash, 2026-10): the budget guard must never under-count.
  DEEPSEEK_INPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.30),
  DEEPSEEK_INPUT_CACHE_HIT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.006),
  DEEPSEEK_OUTPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(1.20),

  // OpenAI (Responses API). Optional: required only when a route, the fallback or the
  // experiment selects `luna` or `terra`. One project key serves both models.
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_BASE_URL: openaiBaseUrlSchema.default('https://api.openai.com/v1'),
  OPENAI_LUNA_MODEL: z.string().min(1).default('gpt-6-luna'),
  OPENAI_TERRA_MODEL: z.string().min(1).default('gpt-6.1-terra'),
  // `none` keeps latency and cost close to a chat model; the sales prompt does the reasoning.
  OPENAI_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).catch('none'),
  // Uncached input defaults to the cache-WRITE rate (1.25x) so the budget never under-counts.
  OPENAI_LUNA_INPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.125),
  OPENAI_LUNA_CACHED_INPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.01),
  OPENAI_LUNA_OUTPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.50),
  OPENAI_TERRA_INPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(1.25),
  OPENAI_TERRA_CACHED_INPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(0.05),
  OPENAI_TERRA_OUTPUT_COST_PER_MILLION_USD: z.coerce.number().nonnegative().catch(5.00),
  // Provider share of the global AI budget. Exceeding it routes OpenAI traffic to the fallback.
  OPENAI_DAILY_BUDGET_USD: z.coerce.number().nonnegative().catch(3.00),
  OPENAI_MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().catch(85.00),

  // One extra model with no code change (alias `custom`). LLM_CUSTOM_PROVIDER is a preset
  // (openrouter, qwen, moonshot, zhipu, minimax, ollama, lmstudio, vllm) or use BASE_URL.
  // Prices are required for a non-local endpoint; a local one needs its context window.
  LLM_CUSTOM_MODEL: z.string().default(''),
  LLM_CUSTOM_PROVIDER: z.string().default(''),
  LLM_CUSTOM_BASE_URL: z.string().default(''),
  LLM_CUSTOM_API_KEY: z.string().default(''),
  LLM_CUSTOM_INPUT_COST_PER_MILLION_USD: optionalNumber,
  LLM_CUSTOM_CACHED_INPUT_COST_PER_MILLION_USD: optionalNumber,
  LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD: optionalNumber,
  LLM_CUSTOM_CONTEXT_WINDOW_TOKENS: optionalPositiveInt,
  LLM_CUSTOM_MAX_OUTPUT_TOKENS: optionalPositiveInt,
  LLM_CUSTOM_EXTRA_BODY_JSON: z.string().default(''),
  LLM_CUSTOM_DAILY_BUDGET_USD: optionalNumber,
  LLM_CUSTOM_MONTHLY_BUDGET_USD: optionalNumber,
  // Any number of extra models: a JSON file path and/or inline JSON (docs/llm-providers.md).
  LLM_MODELS_FILE: z.string().default(''),
  LLM_MODELS_JSON: z.string().default(''),

  // Model routing by purpose: deepseek | luna | terra | custom | a registry alias.
  LLM_PRIMARY_MODEL: llmModelAliasSchema.default('deepseek'),
  LLM_FALLBACK_MODEL: llmFallbackSchema.default('deepseek'),
  LLM_ANALYZER_MODEL: llmModelAliasSchema.default('deepseek'),
  LLM_FOLLOWUP_MODEL: llmModelAliasSchema.default('deepseek'),
  LLM_AUTO_FAILOVER_ENABLED: boolSchema.default(true),
  LLM_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().max(30_000).default(30_000),
  LLM_ANALYZER_TIMEOUT_MS: z.coerce.number().int().positive().max(15_000).default(15_000),
  LLM_FAILURE_THRESHOLD: z.coerce.number().int().positive().catch(3),
  LLM_RECOVERY_COOLDOWN_SECONDS: z.coerce.number().int().positive().catch(300),
  LLM_BUDGET_ALERT_PERCENT: z.coerce.number().int().min(1).max(100).catch(80),

  // Sticky per-customer A/B experiment on the customer reply model.
  LLM_EXPERIMENT_ENABLED: boolSchema.default(false),
  LLM_EXPERIMENT_ID: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'LLM_EXPERIMENT_ID must be 1-64 chars: letters, digits, . _ -').default('sales-model-v1'),
  LLM_EXPERIMENT_DEEPSEEK_PERCENT: experimentPercent.default(100),
  LLM_EXPERIMENT_LUNA_PERCENT: experimentPercent.default(0),
  LLM_EXPERIMENT_TERRA_PERCENT: experimentPercent.default(0),
  // Any arms, e.g. `deepseek:80,qwen:20`. Empty keeps the three percentages above.
  LLM_EXPERIMENT_WEIGHTS: z.string().default(''),
  LLM_EXPERIMENT_NEW_CUSTOMERS_ONLY: boolSchema.default(true),

  DAILY_AI_BUDGET_USD: z.coerce.number().positive().catch(5.00),
  MONTHLY_AI_BUDGET_USD: z.coerce.number().positive().catch(110.00),
  // Counts `reply` calls only (incl. corrective retries); analyzer/follow-up calls are capped globally.
  MAX_AI_CALLS_PER_CUSTOMER_PER_DAY: z.coerce.number().int().positive().catch(50),
  MAX_AI_CALLS_GLOBAL_PER_DAY: z.coerce.number().int().positive().catch(1500),
  AI_CACHE_TTL_SECONDS: z.coerce.number().catch(604800),

  SEND_IMAGES_ENABLED: boolSchema.default(true),
  MEDIA_MARKER_RETRY_ENABLED: boolSchema.default(true),
  MAX_GALLERY_IMAGES_PER_SEND: z.coerce.number().catch(5),
  MAX_GALLERY_IMAGES_PER_CUSTOMER_PER_HOUR: z.coerce.number().int().nonnegative().catch(45),
  MAX_GALLERY_IMAGES_PER_CUSTOMER_PER_DAY: z.coerce.number().int().nonnegative().catch(150),
  CONTEXTUAL_IMAGES_ENABLED: boolSchema.default(false),
  // Minutes, not hours: the gap is a conversational cadence knob. An hours-scale
  // gate allows only one photo per chat, since a chat lasts minutes.
  CONTEXTUAL_IMAGES_MIN_GAP_MINUTES: z.coerce.number().min(0).catch(3),
  CONTEXTUAL_IMAGES_MAX_PER_72H: z.coerce.number().int().min(1).catch(6),
  // Fraction of theme-matching turns that actually send a contextual image. A
  // sub-1 probability makes cadence unpredictable (human-like) instead of firing
  // on every eligible turn.
  CONTEXTUAL_IMAGES_PROBABILITY: z.coerce.number().min(0).max(1).catch(0.6),
  MAX_BOT_MESSAGES_PER_CUSTOMER_PER_HOUR: z.coerce.number().catch(50),
  MAX_BOT_MESSAGES_PER_CUSTOMER_PER_DAY: z.coerce.number().catch(120),
  SQLITE_PATH: z.string().default('./data/bot.sqlite'),

  DYNAMIC_SKILL_URL: z.union([z.literal(''), z.string().url()]).default(''),
  DYNAMIC_SKILL_REFRESH_MS: z.coerce.number().catch(5000),

  MERCADOPAGO_ACCESS_TOKEN: z.string().default(''),
  MERCADOPAGO_WEBHOOK_SECRET: z.string().default(''),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  // Post-24h follow-up template (one-shot, explicit opt-in, no LLM). LIVE feature —
  // this is the switch that authorises real Meta template sends.
  ALLOW_FOLLOWUP_TEMPLATE: boolSchema.default(false),
  // Approved Meta template names. ES and EN are SEPARATE templates in WhatsApp
  // Manager, so the name must switch with the language, not just `language.code`.
  FOLLOWUP_TEMPLATE_NAME: z.string().default('tour_followup_nodate_v1'),
  FOLLOWUP_TEMPLATE_NAME_EN: z.string().default(''),
  /** `image` = the approved template has a REQUIRED image header; send is skipped when no image resolves. */
  FOLLOWUP_TEMPLATE_HEADER: z.enum(['image', 'none']).default('image'),
  FOLLOWUP_HOURS_AFTER_INBOUND: z.coerce.number().int().positive().catch(24),
  FOLLOWUP_POLL_MS: z.coerce.number().int().min(1000).catch(60000),
  FOLLOWUP_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).catch(3),
  FOLLOWUP_MAX_SENDS_PER_TICK: z.coerce.number().int().positive().catch(25),
  /** Minutes a `pending`/`claimed` claim may sit before another tick may reclaim it after a crash. */
  FOLLOWUP_CLAIM_STALE_MINUTES: z.coerce.number().int().positive().catch(10),
  FOLLOWUP_DEV_MINUTES: z.coerce.number().int().nonnegative().catch(0),
  FOLLOWUP_DEV_ALLOWLIST_PHONES: z.string().default(''),

  // --- Stage 1: consent ask (free-form, LLM-written, inside the 24h window) ---
  // SEPARATE switch from `ALLOW_FOLLOWUP_TEMPLATE` above and from
  // `FOLLOWUP_RECURRING_ENABLED` below. Never alias any of the three: each
  // authorises a different outbound path.
  FOLLOWUP_CONSENT_ASK_ENABLED: boolSchema.default(false),
  /**
   * Hours after the CUSTOMER's last inbound. Capped at 23 because Meta's
   * customer-service window is measured from the customer's message, not ours —
   * a later value would put the free-form ask outside the window.
   *
   * Defaults to 18, not the 23 ceiling: eligibility also requires the window to
   * still be open (24h minus a 10min safety margin), so 23 left a ~50 minute slot
   * per customer. Any tick missed inside it — a state guard, a paused bot, an LLM
   * hiccup — pushed the ask past the window for good. 18 gives ~5h50m.
   */
  FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND: z.coerce.number().int().min(1).max(23).catch(18),
  /** Dev-only: seconds instead of hours, so a full cycle is observable in one sitting. */
  FOLLOWUP_DEV_CONSENT_SECONDS: z.coerce.number().int().nonnegative().catch(0),
  /**
   * Gallery theme whose photo carries the consent ask as its caption (e.g. `mine`).
   * The value must be a type declared in the feed's `media.types` vocabulary — it
   * lives in config, not TypeScript, so the catalog stays the only source of theme
   * names. Empty (default) sends the ask as plain text; an unknown type or a feed
   * with no photo of that type also falls back to text rather than picking a
   * wrong-theme image.
   */
  FOLLOWUP_CONSENT_ASK_IMAGE_TYPE: z.string().default(''),
  /**
   * Seconds after consent activates during which a repeated bare "sí" does NOT
   * close the consent cycle. Customers double-tap send, and without this the echo
   * revokes the permission granted milliseconds earlier while the bot is still
   * promising to write back. `0` disables the grace window. Only bare
   * affirmations qualify; any message with real content still closes the cycle.
   */
  FOLLOWUP_CONSENT_DUPLICATE_GRACE_SECONDS: z.coerce.number().int().nonnegative().catch(120),
  /**
   * Gallery theme used for the APPROVED TEMPLATE header image (one-shot and
   * recurring). When set, a random photo of that theme is preferred over the plan
   * brochure card, so a customer receiving several templates does not see the same
   * image every time. Rotation is bounded by the 72h `media_sends` record, and the
   * plan card remains the fallback when the theme yields nothing.
   */
  FOLLOWUP_TEMPLATE_IMAGE_TYPE: z.string().default(''),

  // --- Post-quote persuasion (free-form, LLM-written photo captions, inside the 24h window) ---
  // Its own switch: never alias it with the consent ask or the template paths.
  FOLLOWUP_PERSUASION_ENABLED: boolSchema.default(false),
  /** Legacy setting name; measured from the accepted quote, not the inbound. */
  FOLLOWUP_PERSUASION_HOURS_AFTER_INBOUND: z.coerce.number().int().min(1).max(23).catch(1),
  /** Dev-only: seconds instead of hours. Rejected in production. */
  FOLLOWUP_DEV_PERSUASION_SECONDS: z.coerce.number().int().nonnegative().catch(0),
  /**
   * Ordered gallery themes, one photo per slot (e.g. `mine,hotel`). Feed
   * vocabulary lives here, not in TypeScript. On a plan without a night the lodging
   * theme becomes the plan's own gallery theme.
   */
  FOLLOWUP_PERSUASION_IMAGE_TYPES: z.string().refine(value => value.split(',').length <= 2,
    'At most two persuasion photos').default(''),

  // --- Stages 3-4: recurring approved template (allowed OUTSIDE the 24h window) ---
  FOLLOWUP_RECURRING_ENABLED: boolSchema.default(false),
  /** First production interval; later intervals multiply by 3 (1, 3, 9, 27…). */
  FOLLOWUP_RECURRING_INTERVAL_MONTHS: z.coerce.number().int().min(1).catch(1),
  /** Dev-only: seconds instead of months, so r1/r2/r3 land inside a short test run. */
  FOLLOWUP_DEV_RECURRING_SECONDS: z.coerce.number().int().nonnegative().catch(0),
  FOLLOWUP_RECURRING_TEMPLATE_NAME: z.string().default(''),
  FOLLOWUP_RECURRING_TEMPLATE_NAME_EN: z.string().default(''),
  FOLLOWUP_RECURRING_TEMPLATE_HEADER: z.enum(['image', 'none']).default('image'),
  /** Total recurring sends per consent cycle. 0 = unbounded. */
  FOLLOWUP_MAX_RECURRING_SENDS: z.coerce.number().int().nonnegative().catch(12),
  /**
   * Absolute silence floor before ANY recurring template, independent of the
   * cadence interval. Consent authorises writing to a dormant customer; it never
   * authorises landing a template shortly after a live conversation, even if the
   * cadence interval is configured short.
   */
  FOLLOWUP_RECURRING_MIN_SILENCE_HOURS: z.coerce.number().int().min(1).catch(72),
  /** Dev-only: seconds instead of hours for the silence floor. */
  FOLLOWUP_DEV_RECURRING_MIN_SILENCE_SECONDS: z.coerce.number().int().nonnegative().catch(0),
  /**
   * Bogota-time window [start, end) for the one-shot and recurring TEMPLATE sends. A
   * due template outside it waits for the next tick inside it. Live 2026-10-27: 15
   * templates shipped at 00:03 Bogota and none was answered. The consent ask is not
   * gated: it must land inside Meta's 24h window. 0/24 disables the gate.
   */
  FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA: z.coerce.number().int().min(0).max(23).catch(9),
  FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA: z.coerce.number().int().min(1).max(24).catch(20),

  /**
   * Operator-only daily digest of scheduled and already-sent follow-ups. Reads
   * state and writes to the owner's Telegram chat; it never messages a customer,
   * so it is NOT a fourth outbound path.
   */
  FOLLOWUP_DIGEST_ENABLED: boolSchema.default(false),
  /**
   * Trigger hour in Colombia local time (fixed UTC-5). Deliberately Bogota rather
   * than UTC: the operator reads "hoy" as their own day. Note this makes the digest
   * window disagree by 5h with /report and /stats, which use UTC midnight.
   */
  FOLLOWUP_DIGEST_HOUR_BOGOTA: z.coerce.number().int().min(0).max(23).catch(8),
  /**
   * Dev-only: send one digest at boot instead of waiting for the trigger hour.
   * Rejected in production, where it would fire on every deploy.
   */
  FOLLOWUP_DIGEST_DEV_FORCE: boolSchema.default(false),

  /**
   * Silence after which a new customer inbound counts as a RETURN (prompt context
   * only; never gates an outbound). Kept just under the recurring template floor
   * (72h) so every reply to a recurring template is treated as a return.
   */
  RETURNING_GAP_HOURS: z.coerce.number().int().min(1).catch(71),
  /** Dev-only: seconds instead of hours for the return gap. Rejected in production. */
  RETURNING_DEV_GAP_SECONDS: z.coerce.number().int().nonnegative().catch(0),
  /**
   * After a bridge closes (/end, /chat on another lead, /returnbot), each customer
   * message is still announced to the chat that bridged it for this many hours while
   * the bot replies. 0 disables. Notice only: never silences the bot.
   */
  BRIDGE_NOTICE_WINDOW_HOURS: z.coerce.number().int().nonnegative().catch(48),
  /**
   * Conversions API for Business Messaging: QualifiedLead on a commercial handoff and
   * Purchase on /booking, for campaign leads only (stored ctwa_clid). Off by default.
   * The token needs `whatsapp_business_manage_events`; the dataset is the WABA's.
   * META_CAPI_TEST_EVENT_CODE sends to Events Manager "Test events" only.
   */
  META_CAPI_ENABLED: boolSchema.default(false),
  META_CAPI_ACCESS_TOKEN: z.string().default(''),
  META_CAPI_DATASET_ID: z.string().default(''),
  META_CAPI_TEST_EVENT_CODE: z.string().default(''),
}).transform((value, ctx) => {
  const { registry, errors } = buildLlmRegistry(value);
  for (const message of errors) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ['LLM_MODELS'] });
  }
  const withRegistry: typeof value & { LLM_REGISTRY: LlmRegistry } = { ...value, LLM_REGISTRY: registry };
  // Only the two legacy OpenAI aliases have an implicit startup fallback.
  const keyless = (alias: ModelAlias): ModelAlias =>
    OPENAI_ALIASES.has(alias) && !value.OPENAI_API_KEY.trim() ? 'deepseek' : alias;
  return {
    ...withRegistry,
    LLM_PRIMARY_MODEL: keyless(value.LLM_PRIMARY_MODEL),
    LLM_ANALYZER_MODEL: keyless(value.LLM_ANALYZER_MODEL),
    LLM_FOLLOWUP_MODEL: keyless(value.LLM_FOLLOWUP_MODEL),
  };
}).superRefine((value, ctx) => {
  // An enabled sender with no credentials would fail every event silently.
  if (value.META_CAPI_ENABLED && (value.META_CAPI_ACCESS_TOKEN.trim() === '' || value.META_CAPI_DATASET_ID.trim() === '')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'META_CAPI_ACCESS_TOKEN and META_CAPI_DATASET_ID are required when META_CAPI_ENABLED=true', path: ['META_CAPI_ENABLED'] });
  }
  // An empty or inverted window silently stops every template; refuse it in any env.
  if (value.FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA >= value.FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA must be lower than FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA (use 0/24 to disable the window)',
      path: ['FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA'],
    });
  }
  const knownAliases = new Set<string>(llmRegistryAliases(value.LLM_REGISTRY));
  const routes: Array<[string, string]> = [
    ['LLM_PRIMARY_MODEL', value.LLM_PRIMARY_MODEL],
    ['LLM_ANALYZER_MODEL', value.LLM_ANALYZER_MODEL],
    ['LLM_FOLLOWUP_MODEL', value.LLM_FOLLOWUP_MODEL],
  ];
  if (value.LLM_FALLBACK_MODEL !== 'none') routes.push(['LLM_FALLBACK_MODEL', value.LLM_FALLBACK_MODEL]);
  // An OpenAI fallback or experiment arm without a key is an explicit misconfiguration.
  const keyedRoutes: Array<[string, string]> = value.LLM_FALLBACK_MODEL !== 'none' ? [['LLM_FALLBACK_MODEL', value.LLM_FALLBACK_MODEL]] : [];
  const weights = parseExperimentWeights(value.LLM_EXPERIMENT_WEIGHTS, {
    deepseek: value.LLM_EXPERIMENT_DEEPSEEK_PERCENT,
    luna: value.LLM_EXPERIMENT_LUNA_PERCENT,
    terra: value.LLM_EXPERIMENT_TERRA_PERCENT,
  });
  if (typeof weights === 'string') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `LLM_EXPERIMENT_WEIGHTS: ${weights}`, path: ['LLM_EXPERIMENT_WEIGHTS'] });
  } else if (value.LLM_EXPERIMENT_ENABLED) {
    const legacyKey = (alias: string): string => `LLM_EXPERIMENT_${alias.toUpperCase()}_PERCENT`;
    const weightKey = value.LLM_EXPERIMENT_WEIGHTS.trim() ? (): string => 'LLM_EXPERIMENT_WEIGHTS' : legacyKey;
    for (const [alias, percent] of Object.entries(weights)) {
      if (percent <= 0) continue;
      routes.push([weightKey(alias), alias]);
      keyedRoutes.push([weightKey(alias), alias]);
    }
    const total = Object.values(weights).reduce((sum, percent) => sum + percent, 0);
    if (total !== 100) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `LLM_EXPERIMENT_*_PERCENT must total 100 (got ${total})`, path: ['LLM_EXPERIMENT_ENABLED'] });
    }
  }
  if (value.LLM_EXPERIMENT_WEIGHTS.trim() && (value.LLM_EXPERIMENT_DEEPSEEK_PERCENT !== 100 || value.LLM_EXPERIMENT_LUNA_PERCENT > 0 || value.LLM_EXPERIMENT_TERRA_PERCENT > 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use LLM_EXPERIMENT_WEIGHTS or the LLM_EXPERIMENT_*_PERCENT variables, not both', path: ['LLM_EXPERIMENT_WEIGHTS'] });
  }
  for (const [key, alias] of routes) {
    if (!knownAliases.has(alias)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key}: unknown model "${alias}" (known: ${[...knownAliases].join(', ')})`, path: [key] });
    }
  }
  for (const [key, alias] of keyedRoutes) {
    if (OPENAI_ALIASES.has(alias) && value.OPENAI_API_KEY.trim() === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `OPENAI_API_KEY is required when ${key} uses ${alias}`, path: [key] });
    }
  }
  // DeepSeek stays the floor for any unconfigured route; only a setup that never reaches
  // it (e.g. local-only with LLM_FALLBACK_MODEL=none) may leave its key empty.
  const usesDeepSeek = routes.some(([, alias]) => alias === 'deepseek'
    || value.LLM_REGISTRY.models.some(model => model.alias === alias && model.provider === 'deepseek'));
  if (value.AI_ENABLED && usesDeepSeek && value.DEEPSEEK_API_KEY.trim() === '') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'DEEPSEEK_API_KEY is required while a route or the fallback uses DeepSeek', path: ['DEEPSEEK_API_KEY'] });
  }
  if (value.NODE_ENV !== 'production') return;
  for (const key of ['OPENAI_API_KEY', 'LLM_CUSTOM_API_KEY'] as const) {
    if (value[key].trim() !== '' && /^(change-me|test)$/i.test(value[key].trim())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key} must not use a placeholder in production`, path: [key] });
    }
  }
  for (const key of PRODUCTION_SECRET_KEYS) {
    if (/^(change-me|test)$/i.test(value[key])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key} must not use a placeholder in production`, path: [key] });
    }
  }
  try {
    if (new URL(value.PUBLIC_BASE_URL).protocol !== 'https:' || KNOWN_PLACEHOLDER_URLS.has(value.PUBLIC_BASE_URL)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'PUBLIC_BASE_URL must be a configured HTTPS URL in production', path: ['PUBLIC_BASE_URL'] });
    }
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'PUBLIC_BASE_URL must be a configured HTTPS URL in production', path: ['PUBLIC_BASE_URL'] });
  }
  // Fail startup rather than let a dev-only accelerator ship: FOLLOWUP_DEV_MINUTES
  // would template real customers minutes after they wrote, and an allowlist in
  // production would silently suppress every non-listed lead.
  if (value.FOLLOWUP_DEV_MINUTES > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_MINUTES must be 0 in production', path: ['FOLLOWUP_DEV_MINUTES'] });
  }
  if (value.FOLLOWUP_DEV_CONSENT_SECONDS > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_CONSENT_SECONDS must be 0 in production', path: ['FOLLOWUP_DEV_CONSENT_SECONDS'] });
  }
  if (value.FOLLOWUP_DEV_PERSUASION_SECONDS > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_PERSUASION_SECONDS must be 0 in production', path: ['FOLLOWUP_DEV_PERSUASION_SECONDS'] });
  }
  if (value.FOLLOWUP_DEV_RECURRING_SECONDS > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_RECURRING_SECONDS must be 0 in production', path: ['FOLLOWUP_DEV_RECURRING_SECONDS'] });
  }
  if (value.FOLLOWUP_DEV_RECURRING_MIN_SILENCE_SECONDS > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_RECURRING_MIN_SILENCE_SECONDS must be 0 in production', path: ['FOLLOWUP_DEV_RECURRING_MIN_SILENCE_SECONDS'] });
  }
  if (value.FOLLOWUP_DEV_ALLOWLIST_PHONES.trim() !== '') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DEV_ALLOWLIST_PHONES must be empty in production', path: ['FOLLOWUP_DEV_ALLOWLIST_PHONES'] });
  }
  if (value.FOLLOWUP_DIGEST_DEV_FORCE) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_DIGEST_DEV_FORCE must be false in production', path: ['FOLLOWUP_DIGEST_DEV_FORCE'] });
  }
  if (value.RETURNING_DEV_GAP_SECONDS > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'RETURNING_DEV_GAP_SECONDS must be 0 in production', path: ['RETURNING_DEV_GAP_SECONDS'] });
  }
  // A recurring send with no approved template name would fail at Meta on every tick.
  if (value.FOLLOWUP_RECURRING_ENABLED && value.FOLLOWUP_RECURRING_TEMPLATE_NAME.trim() === '') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'FOLLOWUP_RECURRING_TEMPLATE_NAME is required when FOLLOWUP_RECURRING_ENABLED=true', path: ['FOLLOWUP_RECURRING_TEMPLATE_NAME'] });
  }
});

export const env = envSchema.parse(process.env);

/** Silence after which a new inbound is a RETURN. Dev override is sub-hour for testing. */
export function returningGapMs(): number {
  if (env.RETURNING_DEV_GAP_SECONDS > 0) return env.RETURNING_DEV_GAP_SECONDS * 1_000;
  return env.RETURNING_GAP_HOURS * 3_600_000;
}

/**
 * Both template paths can now be unlocked by the SAME customer "sí": the one-shot
 * fires at `FOLLOWUP_HOURS_AFTER_INBOUND`, the recurring cadence at
 * `FOLLOWUP_RECURRING_INTERVAL_MONTHS`. When the two template names are identical the
 * customer receives the exact same message twice, weeks apart, which reads as a bug to
 * them and costs Meta quality rating.
 *
 * A warning rather than a startup failure: the duplicate is a content problem, not a
 * compliance one, and refusing to boot would take the whole bot down over it.
 */
export function warnOnDuplicateFollowupTemplates(warn: (message: string) => void): void {
  if (!env.ALLOW_FOLLOWUP_TEMPLATE || !env.FOLLOWUP_RECURRING_ENABLED) return;

  const templatePairs = [
    ['FOLLOWUP_TEMPLATE_NAME', env.FOLLOWUP_TEMPLATE_NAME, 'FOLLOWUP_RECURRING_TEMPLATE_NAME', env.FOLLOWUP_RECURRING_TEMPLATE_NAME],
    ['FOLLOWUP_TEMPLATE_NAME_EN', env.FOLLOWUP_TEMPLATE_NAME_EN, 'FOLLOWUP_RECURRING_TEMPLATE_NAME_EN', env.FOLLOWUP_RECURRING_TEMPLATE_NAME_EN],
  ] as const;

  for (const [oneShotKey, oneShotValue, recurringKey, recurringValue] of templatePairs) {
    const oneShot = oneShotValue.trim();
    const recurring = recurringValue.trim();
    if (!oneShot || !recurring || oneShot !== recurring) continue;
    warn(
      `[FOLLOWUP] ${oneShotKey} and ${recurringKey} are both "${oneShot}": `
      + 'a consented customer will receive the same template twice. Submit a distinct recurring template.',
    );
  }
}
