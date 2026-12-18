import Database from 'better-sqlite3';
import { migrate } from '../../db/migrate.js';
import { createRepositories } from '../../db/repositories/index.js';
import { processMessage } from '../../services/response-engine.js';
import type { ProcessMessageOutput, ProcessMessageInput } from '../../services/response-engine.js';
import type { ConversationMode, Repositories } from '../../db/repositories/index.js';
import type { LlmResult, LlmTurn } from '../../services/llm/llm-client.js';
import type { LlmClientInput } from '../../services/llm/llm-client.js';
import type { Scenario, ScenarioTurn } from './schema.js';
import { getDynamicService, getOperatorCatalog, getSkills, loadSkills, setDynamicService } from '../../services/skill-loader.js';
import { allSitesActivePayload, useAllSitesActive } from '../helpers/all-sites-catalog.js';
import { getActiveExperience } from '../../services/product-registry.js';
import { resolveLanguage } from '../../services/qualification-engine.js';
import { DynamicDataService, PRICING_NOT_AVAILABLE } from '../../services/dynamic-data-service.js';
import type { InternalDynamicData, InternalPaymentData } from '../../services/dynamic-data-service.js';
import { DEFAULT_SITE_ID } from '../../services/dynamic-data-schema.js';

export interface TurnRecord {
  turnNumber: number;
  user: string;
  reply: string;
  processOutput: EvaluationOutput;
}

export type EvaluationOutput = ProcessMessageOutput & Partial<Record<
  'queueForReactivationAfterWindow' | 'reactivationEligible' | 'reactivationSegment' | 'conversationStarted' | 'meaningfulSecondInbound' | 'qualified' | 'leadLifecycle' | 'bookingIntent' | 'handoffCreated' | 'suppressGenericFollowups',
  boolean | number | string
>>;

export interface RunContext {
  repos: Repositories;
  db: Database.Database;
  customerPhone: string;
  turns: TurnRecord[];
  destroy: () => void;
}

/**
 * Replayed history is backdated into this window so every replayed row is
 * strictly older than the live turn that follows, whatever the machine speed.
 * One minute is far below `RETURNING_GAP_HOURS` (71h), so a replay can never be
 * read as a returning customer, and far above the millisecond collisions that
 * made `hasMessageBefore` miss the history entirely on a fast CI runner.
 */
const REPLAY_HISTORY_GAP_MS = 60_000;
/** Spacing between replayed turns, so their order is unambiguous. */
const REPLAY_TURN_STEP_MS = 1_000;
/** The mock reply of a replayed turn lands just after its inbound. */
const REPLAY_REPLY_STEP_MS = 100;

export function defaultMockResult(reply: string, overrides?: Partial<LlmTurn>): LlmResult | null {
  if (!reply) return null;
  const turn: LlmTurn = {
    reply,
    sales_phase: overrides?.sales_phase ?? 'discovery',
    action: overrides?.action ?? 'answer',
    collected_fields: overrides?.collected_fields ?? {
      name: null, plan: null, people: null, date: null, transport_need: null, pet: null,
    },
    lead: overrides?.lead ?? {
      intent: 'curious', buying_signals: [], blockers: [], score_delta: 0, confidence: 0.5,
    },
    img: overrides?.img ?? false,
  };
  return { turn, tokens: { prompt: 100, completion: 20 } };
}

export type MockLlmFunction = (input: LlmClientInput) => Promise<LlmResult | null>;

export interface RunOptions {
  customerPhone?: string;
  phoneSuffix?: number;
}

