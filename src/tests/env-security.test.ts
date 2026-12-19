import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, envSchema, returningGapMs, warnOnDuplicateFollowupTemplates } from '../config/env.js';

const productionEnv = {
  NODE_ENV: 'production',
  PUBLIC_BASE_URL: 'https://bot.example.com',
  WHATSAPP_VERIFY_TOKEN: 'verify-fixture-value',
  WHATSAPP_ACCESS_TOKEN: 'access-fixture-value',
  WHATSAPP_APP_SECRET: 'app-secret-fixture-value',
  WHATSAPP_PHONE_NUMBER_ID: 'phone-id-fixture',
  WHATSAPP_BUSINESS_ACCOUNT_ID: 'account-id-fixture',
  OWNER_NAME: 'Owner',
  PARTNER_NAME: 'Partner',
  OWNER_PERSONAL_WHATSAPP_NUMBER: '15550000001',
  DEEPSEEK_API_KEY: 'deepseek-fixture-value',
};

describe('production environment security', () => {
  it('accepts configured production credentials and the DeepSeek API host', () => {
    expect(envSchema.safeParse(productionEnv).success).toBe(true);
  });

  it.each([['20', '9'], ['9', '9']])('rejects an empty or inverted template send window: start=%s end=%s', (start, end) => {
    expect(envSchema.safeParse({ ...productionEnv, FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA: start, FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA: end }).success).toBe(false);
    expect(envSchema.safeParse({ ...productionEnv, FOLLOWUP_TEMPLATE_SEND_START_HOUR_BOGOTA: '0', FOLLOWUP_TEMPLATE_SEND_END_HOUR_BOGOTA: '24' }).success).toBe(true);
  });

  it('rejects the persuasion dev accelerator in production', () => {
    expect(envSchema.safeParse({ ...productionEnv, FOLLOWUP_PERSUASION_IMAGE_TYPES: 'a,b,c,d,e' }).success).toBe(false);
    expect(envSchema.safeParse({ ...productionEnv, FOLLOWUP_DEV_PERSUASION_SECONDS: '30' }).success).toBe(false);
    expect(envSchema.safeParse({ ...productionEnv, FOLLOWUP_PERSUASION_ENABLED: 'true' }).success).toBe(true);
  });

  it('rejects placeholder production credentials', () => {
    expect(envSchema.safeParse({ ...productionEnv, WHATSAPP_VERIFY_TOKEN: 'change-me' }).success).toBe(false);
  });

  it.each([
    'http://api.deepseek.com',
    'https://deepseek.example.com',
  ])('rejects unsafe DeepSeek endpoint %s', DEEPSEEK_BASE_URL => {
    expect(envSchema.safeParse({ ...productionEnv, DEEPSEEK_BASE_URL }).success).toBe(false);
  });

  it.each([
    ['FOLLOWUP_DEV_MINUTES', '2'],
    ['FOLLOWUP_DEV_CONSENT_SECONDS', '30'],
    ['FOLLOWUP_DEV_RECURRING_SECONDS', '45'],
    ['FOLLOWUP_DEV_RECURRING_MIN_SILENCE_SECONDS', '120'],
    ['FOLLOWUP_DEV_ALLOWLIST_PHONES', '573000000001'],
    ['RETURNING_DEV_GAP_SECONDS', '110'],
  ])('rejects dev-only follow-up accelerator %s in production', (key, value) => {
    expect(envSchema.safeParse({ ...productionEnv, [key]: value }).success).toBe(false);
  });

  it('rejects recurring follow-ups enabled with no approved template name', () => {
    const result = envSchema.safeParse({
      ...productionEnv,
      FOLLOWUP_RECURRING_ENABLED: 'true',
      FOLLOWUP_RECURRING_TEMPLATE_NAME: '',
    });
    expect(result.success).toBe(false);
  });
});