function createDynamicData(scenario: Scenario): InternalDynamicData {
  const seed = scenario.seedSystem;
  const experience = getActiveExperience(getSkills());
  const rawAvailability = Array.isArray(seed?.availability)
    ? seed.availability
    : seed?.availability ? [seed.availability] : [];
  const currentDate = seed?.currentDate?.slice(0, 10) ?? '2026-01-01';
  const availability = rawAvailability
    .filter(item => !/^\d{4}-\d{2}-\d{2}$/.test(item.date) || item.date >= currentDate)
    .map(item => ({ date: item.date, status: item.status, slotsApprox: 'remainingSpots' in item ? item.remainingSpots : null }));
  const policy = seed?.reservationPolicy;
  const payments: InternalPaymentData | null = policy
    && policy.depositPercent !== null
    && policy.securePaymentLinkAvailable !== null
    && policy.reschedulingAllowed !== null
    ? {
      currency: experience.pricing.currency,
      deposit: {
        type: 'percentage', value: policy.depositPercent, label: `${policy.depositPercent}%`, calculationRule: 'Test scenario policy',
        remainingBalance: { type: 'percentage', value: 100 - policy.depositPercent },
      },
      methods: policy.securePaymentLinkAvailable ? [{
        id: 'secure_link', name: 'Secure payment link', type: 'link', enabled: true,
        currency: experience.pricing.currency, requiresPaymentProof: false,
      }] : [],
      confirmation: { automatic: false, requiresTeamValidation: true, message: 'Test scenario confirmation' },
      displayPolicy: {
        showMethodsAfterAvailabilityValidation: true,
        showWhenCustomerAsks: true,
        neverRequestFullPaymentWithoutConfirmation: true,
      },
    }
    : null;
  const availabilityBlock = {
    lastUpdated: seed?.currentDate ?? '2026-01-01',
    timezone: seed?.timezone ?? 'America/Bogota',
    availableDates: availability,
    botRule: seed?.availabilityVerified ? 'Availability is authoritative for this test scenario.' : 'Confirm availability with the team.',
  };

  return {
    experiences: {
      [experience.id]: {
        plans: experience.plans.map(plan => ({
          id: plan.id,
          siteId: DEFAULT_SITE_ID,
          name: plan.name,
          duration: plan.duration,
          shortDescription: plan.shortDescription,
          benefits: plan.benefits,
          keywords: plan.keywords,
          galleryTheme: plan.galleryTheme,
          selectionAliases: plan.selectionAliases,
          includedAddonIds: plan.includedAddonIds,
          calculation: plan.calculation,
          clarifications: plan.clarifications ?? [],
          imageId: plan.imageId,
        })),
        pricing: {
          currency: experience.pricing.currency,
          lastUpdated: seed?.currentDate ?? '2026-01-01',
          items: experience.pricing.items.map(item => ({
            id: item.id,
            kind: item.kind,
            category: item.category,
            quoteMode: item.quoteMode,
            role: item.role,
            siteId: DEFAULT_SITE_ID,
            planId: item.planId,
            label: item.label,
            pricePerPerson: item.pricePerPerson,
            couplePrice: item.couplePrice,
            peopleIncluded: item.peopleIncluded,
            publiclyShow: item.publiclyShow,
          })),
          botRules: experience.pricing.botRules,
        },
        availability: availabilityBlock,
        sites: {
          [DEFAULT_SITE_ID]: {
            id: DEFAULT_SITE_ID,
            clarifications: [],
            rules: experience.pricing.botRules,
            availability: availabilityBlock,
          },
        },
      },
    },
    media: null,
    payments,
  };
}

function createDynamicService(data: InternalDynamicData | null, fresh: boolean): DynamicDataService {
  const service = new DynamicDataService('https://conversation-eval.invalid/dynamic.json', 0);
  service.getData = () => data;
  service.forceRefresh = async () => undefined;
  service.refreshIfStale = async () => undefined;
  Object.defineProperty(service, 'lastFetchOk', { get: () => fresh });
  return service;
}

export function createRunContext(options: RunOptions): RunContext {
  const db = new Database(':memory:');
  migrate(db);
  const repos = createRepositories(db);

  const phone = options.customerPhone ?? `57300${String(options.phoneSuffix ?? 0).padStart(7, '0')}`;

  return {
    repos,
    db,
    customerPhone: phone,
    turns: [],
    destroy: () => db.close(),
  };
}

function applyQualificationSeed(
  repos: Repositories,
  phone: string,
  seed?: {
    name?: string;
    people?: number;
    date?: string | null;
    transport?: string;
    transportNeed?: string;
    plan?: string;
    leadScore?: number;
  },
): void {
  if (!seed) return;
  repos.conversation.upsert(phone, {
    collected_name: seed.name,
    collected_people: seed.people,
    collected_date: seed.date,
    collected_transport_need: seed.transportNeed ?? seed.transport,
    collected_plan: seed.plan,
  });
  if (seed.leadScore !== undefined) repos.conversation.updateLeadScore(phone, seed.leadScore);
}

export function applyScenarioSeeds(ctx: RunContext, scenario: Scenario): () => void {
  applyQualificationSeed(ctx.repos, ctx.customerPhone, scenario.seedQualification);

  const seed = scenario.seedConversation;
  if (seed) {
    applyQualificationSeed(ctx.repos, ctx.customerPhone, seed.qualification);
    if (seed.phase) ctx.repos.conversation.setSalesPhase(ctx.customerPhone, seed.phase);
    if (seed.conversationMode) ctx.repos.conversation.setMode(ctx.customerPhone, seed.conversationMode as ConversationMode);
    if (seed.softClosed) ctx.repos.conversation.setSoftClosed(ctx.customerPhone);
    if (seed.priceGiven) ctx.repos.conversation.setPriceGiven(ctx.customerPhone);
    if (seed.adReferral) {
      ctx.repos.conversation.upsert(ctx.customerPhone, {
        ad_referral_json: JSON.stringify({ headline: seed.adReferral.headline, source_type: seed.adReferral.sourceType }),
      });
    }
    // Seed followup subscription status: primarily for consent-path testing.
    if (seed.followupStatus) {
      ctx.repos.followupSubscription.ensureExists(ctx.customerPhone);
      const status = seed.followupStatus;
      if (status === 'pending') {
        ctx.repos.followupSubscription.markAsked(ctx.customerPhone, null);
      } else if (status === 'active') {
        ctx.repos.followupSubscription.markAsked(ctx.customerPhone, null);
        ctx.repos.followupSubscription.affirm(ctx.customerPhone, `test_seed_${Date.now()}`, 'test_seed');
      } else if (status === 'declined') {
        ctx.repos.followupSubscription.markAsked(ctx.customerPhone, null);
        ctx.repos.followupSubscription.decline(ctx.customerPhone, `test_seed_${Date.now()}`);
      } else if (status === 'revoked') {
        ctx.repos.followupSubscription.markAsked(ctx.customerPhone, null);
        ctx.repos.followupSubscription.affirm(ctx.customerPhone, `test_seed_${Date.now()}`, 'test_seed');
        ctx.repos.followupSubscription.revoke(ctx.customerPhone, 'test_seed');
      }
      // 'unasked' is the default state, so no action needed
    }
  }

  const dynamicAvailable = scenario.seedSystem?.dynamicSkillAvailable;
  const reopenPausedSites = scenario.seedSystem?.reopenPausedSites === true;
  if (reopenPausedSites && dynamicAvailable !== undefined) {
    throw new Error(`${scenario.id}: reopenPausedSites cannot be combined with dynamicSkillAvailable`);
  }
  const previousDynamicService = dynamicAvailable !== undefined || reopenPausedSites ? getDynamicService() : null;
  // Reopens the catalog in use (the served feed in the live pass; the CI fixture offline).
  if (reopenPausedSites) useAllSitesActive(allSitesActivePayload(getOperatorCatalog() ?? undefined));
  const restoreReopened = (): void => {
    if (!reopenPausedSites) return;
    setDynamicService(previousDynamicService);
    loadSkills();
  };
  if (dynamicAvailable !== undefined) {
    setDynamicService(createDynamicService(dynamicAvailable ? createDynamicData(scenario) : null, dynamicAvailable));
    loadSkills();
  } else {
    const exp = getActiveExperience(getSkills());
    const prevRules = [...exp.pricing.botRules];
    exp.pricing.botRules = exp.pricing.botRules.filter(rule => rule !== PRICING_NOT_AVAILABLE);
    return () => {
      exp.pricing.botRules = prevRules;
      restoreReopened();
    };
  }

  return () => {
    if (dynamicAvailable !== undefined) {
      setDynamicService(previousDynamicService);
      loadSkills();
    }
  };
}

/**
 * Moves the whole stored conversation back in time (test DB only), so the next turn
 * arrives after a real silence. Message rows and the conversation timestamps the
 * returning-customer logic reads are shifted together.
 */
function ageConversation(ctx: RunContext, shift: string): void {
  ctx.db.prepare(`UPDATE messages SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, ?) WHERE customer_phone = ?`)
    .run(shift, ctx.customerPhone);
  for (const column of ['first_seen_at', 'last_seen_at', 'price_given_at', 'handed_off_at', 'entry_marker_at']) {
    ctx.db.prepare(`UPDATE conversations SET ${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, ?) WHERE customer_phone = ? AND ${column} IS NOT NULL`)
      .run(shift, ctx.customerPhone);
  }
}