describe('follow-up switches stay independent', () => {
  /**
   * Regression guard: these two switches were once aliased to each other, which made
   * enabling the consent ask silently authorise the separate one-shot template path.
   * They gate different things and must never be collapsed.
   */
  it('does not let FOLLOWUP_CONSENT_ASK_ENABLED imply ALLOW_FOLLOWUP_TEMPLATE', () => {
    const parsed = envSchema.parse({ ...productionEnv, FOLLOWUP_CONSENT_ASK_ENABLED: 'true' });
    expect(parsed.FOLLOWUP_CONSENT_ASK_ENABLED).toBe(true);
    expect(parsed.ALLOW_FOLLOWUP_TEMPLATE).toBe(false);
  });

  it('does not let ALLOW_FOLLOWUP_TEMPLATE imply FOLLOWUP_CONSENT_ASK_ENABLED', () => {
    const parsed = envSchema.parse({ ...productionEnv, ALLOW_FOLLOWUP_TEMPLATE: 'true' });
    expect(parsed.ALLOW_FOLLOWUP_TEMPLATE).toBe(true);
    expect(parsed.FOLLOWUP_CONSENT_ASK_ENABLED).toBe(false);
  });

  it('keeps the live one-shot template keys as first-class config', () => {
    const parsed = envSchema.parse({
      ...productionEnv,
      FOLLOWUP_TEMPLATE_NAME: 'custom_template_v2',
      FOLLOWUP_HOURS_AFTER_INBOUND: '30',
    });
    expect(parsed.FOLLOWUP_TEMPLATE_NAME).toBe('custom_template_v2');
    expect(parsed.FOLLOWUP_HOURS_AFTER_INBOUND).toBe(30);
  });

  it('keeps the consent ask inside the 24h free-form window', () => {
    // An out-of-range value must never be used verbatim. It falls back to the
    // safe default (18), which is deliberately below the 23 ceiling: eligibility
    // also requires the window to still be open, so 23 left only a ~50 minute
    // slot per customer and a single missed tick killed the ask.
    const parsed = envSchema.parse({ ...productionEnv, FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND: '24' })
      .FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND;
    expect(parsed).toBeLessThanOrEqual(23);
    expect(parsed).toBe(18);
  });

  it('still honours an explicit in-range override', () => {
    expect(envSchema.parse({ ...productionEnv, FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND: '20' })
      .FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND).toBe(20);
  });

  it('keeps all three outbound switches independent', () => {
    const parsed = envSchema.parse({
      ...productionEnv,
      FOLLOWUP_RECURRING_ENABLED: 'true',
      FOLLOWUP_RECURRING_TEMPLATE_NAME: 'tour_followup_nodate_v1',
    });
    expect(parsed.FOLLOWUP_RECURRING_ENABLED).toBe(true);
    expect(parsed.ALLOW_FOLLOWUP_TEMPLATE).toBe(false);
    expect(parsed.FOLLOWUP_CONSENT_ASK_ENABLED).toBe(false);
  });

  it('defaults the recurring cap to 12 sends', () => {
    expect(envSchema.parse(productionEnv).FOLLOWUP_MAX_RECURRING_SENDS).toBe(12);
  });
});

describe('returning-gap timing', () => {
  const devEnv = { ...productionEnv, NODE_ENV: 'development', PUBLIC_BASE_URL: 'http://127.0.0.1:3000' };

  it('defaults the return gap to 71 hours, under the 72h recurring floor', () => {
    expect(envSchema.parse(devEnv).RETURNING_GAP_HOURS).toBe(71);
  });

  it('accepts the dev override outside production and rejects it in production', () => {
    expect(envSchema.safeParse({ ...devEnv, RETURNING_DEV_GAP_SECONDS: '110' }).success).toBe(true);
    expect(envSchema.safeParse({ ...productionEnv, RETURNING_DEV_GAP_SECONDS: '110' }).success).toBe(false);
  });

  it('uses the seconds override when set, hours otherwise', () => {
    const hours = env.RETURNING_GAP_HOURS;
    const seconds = env.RETURNING_DEV_GAP_SECONDS;
    try {
      env.RETURNING_DEV_GAP_SECONDS = 110;
      expect(returningGapMs()).toBe(110_000);
      env.RETURNING_DEV_GAP_SECONDS = 0;
      expect(returningGapMs()).toBe(hours * 3_600_000);
    } finally {
      env.RETURNING_GAP_HOURS = hours;
      env.RETURNING_DEV_GAP_SECONDS = seconds;
    }
  });
});