export async function runTurn(
  ctx: RunContext,
  turnDef: ScenarioTurn,
  turnNumber: number,
  mode: 'deterministic' | 'live' = 'deterministic',
): Promise<TurnRecord> {
  if (turnDef.gapDaysBefore) ageConversation(ctx, `-${turnDef.gapDaysBefore} days`);
  // Replayed rows are backdated (see below), so a seed that records "when this
  // happened" has to use the same clock. `setPriceGiven` stamps the real clock:
  // on a replayed turn that puts the quote AFTER the history it belongs to, and
  // `hasTwoAnsweredPostQuoteDoubts` stops at the first row older than the quote,
  // so the post-quote cupo offer never fired (two-doubts-then-cupo-offer 85 -> 62).
  const isBackdatedReplay = mode === 'live' && Boolean(turnDef.replay);
  const replayBaseMs = Date.now() - REPLAY_HISTORY_GAP_MS + turnNumber * REPLAY_TURN_STEP_MS;
  if (isBackdatedReplay) {
    // A live opener can be newer than the backdated replay. Keep it before the
    // replay so REGRESO reads the last actual question, not the opener's.
    const lastAt = ctx.repos.message.getRecentMessages(ctx.customerPhone, 1)[0]?.createdAt;
    if (lastAt && Date.parse(lastAt) >= replayBaseMs) {
      ageConversation(ctx, `-${REPLAY_HISTORY_GAP_MS / 1000} seconds`);
    }
  }
  if (turnDef.seedPriceGiven) {
    ctx.repos.conversation.setPriceGiven(ctx.customerPhone);
    if (isBackdatedReplay) {
      ctx.repos.conversation.upsert(ctx.customerPhone, { price_given_at: new Date(replayBaseMs).toISOString() });
    }
  }
  if (turnDef.seedLeadScore !== undefined) ctx.repos.conversation.updateLeadScore(ctx.customerPhone, turnDef.seedLeadScore);
  applyQualificationSeed(ctx.repos, ctx.customerPhone, turnDef.seedQualification);

  // Replay turns bypass LLM: store inbound and outbound directly with applied seeds.
  if (mode === 'live' && turnDef.replay) {
    // Replayed rows are BACKDATED. They skip the LLM, so three of them run in
    // back-to-back transactions with no awaits and all land in the same
    // millisecond as the live turn that follows. `retargetingWithHistory` asks
    // `hasMessageBefore(phone, entryMarkerAt)` with a strict `<`, so on a fast
    // runner no replayed row counted as earlier history: RETORNO CON HISTORIAL
    // and CONTEXTO PREVIO vanished and the R01 entry segment answered instead,
    // with a brochure and a price (CI ES 2026-11-24, entry-retarget-R01-with-history
    // 47; the same scenario passed 10/10 on a slower local machine). The gap is
    // far below RETURNING_GAP_HOURS, so it cannot turn a replay into a return.
    // `replayBaseMs` is computed once at the top of the turn so clock-bearing
    // seeds (seedPriceGiven) and these rows cannot disagree.
    //
    // The engine persists the conversation language on every processed turn; a
    // replayed turn must too, or a later bare reply ("2") falls back to Spanish.
    const language = resolveLanguage(ctx.repos, ctx.customerPhone, turnDef.user);
    ctx.repos.runInTransaction(() => {
      ctx.repos.conversation.upsert(ctx.customerPhone, { language });
      ctx.repos.message.addMessage({
        customer_phone: ctx.customerPhone,
        direction: 'inbound',
        message_type: 'text',
        body: turnDef.user.slice(0, 1500),
        created_at: new Date(replayBaseMs).toISOString(),
      });
      ctx.repos.message.addMessage({
        customer_phone: ctx.customerPhone,
        direction: 'outbound',
        message_type: 'text',
        body: turnDef.mockReply,
        created_at: new Date(replayBaseMs + REPLAY_REPLY_STEP_MS).toISOString(),
      });
    });
    // Return a minimal output for replay turns (no AI call, no analysis).
    const replayOutput: ProcessMessageOutput = {
      shouldSendReply: true,
      reply: turnDef.mockReply,
      usedAi: false,
      shouldAlertOwner: false,
      shouldSendImage: false,
      shouldSendOwnerImage: false,
      shouldSendGalleryImages: false,
      priceJustGiven: false,
      leadScore: ctx.repos.conversation.getByPhone(ctx.customerPhone)?.lead_score ?? 0,
    };
    return {
      turnNumber,
      user: turnDef.user,
      reply: turnDef.mockReply,
      processOutput: replayOutput,
    };
  }

  const messageId = `sim_${Date.now()}_${turnNumber}`;
  if (turnDef.consentAnswer === 'affirm') {
    ctx.repos.followupSubscription.affirm(ctx.customerPhone, messageId, 'customer_reply');
  } else if (turnDef.consentAnswer === 'decline') {
    ctx.repos.followupSubscription.decline(ctx.customerPhone, messageId);
  }
  const input: ProcessMessageInput = {
    repos: ctx.repos,
    customerPhone: ctx.customerPhone,
    message: turnDef.user.slice(0, 1500),
    messageId,
    consentAcceptedThisTurn: turnDef.consentAnswer === 'affirm',
    consentDeclinedThisTurn: turnDef.consentAnswer === 'decline',
  };

  const output = await processMessage(input);
  if (output.shouldSendReply && output.reply) {
    ctx.repos.runInTransaction(() => {
      ctx.repos.message.addMessage({
        customer_phone: ctx.customerPhone,
        direction: 'outbound',
        message_type: 'text',
        body: output.reply,
        created_at: new Date().toISOString(),
      });
      if (output.outboundDateAction === 'asked') ctx.repos.conversation.setDateAsked(ctx.customerPhone);
      if (output.outboundDateAction === 'options_offered') ctx.repos.conversation.setDateOptionsOffered(ctx.customerPhone);
    });
  }

  return {
    turnNumber,
    user: turnDef.user,
    reply: output.reply,
    processOutput: output,
  };
}