describe('duplicate follow-up template warning', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['FOLLOWUP_TEMPLATE_NAME', 'FOLLOWUP_RECURRING_TEMPLATE_NAME'],
    ['FOLLOWUP_TEMPLATE_NAME_EN', 'FOLLOWUP_RECURRING_TEMPLATE_NAME_EN'],
  ] as const)('warns when %s duplicates %s', (oneShotKey, recurringKey) => {
    vi.spyOn(env, 'ALLOW_FOLLOWUP_TEMPLATE', 'get').mockReturnValue(true);
    vi.spyOn(env, 'FOLLOWUP_RECURRING_ENABLED', 'get').mockReturnValue(true);
    vi.spyOn(env, oneShotKey, 'get').mockReturnValue('duplicate_template');
    vi.spyOn(env, recurringKey, 'get').mockReturnValue('duplicate_template');
    const warn = vi.fn();

    warnOnDuplicateFollowupTemplates(warn);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${oneShotKey} and ${recurringKey}`));
  });
});

describe('LLM provider configuration', () => {
  it('defaults every purpose to DeepSeek even when an OpenAI key is set', () => {
    for (const NODE_ENV of ['production', 'development']) {
      expect(envSchema.parse({ ...productionEnv, NODE_ENV, OPENAI_API_KEY: 'sk-proj-fixture' })).toMatchObject({
        LLM_PRIMARY_MODEL: 'deepseek', LLM_ANALYZER_MODEL: 'deepseek', LLM_FOLLOWUP_MODEL: 'deepseek',
        LLM_FALLBACK_MODEL: 'deepseek', LLM_AUTO_FAILOVER_ENABLED: true,
      });
    }
    expect(envSchema.parse({ ...productionEnv, OPENAI_API_KEY: 'sk-proj-fixture', LLM_PRIMARY_MODEL: 'terra' }).LLM_PRIMARY_MODEL).toBe('terra');
  });

  it('boots on DeepSeek when OpenAI models are configured without a key', () => {
    const parsed = envSchema.parse({ ...productionEnv, LLM_PRIMARY_MODEL: 'terra', LLM_ANALYZER_MODEL: 'luna', LLM_FOLLOWUP_MODEL: 'terra' });
    expect(parsed).toMatchObject({ LLM_PRIMARY_MODEL: 'deepseek', LLM_ANALYZER_MODEL: 'deepseek', LLM_FOLLOWUP_MODEL: 'deepseek' });
    expect(parsed.OPENAI_API_KEY).toBe('');
  });

  it('requires OPENAI_API_KEY when the fallback uses an OpenAI model', () => {
    expect(envSchema.safeParse({ ...productionEnv, LLM_FALLBACK_MODEL: 'terra' }).success).toBe(false);
    expect(envSchema.safeParse({ ...productionEnv, LLM_FALLBACK_MODEL: 'terra', OPENAI_API_KEY: 'sk-proj-fixture' }).success).toBe(true);
  });

  it('requires OPENAI_API_KEY when an experiment arm uses OpenAI', () => {
    const experiment = { LLM_EXPERIMENT_ENABLED: 'true', LLM_EXPERIMENT_DEEPSEEK_PERCENT: '80', LLM_EXPERIMENT_LUNA_PERCENT: '10', LLM_EXPERIMENT_TERRA_PERCENT: '10' };
    expect(envSchema.safeParse({ ...productionEnv, ...experiment }).success).toBe(false);
    expect(envSchema.safeParse({ ...productionEnv, ...experiment, OPENAI_API_KEY: 'sk-proj-fixture' }).success).toBe(true);
  });

  it.each(['', 'oops', '-1', '101', '1.5'])('rejects invalid experiment weight %s even when defaults would total 100', value => {
    expect(envSchema.safeParse({ ...productionEnv, LLM_EXPERIMENT_LUNA_PERCENT: value }).success).toBe(false);
  });

  it('rejects experiment percentages that do not total 100', () => {
    expect(envSchema.safeParse({
      ...productionEnv, OPENAI_API_KEY: 'sk-proj-fixture', LLM_EXPERIMENT_ENABLED: 'true',
      LLM_EXPERIMENT_DEEPSEEK_PERCENT: '50', LLM_EXPERIMENT_LUNA_PERCENT: '30', LLM_EXPERIMENT_TERRA_PERCENT: '30',
    }).success).toBe(false);
  });

  it('rejects an unknown model alias', () => {
    expect(envSchema.safeParse({ ...productionEnv, LLM_PRIMARY_MODEL: 'gpt-5.5' }).success).toBe(false);
  });

  it.each(['http://api.openai.com/v1', 'https://openai.example.com/v1'])('rejects unsafe OpenAI endpoint %s', OPENAI_BASE_URL => {
    expect(envSchema.safeParse({ ...productionEnv, OPENAI_BASE_URL }).success).toBe(false);
  });

  it('rejects a placeholder OpenAI key in production', () => {
    expect(envSchema.safeParse({ ...productionEnv, OPENAI_API_KEY: 'change-me' }).success).toBe(false);
  });
});
