import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  BookingCandidateRow,
  ConversationRepository,
  ConversationRow,
  MetaAudienceLead,
  MessageAfterRow,
  MessageRepository,
  OutboundMediaRepository,
  OutboundMediaRow,
  DedupeRepository,
  OptOutRepository,
  AiCacheRepository,
  AiUsageRepository,
  OwnerAlertRepository,
  OwnerAlertOutboxRepository,
  OwnerAlertOutboxRow,
  OwnerAlertOutboxStatus,
  UnalertedHandoff,
  MediaSendRepository,
  BridgeSessionRepository,
  BridgeSessionRow,
  ConversationAssignment,
  ConversationMode,
  StatsRepository,
  DailyStats,
  ConversationSummary,
  PhaseBreakdown,
  LineLeadCount,
  StoredMessage,
  RecentMessage,
  SystemErrorRepository,
  SystemErrorRow,
  UnansweredInbound,
  IdentityAliasRepository,
  WebhookQuarantineRepository,
  WebhookQuarantineRow,
  CustomerDataRepository,
  MetaConversionEventName,
  MetaConversionEventRepository,
  TranscriptRepository,
  TranscriptRecord,
  TranscriptTurn,
  DayActivityResult,
  DayFollowUpSummary,
  DayConversationSummary,
  DayMessage,
  LeadPain,
  AiUsageRecordInput,
  AiUsageBreakdown,
  TokenBreakdown,
  PaymentReservationRepository,
  PaymentReservation,
  PaymentReservationCreate,
  DateStatus,
  FollowupConsentRepository,
  FollowupConsentGrantRepository,
  FollowupConsentGrantRow,
  FollowupSubscriptionEventRepository,
  FollowupSubscriptionEventRow,
  FollowupSubscriptionEventKind,
  FollowupSubscriptionEventStatus,
  FollowupSubscriptionStatus,
  FollowupSubscriptionRepository,
  FollowupSubscriptionRow,
  FollowupCandidateRow,
  ConsentAskCandidateRow,
  PersuasionCandidateRow,
  RecurringCandidateRow,
  FollowupEventRepository,
  FollowupEventRow,
  LlmRoutingRepository,
  LlmOverride,
  LlmOverrideHistoryEntry,
  LlmExperimentAssignment,
  LlmServedModelStats,
  LlmAssignedModelFunnel,
  LlmCustomerModelUsage,
} from './types.js';
import { inferNotBookedReason } from './types.js';
import { env } from '../../config/env.js';
import { canonicalizeDateText } from '../../services/date-canonicalizer.js';

/** Direction of the last bot or customer message (team bridge messages are not the bot waiting). */
function lastBotOrCustomerDirection(rows: readonly { direction: string; sender?: string | null }[]): 'inbound' | 'outbound' | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const { direction, sender } = rows[i];
    if (sender === 'operator') continue;
    if (direction === 'inbound' || direction === 'outbound') return direction;
  }
  return null;
}

/** Statuses Meta may have accepted: counted as sent in the report (uncertain included). */
const FOLLOW_UP_SENT_STATUSES: ReadonlySet<string> = new Set(['sent', 'accepted', 'delivered', 'uncertain']);
const FOLLOW_UP_REPLY_WINDOW_HOURS = 72;

const ALLOWED_CONVERSATION_COLUMNS = new Set([
  'language', 'reply_language', 'lead_score', 'last_seen_at', 'opt_out_at', 'handed_off_at',
  'collected_name', 'collected_date', 'collected_date_window', 'date_status', 'collected_people',
  'collected_transport_need', 'collected_lodging_need',
  'collected_pet', 'collected_plan',
  'collected_adults', 'collected_children', 'collected_child_ages_json', 'collected_travel_origin',
  'accepted_addon_ids_json',
  'free_entry_detected', 'ad_referral_json', 'entry_marker', 'entry_temperature', 'entry_marker_at',
  'hot_alert_sent_at', 'urgent_alert_sent_at',
  'price_given_at', 'quote_fingerprint', 'quote_key', 'soft_closed_at',
  'sales_phase', 'lead_intent',
  'assigned_line_id', 'assigned_agent_chat', 'conversation_mode',
  'converted_at', 'gallery_nudged_at',
  'lead_pain', 'lead_pain_detail', 'lead_pain_detected_at',
  'last_entry_marker', 'last_entry_marker_at', 'last_blockers',
  'selected_experience_id',
  // Direct writes are mainly a test/migration seam; production code derives
  // these from collected_date via canonicalDateColumns() in this file.
  'collected_date_canon_year', 'collected_date_canon_month', 'collected_date_canon_day',
]);

/**
 * Best-effort canonical {year, month, day} derived from the free-text
 * `collected_date` value, or all-null when it should be cleared (no
 * recognizable month, or the date was deferred). Computed explicitly rather
 * than through the generic upsert() column loop below because that loop
 * skips `null` values — clearing a stale canonical date needs an explicit
 * `= NULL`, the same pattern already used for collected_date/collected_date_window.
 */
function canonicalDateColumns(dateText: string): { year: number | null; month: number | null; day: number | null } {
  const canonical = canonicalizeDateText(dateText);
  return { year: canonical?.year ?? null, month: canonical?.month ?? null, day: canonical?.day ?? null };
}

/**
 * "Worth following up" gate, shared by the one-shot template and the consent ask so the
 * two can never drift apart. A drive-by "hola" with nothing collected is still excluded.
 *
 * `price_given_at` is part of the gate because a lead who received a full quote is the
 * MOST qualified kind of lead, and neither `collected_plan` nor `collected_people` is
 * guaranteed to be set when that happens: both are written only from regex extraction of
 * the CUSTOMER's own words (`qualification-engine.ts`) or from an LLM structured turn,
 * and the plain-text reply path hardcodes `collected_fields` to all-null
 * (`routed-llm-client.ts`). A lead who entered on a transport-diagnosis entry segment,
 * answered it, then asked "¿qué vale el plan?" gets a real quote while both columns stay
 * NULL — so the narrower gate silently dropped exactly the leads worth re-engaging.
 */
const QUALIFIED_FOR_FOLLOWUP_SQL =
  '(c.collected_plan IS NOT NULL OR c.collected_people IS NOT NULL OR c.price_given_at IS NOT NULL)';

export class SqliteConversationRepo implements ConversationRepository {
  constructor(private db: Database.Database) {}

  getByPhone(phone: string): ConversationRow | undefined {
    return this.db.prepare(
      'SELECT * FROM conversations WHERE customer_phone = ?'
    ).get(phone) as ConversationRow | undefined;
  }

  listFollowupCandidates(input: { silentSinceIso: string; limit: number }): FollowupCandidateRow[] {
    return this.db.prepare(`
      SELECT c.customer_phone, c.language, c.collected_plan, c.selected_experience_id,
             last_in.created_at AS anchor_at
      FROM conversations c
      JOIN (
        SELECT customer_phone, MAX(created_at) AS created_at
        FROM messages WHERE direction = 'inbound' GROUP BY customer_phone
      ) last_in ON last_in.customer_phone = c.customer_phone
      LEFT JOIN followup_consent fc ON fc.customer_phone = c.customer_phone
      LEFT JOIN followup_subscriptions fs ON fs.customer_phone = c.customer_phone
      WHERE c.opt_out_at IS NULL
        AND c.converted_at IS NULL
        AND c.handed_off_at IS NULL
        AND c.soft_closed_at IS NULL
        AND COALESCE(c.conversation_mode, 'bot') IN ('bot', 'human_pending')
        AND ${QUALIFIED_FOR_FOLLOWUP_SQL}
        -- A recorded customer refusal outranks BOTH provenances. An operator grant
        -- is a presumption of consent; "no" is the customer answering the question.
        -- Without this the OR below re-enabled every declined lead that happened to
        -- carry an older /followupgrant, because decline() writes only the
        -- subscription and never revokes the operator row.
        AND COALESCE(fs.status, '') <> 'declined'
        -- ...and the refusal must survive an operator revocation. revoke() rewrites
        -- declined to revoked, so /followuprevoke + /followupgrant used to erase the
        -- "no" from the clause above. The append-only ledger keeps it. Absence of
        -- rows (pre-ledger leads) is deliberately not a refusal.
        AND COALESCE((
          SELECT g.decision FROM followup_consent_grants g
          WHERE g.customer_phone = c.customer_phone AND g.source = 'customer_reply'
          ORDER BY datetime(g.decided_at) DESC, g.id DESC
          LIMIT 1
        ), '') <> 'decline'
        -- Permission check: operator grant (not revoked) OR customer active consent
        AND (
          (fc.customer_phone IS NOT NULL AND fc.revoked_at IS NULL)
          OR (fs.customer_phone IS NOT NULL AND fs.status = 'active')
        )
        AND datetime(last_in.created_at) <= datetime(@silentSinceIso)
        -- Never template over an inbound we never answered.
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.customer_phone = c.customer_phone
            AND m.direction = 'outbound'
            AND m.created_at > last_in.created_at
        )
        -- One delivered OR uncertain template per customer, ever (uncertain may already be with Meta).
        AND NOT EXISTS (
          SELECT 1 FROM followup_events fe
          WHERE fe.customer_phone = c.customer_phone
            AND fe.status IN ('sent', 'uncertain')
        )
      ORDER BY last_in.created_at ASC
      LIMIT @limit
    `).all(input) as FollowupCandidateRow[];
  }

  listConsentAskCandidates(input: {
    silentSinceIso: string;
    windowExpiryIso: string;
    limit: number;
  }): ConsentAskCandidateRow[] {
    return this.db.prepare(`
       SELECT c.customer_phone, c.language, last_in.created_at AS anchor_at,
              (
                SELECT COUNT(*) FROM followup_subscription_events previous_ask
                WHERE previous_ask.customer_phone = c.customer_phone
                  AND previous_ask.event_kind = 'consent_ask'
                  AND previous_ask.status IN ('accepted', 'delivered', 'uncertain')
              ) AS consent_asks_so_far,
              COALESCE(fs.consent_session, 1) AS consent_session
      FROM conversations c
      JOIN (
        SELECT customer_phone, MAX(COALESCE(meta_sent_at, created_at)) AS created_at
        FROM messages WHERE direction = 'inbound' GROUP BY customer_phone
      ) last_in ON last_in.customer_phone = c.customer_phone
      LEFT JOIN followup_subscriptions fs ON fs.customer_phone = c.customer_phone
      WHERE c.opt_out_at IS NULL
        AND c.converted_at IS NULL
        AND c.handed_off_at IS NULL
        AND c.soft_closed_at IS NULL
        -- Consent is not asked while the team holds the booking (human_pending).
        -- Owner decision 2026-10-26; the one-shot and recurring queries keep
        -- human_pending eligible. The digest reuses this query, so both agree.
        AND COALESCE(c.conversation_mode, 'bot') = 'bot'
        AND ${QUALIFIED_FOR_FOLLOWUP_SQL}
        -- A lead the analyzer marked not_interested is never re-asked. lead_intent
        -- is NULL for anyone never analysed, and in SQLite NULL != 'not_interested'
        -- is NULL (which filters the row out), so the IS NULL branch is REQUIRED:
        -- omitting it would silently exclude most leads.
        AND (c.lead_intent IS NULL OR c.lead_intent != 'not_interested')
        -- Only unasked cycles qualify. Pending/declined/revoked remain excluded;
        -- a pending cycle returns to unasked only through the bounded deferral.
        AND (fs.customer_phone IS NULL OR fs.status = 'unasked')
        -- Silence long enough to ask...
        AND datetime(last_in.created_at) <= datetime(@silentSinceIso)
        -- ...but the free-form 24h window (measured from THEIR message) still open.
        AND datetime(last_in.created_at) > datetime(@windowExpiryIso)
        -- "Never replied": the last message in the thread must be ours.
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.customer_phone = c.customer_phone
            AND m.direction = 'outbound'
            AND m.created_at > last_in.created_at
        )
        -- Event idempotency/retry state is resolved atomically by claim(). A failed
        -- pre-acceptance attempt remains eligible until FOLLOWUP_MAX_ATTEMPTS;
        -- accepted/uncertain asks create a non-unasked subscription and stop here.
      ORDER BY last_in.created_at ASC
      LIMIT @limit
    `).all(input) as ConsentAskCandidateRow[];
  }

  listPersuasionCandidates(input: {
    maxAttempts: number;
    allowlist: string[];
    silentSinceIso: string;
    windowExpiryIso: string;
    cooldownSinceIso: string;
    limit: number;
  }): PersuasionCandidateRow[] {
    return this.db.prepare(`
      SELECT c.customer_phone, c.language, c.collected_plan, c.selected_experience_id,
             COALESCE(last_in.meta_sent_at, last_in.created_at) AS anchor_at, q.id AS quote_id, q.created_at AS quote_at,
             fs.status AS subscription_status
      FROM messages q
      JOIN conversations c ON c.customer_phone = q.customer_phone AND c.collected_plan = q.quoted_plan_id
      JOIN messages last_in ON last_in.id = (
        SELECT MAX(id) FROM messages WHERE customer_phone = q.customer_phone AND direction = 'inbound'
      )
      LEFT JOIN followup_subscriptions fs ON fs.customer_phone = c.customer_phone
      WHERE c.opt_out_at IS NULL
        AND c.converted_at IS NULL
        AND c.handed_off_at IS NULL
        AND c.soft_closed_at IS NULL
        AND COALESCE(c.conversation_mode, 'bot') = 'bot'
        AND c.collected_plan IS NOT NULL
        AND c.price_given_at IS NOT NULL
        AND (c.lead_intent IS NULL OR c.lead_intent != 'not_interested')
        -- Inside the window, before the consent ask (owner decision 2026-12-18). Never while
        -- an ask waits for its answer, after a refusal or after a revocation.
        AND (fs.customer_phone IS NULL OR fs.status IN ('unasked', 'active'))
        -- Same newest-customer-decision rule as canPersuade / the one-shot query.
        AND COALESCE((
          SELECT g.decision FROM followup_consent_grants g
          WHERE g.customer_phone = c.customer_phone AND g.source = 'customer_reply'
          ORDER BY datetime(g.decided_at) DESC, g.id DESC
          LIMIT 1
        ), '') <> 'decline'
        AND q.direction = 'outbound' AND q.quoted_plan_id IS NOT NULL
        AND q.created_at <= @silentSinceIso AND q.created_at > @windowExpiryIso
        AND julianday(COALESCE(last_in.meta_sent_at, last_in.created_at)) > julianday(@windowExpiryIso)
        -- The quote is still the newest message: the customer went silent right after it.
        AND q.id = (SELECT MAX(id) FROM messages WHERE customer_phone = q.customer_phone)
        AND (@allowlist = '[]' OR c.customer_phone IN (SELECT value FROM json_each(@allowlist)))
        AND NOT EXISTS (
          SELECT 1 FROM followup_subscription_events e
          WHERE e.customer_phone = c.customer_phone AND e.event_kind = 'persuasion'
            AND e.cycle_key = 'q:' || q.id AND e.attempts >= @maxAttempts
        )
        AND NOT EXISTS (
          SELECT 1 FROM followup_subscription_events e
          WHERE e.customer_phone = c.customer_phone
            AND e.event_kind = 'persuasion'
            AND e.status IN ('accepted', 'delivered', 'uncertain')
            AND datetime(COALESCE(e.accepted_at, e.delivered_at, e.failed_at, e.updated_at)) > datetime(@cooldownSinceIso)
        )
      ORDER BY q.created_at ASC
      LIMIT @limit
    `).all({ ...input, allowlist: JSON.stringify(input.allowlist) }) as PersuasionCandidateRow[];
  }

  listRecurringCandidates(input: {
    dueBeforeIso: string;
    silentSinceIso: string;
    maxSends: number;
    scanLimit: number;
  }): RecurringCandidateRow[] {
    return this.db.prepare(`
      WITH terminal_recurring AS (
        SELECT customer_phone,
               COALESCE(accepted_at, delivered_at, failed_at) AS terminal_at
        FROM followup_subscription_events
        WHERE event_kind = 'recurring'
          AND status IN ('accepted', 'delivered', 'uncertain')
      ), consent_cycles AS (
        SELECT customer_phone, COUNT(*) AS consent_cycle
        FROM followup_subscription_events
        WHERE event_kind = 'consent_ask'
          AND status IN ('accepted', 'delivered', 'uncertain')
        GROUP BY customer_phone
      ), oneshot_latest AS (
        -- The one-shot template is an outbound in the same consent cycle, so it
        -- anchors the next recurring send. Pre-aggregated to one row per customer
        -- so the join cannot multiply COUNT(tr.terminal_at). 'pending' is the
        -- in-flight one-shot state.
        SELECT fe.customer_phone,
               MAX(COALESCE(fe.sent_at, fe.failed_at, fe.claimed_at)) AS sent_at
        FROM followup_events fe
        JOIN followup_subscriptions fs1 ON fs1.customer_phone = fe.customer_phone
        WHERE fe.status IN ('pending', 'sent', 'uncertain')
          AND datetime(COALESCE(fe.sent_at, fe.failed_at, fe.claimed_at)) >= datetime(fs1.activated_at)
        GROUP BY fe.customer_phone
      )
      SELECT c.customer_phone, c.language, c.collected_plan, c.selected_experience_id,
             COUNT(tr.terminal_at) AS sends_so_far,
             CASE
               WHEN os.sent_at IS NOT NULL
                AND (MAX(tr.terminal_at) IS NULL OR datetime(os.sent_at) > datetime(MAX(tr.terminal_at)))
               THEN os.sent_at
               ELSE COALESCE(MAX(tr.terminal_at), fs.activated_at)
             END AS last_send_at,
             COALESCE(cc.consent_cycle, 0) AS consent_cycle
      FROM conversations c
      JOIN followup_subscriptions fs ON fs.customer_phone = c.customer_phone
      JOIN (
        SELECT customer_phone, MAX(created_at) AS created_at
        FROM messages WHERE direction = 'inbound' GROUP BY customer_phone
      ) last_in ON last_in.customer_phone = c.customer_phone
      LEFT JOIN terminal_recurring tr
        ON tr.customer_phone = c.customer_phone
       AND datetime(tr.terminal_at) >= datetime(fs.activated_at)
      LEFT JOIN oneshot_latest os ON os.customer_phone = c.customer_phone
      LEFT JOIN consent_cycles cc ON cc.customer_phone = c.customer_phone
      WHERE fs.status = 'active'
        AND fs.activated_at IS NOT NULL
        AND c.opt_out_at IS NULL
        AND c.converted_at IS NULL
        AND c.handed_off_at IS NULL
        AND c.soft_closed_at IS NULL
        AND COALESCE(c.conversation_mode, 'bot') IN ('bot', 'human_pending')
        -- A re-engagement template is for a DORMANT customer. Consent authorises
        -- writing later, not interrupting a live conversation, so the customer must
        -- have been silent for the dedicated silence FLOOR (independent of the
        -- cadence interval, so a short/accelerated cadence cannot interleave a
        -- template with a live conversation)...
        AND datetime(last_in.created_at) <= datetime(@silentSinceIso)
        -- ...and the last message in the thread must be ours (never template over
        -- an inbound we have not answered).
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.customer_phone = c.customer_phone
            AND m.direction = 'outbound'
            AND m.created_at > last_in.created_at
        )
        -- In-flight state is resolved atomically by claim(): a fresh claim blocks,
        -- while a stale dispatch becomes terminal uncertain and never resends.
      GROUP BY c.customer_phone, c.language, c.collected_plan,
               c.selected_experience_id, fs.activated_at, cc.consent_cycle, os.sent_at
      HAVING (@maxSends = 0 OR COUNT(tr.terminal_at) < @maxSends)
         AND datetime(last_send_at) <= datetime(@dueBeforeIso)
      -- Oldest first, then a generous memory bound. The exact exponential due filter
      -- runs in the service over this set, so the bound must not be the send limit.
      ORDER BY datetime(last_send_at) ASC
      LIMIT @scanLimit
    `).all(input) as RecurringCandidateRow[];
  }

  listMetaAudienceLeads(): MetaAudienceLead[] {
    const rows = this.db.prepare(
      // A conversation keyed by a BSUID exports the phone Meta later revealed for it.
      `SELECT COALESCE(a.phone, c.customer_phone) AS customer_phone, c.collected_name
       FROM conversations c
       LEFT JOIN customer_identity_aliases a ON a.bsuid = c.customer_phone
       WHERE c.converted_at IS NULL
         AND c.opt_out_at IS NULL
         AND c.ad_referral_json IS NOT NULL
       ORDER BY customer_phone ASC`
    ).all() as Array<{ customer_phone: string; collected_name: string | null }>;
    return rows.map(row => ({ customerPhone: row.customer_phone, collectedName: row.collected_name }));
  }

  upsert(phone: string, data: Record<string, unknown>): void {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT * FROM conversations WHERE customer_phone = ?').get(phone) as ConversationRow | undefined;
    const normalized: Record<string, unknown> = { ...data };

    // Normalize legacy date writes into coherent date_status transitions.
    const rawDateVal = typeof data.collected_date === 'string' ? data.collected_date : null;
    if (typeof normalized.collected_date === 'string') {
      const dateVal = normalized.collected_date;
      if (dateVal === 'tentative_unknown' || dateVal.startsWith('_')) {
        delete normalized.collected_date;
        if (normalized.date_status == null) normalized.date_status = 'deferred';
      } else if (normalized.date_status == null) {
        normalized.date_status = 'selected';
      }
    }
    // Recompute/clear canonical date columns on every status transition that
    // touches collected_date so they never go stale (see canonicalDateColumns).
    let canonicalDate: { year: number | null; month: number | null; day: number | null } | null = null;
    if (normalized.date_status === 'selected' && rawDateVal) {
      canonicalDate = canonicalDateColumns(rawDateVal);
    } else if (normalized.date_status === 'deferred' || normalized.date_status === 'options_offered') {
      canonicalDate = { year: null, month: null, day: null };
    }

    if (existing) {
      const updates: string[] = ['last_seen_at = ?'];
      const values: unknown[] = [now];
      for (const [key, val] of Object.entries(normalized)) {
        if (val !== undefined && val !== null && ALLOWED_CONVERSATION_COLUMNS.has(key)) {
          updates.push(`${key} = ?`);
          values.push(val);
        }
      }
      if (normalized.date_status === 'selected') {
        updates.push('collected_date_window = NULL');
      }
      if (normalized.date_status === 'deferred' || normalized.date_status === 'options_offered') {
        updates.push('collected_date = NULL');
      }
      if (canonicalDate) {
        updates.push('collected_date_canon_year = ?', 'collected_date_canon_month = ?', 'collected_date_canon_day = ?');
        values.push(canonicalDate.year, canonicalDate.month, canonicalDate.day);
      }
      values.push(phone);
      this.db.prepare(`UPDATE conversations SET ${updates.join(', ')} WHERE customer_phone = ?`).run(...values);
    } else {
      const cols: string[] = ['customer_phone', 'first_seen_at', 'last_seen_at'];
      const vals: unknown[] = [phone, now, now];
      for (const [key, val] of Object.entries(normalized)) {
        if (val !== undefined && val !== null && ALLOWED_CONVERSATION_COLUMNS.has(key)) {
          cols.push(key);
          vals.push(val);
        }
      }
      if (canonicalDate?.year != null) {
        cols.push('collected_date_canon_year', 'collected_date_canon_month', 'collected_date_canon_day');
        vals.push(canonicalDate.year, canonicalDate.month, canonicalDate.day);
      }
      const placeholders = cols.map(() => '?').join(', ');
      this.db.prepare(`INSERT INTO conversations (${cols.join(', ')}) VALUES (${placeholders})`).run(...vals);
    }
  }

  getHandedOffAt(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT handed_off_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { handed_off_at: string | null } | undefined;
    return row?.handed_off_at ?? null;
  }

  setHandedOff(phone: string): void {
    this.db.prepare(
      'UPDATE conversations SET handed_off_at = ? WHERE customer_phone = ?'
    ).run(new Date().toISOString(), phone);
  }

  /**
   * Ends the handoff state only. The line assignment is sticky and survives: it is
   * a hash of the phone, so clearing it bought nothing, and `/stopbot`, `/returnbot`
   * and the post-handoff soft close erasing it left every taken-over lead unbookable
   * (`/booking` requires it). Production 2026-12: 29 alerts assigned a line, 4 kept it.
   */
  clearHandoff(phone: string): void {
    this.db.prepare(
      "UPDATE conversations SET handed_off_at = NULL, conversation_mode = 'bot', operator_hold_until = NULL WHERE customer_phone = ?"
    ).run(phone);
  }

  getSoftClosedAt(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT soft_closed_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { soft_closed_at: string | null } | undefined;
    return row?.soft_closed_at ?? null;
  }

  setSoftClosed(phone: string): void {
    this.upsert(phone, { soft_closed_at: new Date().toISOString() });
  }

  clearSoftClosed(phone: string): void {
    this.db.prepare(
      'UPDATE conversations SET soft_closed_at = NULL WHERE customer_phone = ?'
    ).run(phone);
  }

  getPriceGivenAt(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT price_given_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { price_given_at: string | null } | undefined;
    return row?.price_given_at ?? null;
  }

  setPriceGiven(phone: string): void {
    this.upsert(phone, { price_given_at: new Date().toISOString() });
  }

  clearPriceQuote(phone: string): void {
    this.db.prepare('UPDATE conversations SET price_given_at = NULL, quote_fingerprint = NULL, quote_key = NULL WHERE customer_phone = ?').run(phone);
  }

  getLeadScore(phone: string): number {
    const row = this.db.prepare(
      'SELECT lead_score FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { lead_score: number } | undefined;
    return row?.lead_score ?? 0;
  }

  updateLeadScore(phone: string, score: number): void {
    this.db.prepare(
      'UPDATE conversations SET lead_score = ? WHERE customer_phone = ?'
    ).run(score, phone);
  }

  getCollectedFields(phone: string): Record<string, unknown> {
    const row = this.db.prepare(
      'SELECT collected_name, collected_date, collected_date_window, date_status, collected_people, collected_transport_need, collected_lodging_need, collected_pet, collected_plan, collected_adults, collected_children, collected_child_ages_json, collected_travel_origin, language FROM conversations WHERE customer_phone = ?'
    ).get(phone) as Record<string, unknown> | undefined;
    if (!row) return {};
    const fields: Record<string, unknown> = {};
    if (row.collected_name) fields.nombre = row.collected_name;
    if (row.collected_date) fields.fecha = row.collected_date;
    if (row.collected_date_window) fields._date_window = row.collected_date_window;
    fields.dateStatus = this.normalizeDateStatus(row.date_status, row.collected_date, row.collected_date_window);
    // Compat: deferred/options without concrete date expose sentinel for legacy readers.
    if ((fields.dateStatus === 'deferred' || fields.dateStatus === 'options_offered') && !fields.fecha) {
      fields.fecha = 'tentative_unknown';
    }
    if (row.collected_people) fields.personas = row.collected_people;
    if (row.collected_transport_need) fields.transporte = row.collected_transport_need;
    if (row.collected_lodging_need) fields.hospedaje = row.collected_lodging_need;
    if (row.collected_pet) fields.mascota = row.collected_pet;
    if (row.collected_plan) fields.plan = row.collected_plan;
    if (typeof row.collected_adults === 'number') fields.adultos = row.collected_adults;
    if (typeof row.collected_children === 'number') fields.ninos = row.collected_children;
    if (typeof row.collected_child_ages_json === 'string' && row.collected_child_ages_json) {
      const ages = parseChildAgesJson(row.collected_child_ages_json);
      if (ages) fields.edadesNinos = ages;
    }
    if (row.collected_travel_origin) fields.origen = row.collected_travel_origin;
    if (row.language) fields.idioma = row.language;
    return fields;
  }

  clearRetiredPlan(phone: string): void {
    this.db.prepare(
      `UPDATE conversations
       SET collected_plan = NULL, price_given_at = NULL, quote_fingerprint = NULL, quote_key = NULL, sales_phase = NULL
       WHERE customer_phone = ?`
    ).run(phone);
  }

  resetExperienceSalesState(phone: string): void {
    this.db.prepare(
      `UPDATE conversations
       SET collected_plan = NULL,
           price_given_at = NULL,
           quote_fingerprint = NULL,
           quote_key = NULL,
           sales_phase = NULL,
           lead_intent = NULL,
           gallery_nudged_at = NULL,
           soft_closed_at = NULL,
           handed_off_at = NULL,
           assigned_line_id = NULL,
           assigned_agent_chat = NULL,
           conversation_mode = 'bot'
       WHERE customer_phone = ?`
    ).run(phone);
  }

  clearCollectedTransport(phone: string): void {
    this.db.prepare('UPDATE conversations SET collected_transport_need = NULL WHERE customer_phone = ?').run(phone);
  }

  clearCollectedPlan(phone: string): void {
    this.db.prepare('UPDATE conversations SET collected_plan = NULL WHERE customer_phone = ?').run(phone);
  }

  clearCollectedDate(phone: string): void {
    this.db.prepare(
      `UPDATE conversations
       SET collected_date = NULL,
           collected_date_canon_year = NULL,
           collected_date_canon_month = NULL,
           collected_date_canon_day = NULL,
                      date_status = CASE WHEN date_status IN ('selected') THEN 'unasked' ELSE date_status END
       WHERE customer_phone = ?`
    ).run(phone);
  }

  clearCollectedChildAges(phone: string): void {
    this.db.prepare('UPDATE conversations SET collected_child_ages_json = NULL WHERE customer_phone = ?').run(phone);
  }

  getDateStatus(phone: string): DateStatus {
    const row = this.db.prepare(
      'SELECT date_status, collected_date, collected_date_window FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { date_status: string | null; collected_date: string | null; collected_date_window: string | null } | undefined;
    if (!row) return 'unasked';
    return this.normalizeDateStatus(row.date_status, row.collected_date, row.collected_date_window);
  }

  setDateAsked(phone: string): void {
    this.ensureConversation(phone);
    const current = this.getDateStatus(phone);
    if (current === 'selected' || current === 'window' || current === 'deferred' || current === 'options_offered') return;
    this.db.prepare(
      `UPDATE conversations SET date_status = 'asked', collected_date = NULL, collected_date_window = NULL,
        collected_date_canon_year = NULL, collected_date_canon_month = NULL, collected_date_canon_day = NULL
        WHERE customer_phone = ?`
    ).run(phone);
  }

  setDateDeferred(phone: string): void {
    this.ensureConversation(phone);
    this.db.prepare(
      `UPDATE conversations SET date_status = 'deferred', collected_date = NULL, collected_date_window = NULL,
        collected_date_canon_year = NULL, collected_date_canon_month = NULL, collected_date_canon_day = NULL
        WHERE customer_phone = ?`
    ).run(phone);
  }

  setDateOptionsOffered(phone: string): void {
    this.ensureConversation(phone);
    const current = this.getDateStatus(phone);
    if (current === 'selected' || current === 'window') return;
    this.db.prepare(
      `UPDATE conversations SET date_status = 'options_offered', collected_date = NULL, collected_date_window = NULL,
        collected_date_canon_year = NULL, collected_date_canon_month = NULL, collected_date_canon_day = NULL
        WHERE customer_phone = ?`
    ).run(phone);
  }

  setSelectedDate(phone: string, date: string): void {
    this.ensureConversation(phone);
    const canonical = canonicalDateColumns(date);
    this.db.prepare(
      `UPDATE conversations
       SET date_status = 'selected', collected_date = ?, collected_date_window = NULL,
           collected_date_canon_year = ?, collected_date_canon_month = ?, collected_date_canon_day = ?
       WHERE customer_phone = ?`
    ).run(date, canonical.year, canonical.month, canonical.day, phone);
  }

  getCollectedDateWindow(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT collected_date_window FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { collected_date_window: string | null } | undefined;
    return row?.collected_date_window ?? null;
  }

  setCollectedDateWindow(phone: string, window: string | null): void {
    this.ensureConversation(phone);
    if (window) {
      this.db.prepare(
        `UPDATE conversations SET collected_date_window = ?, collected_date = NULL, date_status = 'window',
          collected_date_canon_year = NULL, collected_date_canon_month = NULL, collected_date_canon_day = NULL
          WHERE customer_phone = ?`
      ).run(window, phone);
      return;
    }
    this.db.prepare(
      "UPDATE conversations SET collected_date_window = NULL, date_status = CASE WHEN date_status = 'window' THEN 'unasked' ELSE date_status END WHERE customer_phone = ?"
    ).run(phone);
  }

  private ensureConversation(phone: string): void {
    if (!this.getByPhone(phone)) this.upsert(phone, {});
  }

  private normalizeDateStatus(
    status: unknown,
    collectedDate: unknown,
    collectedWindow: unknown,
  ): DateStatus {
    const allowed: DateStatus[] = ['unasked', 'asked', 'deferred', 'options_offered', 'selected', 'window'];
    if (typeof status === 'string' && (allowed as string[]).includes(status)) {
      return status as DateStatus;
    }
    if (typeof collectedWindow === 'string' && collectedWindow.trim()) return 'window';
    if (typeof collectedDate === 'string' && collectedDate.trim()) {
      if (collectedDate === 'tentative_unknown' || collectedDate.startsWith('_')) return 'deferred';
      return 'selected';
    }
    return 'unasked';
  }

  getCollectedPlan(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT collected_plan FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { collected_plan: string | null } | undefined;
    return row?.collected_plan ?? null;
  }

  getLanguage(phone: string): 'es' | 'en' | null {
    const row = this.db.prepare(
      'SELECT language FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { language: 'es' | 'en' | null } | undefined;
    return row?.language ?? null;
  }

  getReplyLanguage(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT reply_language FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { reply_language: string | null } | undefined;
    return row?.reply_language ?? null;
  }

  getSalesPhase(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT sales_phase FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { sales_phase: string | null } | undefined;
    return row?.sales_phase ?? null;
  }

  setSalesPhase(phone: string, phase: string): void {
    this.upsert(phone, { sales_phase: phase });
  }


  getLeadIntent(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT lead_intent FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { lead_intent: string | null } | undefined;
    return row?.lead_intent ?? null;
  }

  setLeadIntent(phone: string, intent: string): void {
    this.upsert(phone, { lead_intent: intent });
  }

  getAssignment(phone: string): ConversationAssignment | null {
    const row = this.db.prepare(
      'SELECT assigned_line_id, assigned_agent_chat FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { assigned_line_id: string | null; assigned_agent_chat: string | null } | undefined;
    if (!row?.assigned_line_id || !row.assigned_agent_chat) return null;
    return { assignedLineId: row.assigned_line_id, assignedAgentChat: row.assigned_agent_chat };
  }

  setAssignment(phone: string, assignment: ConversationAssignment): void {
    this.upsert(phone, {
      assigned_line_id: assignment.assignedLineId,
      assigned_agent_chat: assignment.assignedAgentChat,
    });
  }

  getMode(phone: string): ConversationMode {
    const row = this.db.prepare(
      'SELECT conversation_mode FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { conversation_mode: ConversationMode | null } | undefined;
    return row?.conversation_mode ?? 'bot';
  }

  setMode(phone: string, mode: ConversationMode): void {
    const enteringHumanPending = mode === 'human_pending' && this.getMode(phone) !== 'human_pending';
    this.upsert(phone, { conversation_mode: mode });
    if (enteringHumanPending) {
      this.db.prepare('UPDATE conversations SET human_pending_at = ? WHERE customer_phone = ?').run(new Date().toISOString(), phone);
    }
  }

  setOperatorHold(phone: string, untilIso: string | null): void {
    this.db.prepare('UPDATE conversations SET operator_hold_until = ? WHERE customer_phone = ?').run(untilIso, phone);
  }

  isOperatorHeld(phone: string, now: Date = new Date()): boolean {
    const until = this.getByPhone(phone)?.operator_hold_until;
    return until != null && Date.parse(until) > now.getTime();
  }

  getSelectedExperienceId(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT selected_experience_id FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { selected_experience_id: string | null } | undefined;
    return row?.selected_experience_id ?? null;
  }

  setSelectedExperienceId(phone: string, experienceId: string): void {
    this.upsert(phone, { selected_experience_id: experienceId });
  }

  clearSelectedExperienceId(phone: string): void {
    this.db.prepare('UPDATE conversations SET selected_experience_id = NULL WHERE customer_phone = ?').run(phone);
  }

  getBookedAt(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT converted_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { converted_at: string | null } | undefined;
    return row?.converted_at ?? null;
  }

  getAcceptedAddonIds(phone: string): string[] {
    const row = this.db.prepare('SELECT accepted_addon_ids_json FROM conversations WHERE customer_phone = ?')
      .get(phone) as { accepted_addon_ids_json: string | null } | undefined;
    if (!row?.accepted_addon_ids_json) return [];
    try {
      const parsed: unknown = JSON.parse(row.accepted_addon_ids_json);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  setAcceptedAddonIds(phone: string, ids: string[]): void {
    this.db.prepare('UPDATE conversations SET accepted_addon_ids_json = ? WHERE customer_phone = ?')
      .run(ids.length > 0 ? JSON.stringify([...new Set(ids)]) : null, phone);
  }

  setBooked(phone: string, atIso?: string): void {
    this.upsert(phone, { converted_at: atIso ?? new Date().toISOString() });
  }

  listBookingCandidates(sinceIso: string, limit: number): BookingCandidateRow[] {
    return this.db.prepare(`
      SELECT * FROM (
        SELECT c.customer_phone, c.collected_name, c.lead_score, c.collected_date, c.collected_plan,
               c.collected_people, c.last_seen_at,
               (SELECT COUNT(*) FROM owner_alerts a WHERE a.customer_phone = c.customer_phone) AS alerts,
               (SELECT COUNT(*) FROM messages m WHERE m.customer_phone = c.customer_phone AND m.sender = 'operator') AS operator_messages,
               (SELECT COUNT(*) FROM messages m WHERE m.customer_phone = c.customer_phone AND m.direction = 'inbound'
                  AND m.message_type IN ('image', 'document')) AS inbound_media,
               (SELECT COUNT(*) FROM messages m WHERE m.customer_phone = c.customer_phone AND m.direction = 'inbound'
                  AND (m.body LIKE '%comprobante%' OR m.body LIKE '%transfer%' OR m.body LIKE '%consign%'
                       OR m.body LIKE '%pagu%' OR m.body LIKE '%abon%' OR m.body LIKE '%receipt%')) AS payment_words,
               (SELECT m.body FROM messages m WHERE m.customer_phone = c.customer_phone AND m.direction = 'inbound'
                  AND m.body IS NOT NULL AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_inbound
        FROM conversations c
        WHERE c.converted_at IS NULL AND datetime(c.last_seen_at) >= datetime(@since)
      )
      WHERE COALESCE(lead_score, 0) >= 80 OR alerts > 0 OR operator_messages > 0 OR inbound_media > 0 OR payment_words > 0
      ORDER BY (inbound_media > 0 OR payment_words > 0) DESC, operator_messages DESC, COALESCE(lead_score, 0) DESC
      LIMIT @limit
    `).all({ since: sinceIso, limit }) as BookingCandidateRow[];
  }

  setLeadPain(phone: string, pain: LeadPain, detail?: string): void {
    this.upsert(phone, {
      lead_pain: pain,
      lead_pain_detail: detail ?? null,
      lead_pain_detected_at: new Date().toISOString(),
    });
  }

  getLeadPain(phone: string): LeadPain | null {
    const row = this.db.prepare(
      'SELECT lead_pain FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { lead_pain: LeadPain | null } | undefined;
    return row?.lead_pain ?? null;
  }

}

export class SqliteBridgeSessionRepo implements BridgeSessionRepository {
  constructor(private db: Database.Database) {}

  open(agentChatId: string, customerPhone: string, returnMode: 'bot' | 'human_only' = 'bot'): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO bridge_sessions (agent_chat_id, customer_phone, opened_at, last_activity_at, return_mode)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_chat_id) DO UPDATE SET customer_phone = ?, last_activity_at = ?, return_mode = ?`
    ).run(agentChatId, customerPhone, now, now, returnMode, customerPhone, now, returnMode);
  }

  close(agentChatId: string): void {
    // Every close path (/end, /chat on another lead, /returnbot, /stopbot, stale reap,
    // relay failure) goes through here, so the lead always remembers who bridged it.
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE conversations SET last_bridge_chat = ?, last_bridge_closed_at = ?
        WHERE customer_phone = (SELECT customer_phone FROM bridge_sessions WHERE agent_chat_id = ?)
      `).run(agentChatId, new Date().toISOString(), agentChatId);
      this.db.prepare('DELETE FROM bridge_sessions WHERE agent_chat_id = ?').run(agentChatId);
    })();
  }

  getByAgentChat(agentChatId: string): BridgeSessionRow | null {
    const row = this.db.prepare(
      'SELECT agent_chat_id, customer_phone, opened_at, last_activity_at, return_mode FROM bridge_sessions WHERE agent_chat_id = ?'
    ).get(agentChatId) as { agent_chat_id: string; customer_phone: string; opened_at: string; last_activity_at: string; return_mode: 'bot' | 'human_only' } | undefined;
    if (!row) return null;
    return { agentChatId: row.agent_chat_id, customerPhone: row.customer_phone, openedAt: row.opened_at, lastActivityAt: row.last_activity_at, returnMode: row.return_mode };
  }

  getByCustomer(customerPhone: string): BridgeSessionRow | null {
    const row = this.db.prepare(
      'SELECT agent_chat_id, customer_phone, opened_at, last_activity_at, return_mode FROM bridge_sessions WHERE customer_phone = ? ORDER BY last_activity_at DESC LIMIT 1'
    ).get(customerPhone) as { agent_chat_id: string; customer_phone: string; opened_at: string; last_activity_at: string; return_mode: 'bot' | 'human_only' } | undefined;
    if (!row) return null;
    return { agentChatId: row.agent_chat_id, customerPhone: row.customer_phone, openedAt: row.opened_at, lastActivityAt: row.last_activity_at, returnMode: row.return_mode };
  }

  touch(agentChatId: string): void {
    this.db.prepare(
      'UPDATE bridge_sessions SET last_activity_at = ? WHERE agent_chat_id = ?'
    ).run(new Date().toISOString(), agentChatId);
  }
}

export class SqliteMessageRepo implements MessageRepository {
  constructor(private db: Database.Database) {}

  listUnansweredInbound(receivedBeforeIso: string, notBeforeIso: string, limit: number): UnansweredInbound[] {
    const rows = this.db.prepare(
      `SELECT m.id, m.customer_phone, m.created_at
       FROM messages m
       JOIN conversations c ON c.customer_phone = m.customer_phone
       WHERE m.direction = 'inbound'
         AND m.message_type = 'text'
         AND m.created_at >= ? AND m.created_at <= ?
         AND m.id = (SELECT MAX(id) FROM messages latest WHERE latest.customer_phone = m.customer_phone)
         AND COALESCE(c.conversation_mode, 'bot') = 'bot'
         AND c.opt_out_at IS NULL
         AND c.handed_off_at IS NULL
         AND c.converted_at IS NULL
       ORDER BY m.created_at ASC
       LIMIT ?`
    ).all(notBeforeIso, receivedBeforeIso, limit) as Array<{ id: number; customer_phone: string; created_at: string }>;
    return rows.map(row => ({ customerPhone: row.customer_phone, messageRowId: row.id, createdAt: row.created_at }));
  }

  isLastOutboundByOperator(phone: string): boolean {
    const row = this.db.prepare(
      "SELECT sender FROM messages WHERE customer_phone = ? AND direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { sender: string | null } | undefined;
    return row?.sender === 'operator';
  }

  hasOperatorMessageSince(phone: string, sinceIso: string): boolean {
    return this.db.prepare(
      "SELECT 1 FROM messages WHERE customer_phone = ? AND sender = 'operator' AND created_at >= ? LIMIT 1"
    ).get(phone, sinceIso) !== undefined;
  }

  latestMessageId(phone: string): number | null {
    const row = this.db.prepare('SELECT MAX(id) AS id FROM messages WHERE customer_phone = ?').get(phone) as { id: number | null };
    return row.id;
  }

  addMessage(msg: StoredMessage): void {
    // Repo reads env only to stamp the deployed app version onto bot-generated
    // (outbound) messages, so reports can trace which release produced a reply.
    // Centralized here to avoid threading env.APP_VERSION through every caller.
    const appVersion = msg.app_version ?? (msg.direction === 'outbound' ? env.APP_VERSION : null);
    this.db.prepare(
      `INSERT OR IGNORE INTO messages (whatsapp_message_id, customer_phone, direction, message_type, body, created_at, raw_json, app_version, media_id, sender, llm_usage_id, reply_source, quoted_plan_id, meta_sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(msg.whatsapp_message_id ?? null, msg.customer_phone, msg.direction, msg.message_type, msg.body ?? null, msg.created_at, msg.raw_json ?? null, appVersion, msg.media_id ?? null, msg.sender ?? null, msg.llm_usage_id ?? null, msg.reply_source ?? null, msg.quoted_plan_id ?? null, msg.meta_sent_at ?? null);
  }

  getLastOutboundBody(phone: string): string | null {
    const row = this.db.prepare(
      "SELECT body FROM messages WHERE customer_phone = ? AND direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { body: string | null } | undefined;
    return row?.body ?? null;
  }

  hasOutboundAfterMessage(phone: string, whatsappMessageId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM messages later
       JOIN messages anchor ON anchor.customer_phone = later.customer_phone
       WHERE anchor.customer_phone = ? AND anchor.whatsapp_message_id = ?
         AND later.direction = 'outbound' AND later.id > anchor.id
       LIMIT 1`
    ).get(phone, whatsappMessageId);
    return row !== undefined;
  }

  listMessagesAfterMessage(phone: string, whatsappMessageId: string, limit: number): MessageAfterRow[] {
    return this.db.prepare(
      `SELECT later.direction, later.body, later.whatsapp_message_id, later.created_at FROM messages later
       JOIN messages anchor ON anchor.customer_phone = later.customer_phone
       WHERE anchor.customer_phone = ? AND anchor.whatsapp_message_id = ? AND later.id > anchor.id
       ORDER BY later.id
       LIMIT ?`
    ).all(phone, whatsappMessageId, limit) as MessageAfterRow[];
  }

  getLastOutboundTextBody(phone: string): string | null {
    // message_type = 'text' so an image caption (e.g. owner intro photo) never
    // becomes "the last thing the bot asked" for qualification context — the
    // real question text before it wins.
    const row = this.db.prepare(
      "SELECT body FROM messages WHERE customer_phone = ? AND direction = 'outbound' AND message_type = 'text' ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { body: string | null } | undefined;
    return row?.body ?? null;
  }

  hasOutboundContaining(phone: string, needle: string): boolean {
    if (!needle) return false;
    // instr, not LIKE: `_` and `%` are wildcards there and appear in link ids.
    const row = this.db.prepare(
      "SELECT 1 FROM messages WHERE customer_phone = ? AND direction = 'outbound' AND instr(body, ?) > 0 LIMIT 1"
    ).get(phone, needle);
    return row !== undefined;
  }

  getRecentMessages(phone: string, limit: number = 12): RecentMessage[] {
    const rows = this.db.prepare(
      "SELECT direction, body, message_type, created_at, media_id FROM messages WHERE customer_phone = ? AND message_type != 'template' ORDER BY created_at DESC, id DESC LIMIT ?"
    ).all(phone, limit) as { direction: string; body: string | null; message_type: string | null; created_at: string; media_id: string | null }[];
    return rows.reverse().map(r => ({
      role: r.direction === 'inbound' ? 'user' as const : 'assistant' as const,
      content: r.body ?? '',
      messageType: r.message_type ?? undefined,
      createdAt: r.created_at,
      mediaId: r.media_id ?? undefined,
    }));
  }

  getLastInboundBodies(phone: string, limit: number = 20): { body: string | null }[] {
    return this.db.prepare(
      "SELECT body FROM messages WHERE customer_phone = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT ?"
    ).all(phone, limit) as { body: string | null }[];
  }

  getLastInboundBody(phone: string): string | null {
    const row = this.db.prepare(
      "SELECT body FROM messages WHERE customer_phone = ? AND direction = 'inbound' ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { body: string | null } | undefined;
    return row?.body ?? null;
  }

  hasMessageBefore(phone: string, iso: string): boolean {
    return this.db.prepare(
      "SELECT 1 FROM messages WHERE customer_phone = ? AND created_at < ? LIMIT 1"
    ).get(phone, iso) !== undefined;
  }

  getRecentInbound(phone: string, limit: number): { body: string | null; created_at: string }[] {
    return this.db.prepare(
      "SELECT body, created_at FROM messages WHERE customer_phone = ? AND direction = 'inbound' ORDER BY created_at DESC, id DESC LIMIT ?"
    ).all(phone, limit) as { body: string | null; created_at: string }[];
  }

  getServiceWindowAnchor(phone: string): string | null {
    const row = this.db.prepare(`
      SELECT MAX(COALESCE(meta_sent_at, created_at)) AS anchor FROM messages
      WHERE customer_phone = ? AND direction = 'inbound'
    `).get(phone) as { anchor: string | null };
    return row.anchor;
  }

  getLastInboundAt(phone: string): string | null {
    const row = this.db.prepare(
      "SELECT created_at FROM messages WHERE customer_phone = ? AND direction = 'inbound' ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }

  listInboundSince(phones: string[], sinceIso: string): { customer_phone: string; created_at: string }[] {
    if (phones.length === 0) return [];

    // Chunked because SQLite caps bound parameters (999 on older builds) and the
    // caller's phone set is not bounded by a LIMIT.
    const CHUNK = 400;
    const rows: { customer_phone: string; created_at: string }[] = [];
    for (let start = 0; start < phones.length; start += CHUNK) {
      const chunk = phones.slice(start, start + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      rows.push(...this.db.prepare(`
        SELECT customer_phone, created_at
        FROM messages
        WHERE direction = 'inbound'
          AND customer_phone IN (${placeholders})
          AND datetime(created_at) >= datetime(?)
        ORDER BY customer_phone ASC, datetime(created_at) ASC
      `).all(...chunk, sinceIso) as { customer_phone: string; created_at: string }[]);
    }
    return rows;
  }

  getPreviousInboundAt(phone: string, currentStored: boolean): string | null {
    const row = this.db.prepare(
      "SELECT created_at FROM messages WHERE customer_phone = ? AND direction = 'inbound' ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?"
    ).get(phone, currentStored ? 1 : 0) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }

  getReplayMessages(phone: string, limit: number = 12): RecentMessage[] {
    const rows = this.db.prepare(
      'SELECT direction, body, message_type, created_at, media_id FROM messages WHERE customer_phone = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(phone, limit) as { direction: string; body: string | null; message_type: string | null; created_at: string; media_id: string | null }[];
    return rows.reverse().map(r => ({
      role: r.direction === 'inbound' ? 'user' as const : 'assistant' as const,
      content: r.body ?? '',
      messageType: r.message_type ?? undefined,
      createdAt: r.created_at,
      mediaId: r.media_id ?? undefined,
    }));
  }

  getPreviousMessageDirection(phone: string): 'inbound' | 'outbound' | null {
    const row = this.db.prepare(
      "SELECT direction FROM messages WHERE customer_phone = ? ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET 1"
    ).get(phone) as { direction: 'inbound' | 'outbound' } | undefined;
    return row?.direction ?? null;
  }

  getLastMessageDirection(phone: string): 'inbound' | 'outbound' | null {
    const row = this.db.prepare(
      "SELECT direction FROM messages WHERE customer_phone = ? ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(phone) as { direction: 'inbound' | 'outbound' } | undefined;
    return row?.direction ?? null;
  }

  countOutboundSince(phone: string, sinceIso: string, messageType?: 'text' | 'image'): number {
    const typeClause = messageType ? ' AND message_type = ?' : '';
    const params = messageType ? [phone, sinceIso, messageType] : [phone, sinceIso];
    const row = this.db.prepare(
      `SELECT COUNT(*) as cnt FROM messages WHERE customer_phone = ? AND direction = 'outbound' AND created_at >= ?${typeClause}`
    ).get(...params) as { cnt: number };
    return row.cnt;
  }
}

export class SqliteOutboundMediaRepo implements OutboundMediaRepository {
  constructor(private db: Database.Database) {}

  record(row: OutboundMediaRow): void {
    this.db.prepare(`
      INSERT INTO outbound_media (
        customer_phone, media_url, media_id, caption, carried_reply, flow,
        theme_site_id, theme_type, turn_inbound_message_id, sequence, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.customer_phone,
      row.media_url,
      row.media_id,
      row.caption ?? null,
      row.carried_reply,
      row.flow,
      row.theme_site_id ?? null,
      row.theme_type ?? null,
      row.turn_inbound_message_id ?? null,
      row.sequence ?? null,
      row.sent_at
    );
  }

  listByPhone(phone: string, limit: number = 50): OutboundMediaRow[] {
    return this.db.prepare(`
      SELECT id, customer_phone, media_url, media_id, caption, carried_reply, flow,
             theme_site_id, theme_type, turn_inbound_message_id, sequence, sent_at
      FROM outbound_media
      WHERE customer_phone = ?
      ORDER BY sent_at DESC
      LIMIT ?
    `).all(phone, limit) as OutboundMediaRow[];
  }

}

export class SqliteDedupeRepo implements DedupeRepository {
  constructor(private db: Database.Database) {}

  isProcessed(messageId: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM processed_webhook_messages WHERE whatsapp_message_id = ?'
    ).get(messageId);
    return !!row;
  }

  markProcessed(messageId: string): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO processed_webhook_messages (whatsapp_message_id, processed_at) VALUES (?, ?)'
    ).run(messageId, new Date().toISOString());
  }
}

export class SqliteOptOutRepo implements OptOutRepository {
  constructor(private db: Database.Database) {}

  isOptedOut(phone: string): boolean {
    const row = this.db.prepare(
      'SELECT opt_out_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { opt_out_at: string | null } | undefined;
    return row?.opt_out_at != null;
  }

  setOptOut(phone: string): void {
    const now = new Date().toISOString();
    this.db.prepare(
      'INSERT INTO conversations (customer_phone, opt_out_at, last_opt_out_at, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(customer_phone) DO UPDATE SET opt_out_at = ?, last_opt_out_at = ?'
    ).run(phone, now, now, now, now, now, now);
  }

  /**
   * Clears only the ACTIVE suppression flag (customer-initiated return).
   * `last_opt_out_at` is deliberately preserved: it is the compliance evidence
   * that the customer once asked us to stop, and nothing may erase it.
   */
  clearOptOut(phone: string): void {
    this.db.prepare('UPDATE conversations SET opt_out_at = NULL WHERE customer_phone = ?').run(phone);
  }

  getLastOptOutAt(phone: string): string | null {
    const row = this.db.prepare(
      'SELECT last_opt_out_at FROM conversations WHERE customer_phone = ?'
    ).get(phone) as { last_opt_out_at: string | null } | undefined;
    return row?.last_opt_out_at ?? null;
  }
}

export class SqliteAiCacheRepo implements AiCacheRepository {
  constructor(private db: Database.Database) {}

  get(key: string): unknown | null {
    const row = this.db.prepare(
      'SELECT response_json FROM ai_cache WHERE cache_key = ? AND expires_at > ?'
    ).get(key, new Date().toISOString()) as { response_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.response_json) as unknown;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown, ttlSeconds: number): void {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (ttlSeconds * 1000)).toISOString();
    this.db.prepare(
      'INSERT OR REPLACE INTO ai_cache (cache_key, response_json, created_at, expires_at) VALUES (?, ?, ?, ?)'
    ).run(key, JSON.stringify(value), now.toISOString(), expiresAt);
  }
}

export class SqliteAiUsageRepo implements AiUsageRepository {
  constructor(private db: Database.Database) {}

  getDailyCost(todayStart: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(estimated_cost_usd), 0) as cost FROM ai_usage WHERE created_at >= ?"
    ).get(todayStart) as { cost: number };
    return row.cost;
  }

  getMonthlyCost(monthStart: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(estimated_cost_usd), 0) as cost FROM ai_usage WHERE created_at >= ?"
    ).get(monthStart) as { cost: number };
    return row.cost;
  }

  countCustomerDaily(phone: string, todayStart: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM ai_usage WHERE customer_phone = ? AND created_at >= ?"
    ).get(phone, todayStart) as { cnt: number };
    return row.cnt;
  }

  countCustomerDailyReplies(phone: string, todayStart: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM ai_usage WHERE customer_phone = ? AND created_at >= ? AND COALESCE(purpose, 'reply') = 'reply'"
    ).get(phone, todayStart) as { cnt: number };
    return row.cnt;
  }

  countGlobalDaily(todayStart: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM ai_usage WHERE created_at >= ?"
    ).get(todayStart) as { cnt: number };
    return row.cnt;
  }

  recordUsage(input: AiUsageRecordInput): number {
    const info = this.db.prepare(
      `INSERT INTO ai_usage (
        customer_phone, model, prompt_tokens, completion_tokens, cached_tokens, estimated_cost_usd, created_at, purpose, success, error_type,
        provider, model_alias, served_model, turn_id, experiment_id, assigned_model, route_source, attempt_number, attempt_kind,
        fallback_reason, latency_ms, http_status, reasoning_tokens, provider_request_id, pricing_version, prompt_fingerprint, app_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.phone, input.model, input.promptTokens, input.completionTokens, input.cachedTokens, input.estimatedCost,
      new Date().toISOString(), input.purpose, input.success ? 1 : 0, input.errorType ?? null,
      input.provider ?? null, input.modelAlias ?? null, input.servedModel ?? null, input.turnId ?? null,
      input.experimentId ?? null, input.assignedModel ?? null, input.routeSource ?? null, input.attemptNumber ?? null,
      input.attemptKind ?? null, input.fallbackReason ?? null, input.latencyMs ?? null, input.httpStatus ?? null,
      input.reasoningTokens ?? null, input.providerRequestId ?? null, input.pricingVersion ?? null,
      input.promptFingerprint ?? null, env.APP_VERSION,
    );
    return Number(info.lastInsertRowid);
  }

  getUsageByPurpose(phone: string, sinceIso: string, untilIso: string | null): AiUsageBreakdown {
    return this.queryUsageByPurpose('WHERE customer_phone = ? AND created_at >= ? AND (? IS NULL OR created_at < ?)', [phone, sinceIso, untilIso, untilIso]);
  }

  getGlobalUsageByPurpose(sinceIso: string, untilIso: string | null): AiUsageBreakdown {
    return this.queryUsageByPurpose('WHERE created_at >= ? AND (? IS NULL OR created_at < ?)', [sinceIso, untilIso, untilIso]);
  }

  private queryUsageByPurpose(whereClause: string, params: unknown[]): AiUsageBreakdown {
    const safeWhere = `COALESCE(purpose, 'reply')`;
    const base = `SELECT ${safeWhere} as purpose, COUNT(*) as calls, COALESCE(SUM(prompt_tokens), 0) as prompt_tokens, COALESCE(SUM(completion_tokens), 0) as completion_tokens, COALESCE(SUM(estimated_cost_usd), 0) as cost_usd FROM ai_usage ${whereClause} GROUP BY ${safeWhere}`;
    const rows = this.db.prepare(base).all(...params) as Array<{ purpose: string; calls: number; prompt_tokens: number; completion_tokens: number; cost_usd: number }>;

    const zero = (): TokenBreakdown => ({ calls: 0, promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0 });
    const breakdown: AiUsageBreakdown = { reply: zero(), lead_analysis: zero(), follow_up: zero(), totalCalls: 0, totalPromptTokens: 0, totalCompletionTokens: 0, totalCostUsd: 0 };

    for (const r of rows) {
      const tb: TokenBreakdown = { calls: r.calls, promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens, estimatedCostUsd: r.cost_usd };
      if (r.purpose === 'reply') breakdown.reply = tb;
      else if (r.purpose === 'lead_analysis') breakdown.lead_analysis = tb;
      else if (r.purpose === 'follow_up') breakdown.follow_up = tb;
      breakdown.totalCalls += r.calls;
      breakdown.totalPromptTokens += r.prompt_tokens;
      breakdown.totalCompletionTokens += r.completion_tokens;
      breakdown.totalCostUsd += r.cost_usd;
    }

    return breakdown;
  }
}

const LLM_OVERRIDE_KEY = 'llm_override';
const LLM_OVERRIDE_HISTORY_KEY = 'llm_override_history';
const LLM_OVERRIDE_HISTORY_KEEP = 20;
const SQLITE_IN_CHUNK = 500;

interface LlmAssignmentDbRow {
  experiment_id: string;
  customer_phone: string;
  assigned_model: string;
  assigned_provider: string;
  assignment_bucket: number;
  assignment_source: string;
  assigned_at: string;
  app_version: string | null;
}

function toLlmAssignment(row: LlmAssignmentDbRow): LlmExperimentAssignment {
  return {
    experimentId: row.experiment_id,
    customerPhone: row.customer_phone,
    assignedModel: row.assigned_model,
    assignedProvider: row.assigned_provider,
    bucket: row.assignment_bucket,
    source: row.assignment_source,
    assignedAt: row.assigned_at,
    appVersion: row.app_version,
  };
}

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
}

export class SqliteLlmRoutingRepo implements LlmRoutingRepository {
  constructor(private db: Database.Database) {}

  private readConfig(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM bot_config WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private writeConfig(key: string, value: string): void {
    this.db.prepare(
      "INSERT INTO bot_config (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).run(key, value);
  }

  getOverride(): LlmOverride | null {
    const raw = this.readConfig(LLM_OVERRIDE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.alias !== 'string' || typeof record.actor !== 'string' || typeof record.setAt !== 'string') return null;
      return { alias: record.alias, actor: record.actor, setAt: record.setAt };
    } catch {
      return null;
    }
  }

  setOverride(alias: string | null, actor: string): void {
    const at = new Date().toISOString();
    const history = [...this.getOverrideHistory(LLM_OVERRIDE_HISTORY_KEEP), { alias, actor, at }].slice(-LLM_OVERRIDE_HISTORY_KEEP);
    this.db.transaction(() => {
      if (alias === null) this.db.prepare('DELETE FROM bot_config WHERE key = ?').run(LLM_OVERRIDE_KEY);
      else this.writeConfig(LLM_OVERRIDE_KEY, JSON.stringify({ alias, actor, setAt: at }));
      this.writeConfig(LLM_OVERRIDE_HISTORY_KEY, JSON.stringify(history));
    })();
  }

  getOverrideHistory(limit: number): LlmOverrideHistoryEntry[] {
    const raw = this.readConfig(LLM_OVERRIDE_HISTORY_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.flatMap((entry: unknown): LlmOverrideHistoryEntry[] => {
        if (typeof entry !== 'object' || entry === null) return [];
        const record = entry as Record<string, unknown>;
        if (typeof record.actor !== 'string' || typeof record.at !== 'string') return [];
        const alias = typeof record.alias === 'string' ? record.alias : null;
        return [{ alias, actor: record.actor, at: record.at }];
      }).slice(-limit);
    } catch {
      return [];
    }
  }

  getAssignment(experimentId: string, phone: string): LlmExperimentAssignment | null {
    const row = this.db.prepare(
      'SELECT * FROM llm_experiment_assignments WHERE experiment_id = ? AND customer_phone = ?'
    ).get(experimentId, phone) as LlmAssignmentDbRow | undefined;
    return row ? toLlmAssignment(row) : null;
  }

  createAssignment(row: Omit<LlmExperimentAssignment, 'assignedAt' | 'appVersion'> & { configFingerprint: string }): LlmExperimentAssignment {
    this.db.prepare(
      `INSERT OR IGNORE INTO llm_experiment_assignments
        (experiment_id, customer_phone, assigned_model, assigned_provider, assignment_bucket, assignment_source, assigned_at, app_version, config_fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(row.experimentId, row.customerPhone, row.assignedModel, row.assignedProvider, row.bucket, row.source, new Date().toISOString(), env.APP_VERSION, row.configFingerprint);
    const stored = this.getAssignment(row.experimentId, row.customerPhone);
    if (!stored) throw new Error('llm_experiment_assignments insert lost');
    return stored;
  }

  getLatestAssignment(phone: string): LlmExperimentAssignment | null {
    const row = this.db.prepare(
      'SELECT * FROM llm_experiment_assignments WHERE customer_phone = ? ORDER BY assigned_at DESC, id DESC LIMIT 1'
    ).get(phone) as LlmAssignmentDbRow | undefined;
    return row ? toLlmAssignment(row) : null;
  }

  recordExperimentSnapshot(experimentId: string, configurationJson: string, configFingerprint: string): string {
    this.db.prepare(
      'INSERT OR IGNORE INTO llm_experiments (experiment_id, started_at, configuration_json, config_fingerprint, app_version) VALUES (?, ?, ?, ?, ?)'
    ).run(experimentId, new Date().toISOString(), configurationJson, configFingerprint, env.APP_VERSION);
    const row = this.db.prepare('SELECT config_fingerprint FROM llm_experiments WHERE experiment_id = ?').get(experimentId) as { config_fingerprint: string } | undefined;
    return row?.config_fingerprint ?? configFingerprint;
  }

  getProviderCost(provider: string, sinceIso: string): number {
    const row = this.db.prepare(
      'SELECT COALESCE(SUM(estimated_cost_usd), 0) as cost FROM ai_usage WHERE provider = ? AND created_at >= ?'
    ).get(provider, sinceIso) as { cost: number };
    return row.cost;
  }

  hasPriorReplyUsage(phone: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM ai_usage WHERE customer_phone = ? AND COALESCE(purpose, 'reply') = 'reply' LIMIT 1"
    ).get(phone);
  }

  getServedModelStats(sinceIso: string, untilIso: string | null, excludedPhones: string[] = []): LlmServedModelStats[] {
    const window = 'created_at >= ? AND (? IS NULL OR created_at < ?) AND customer_phone NOT IN (SELECT value FROM json_each(?))';
    const params = [sinceIso, untilIso, untilIso, JSON.stringify(excludedPhones)];
    const rows = this.db.prepare(
      `SELECT COALESCE(provider, 'legacy') AS provider, model, COALESCE(purpose, 'reply') AS purpose,
              COUNT(*) AS calls,
              SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successes,
              SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failures,
              SUM(CASE WHEN attempt_kind = 'fallback' THEN 1 ELSE 0 END) AS fallback_attempts,
              COUNT(DISTINCT customer_phone) AS customers,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(estimated_cost_usd), 0) AS cost_usd
       FROM ai_usage WHERE ${window}
       GROUP BY 1, 2, 3 ORDER BY cost_usd DESC`
    ).all(...params) as Array<{
      provider: string; model: string; purpose: string; calls: number; successes: number; failures: number;
      fallback_attempts: number; customers: number; prompt_tokens: number; cached_tokens: number;
      completion_tokens: number; cost_usd: number;
    }>;
    const latencies = this.db.prepare(
      `SELECT COALESCE(provider, 'legacy') AS provider, model, COALESCE(purpose, 'reply') AS purpose, latency_ms
       FROM ai_usage WHERE ${window} AND latency_ms IS NOT NULL AND success = 1`
    ).all(...params) as Array<{ provider: string; model: string; purpose: string; latency_ms: number }>;
    const delivered = this.db.prepare(
      `SELECT COALESCE(u.provider, 'legacy') AS provider, u.model AS model, COALESCE(u.purpose, 'reply') AS purpose, COUNT(DISTINCT u.id) AS n
       FROM messages m JOIN ai_usage u ON u.id = m.llm_usage_id
       WHERE m.direction = 'outbound' AND m.created_at >= ? AND (? IS NULL OR m.created_at < ?)
         AND m.customer_phone NOT IN (SELECT value FROM json_each(?))
       GROUP BY 1, 2, 3`
    ).all(...params) as Array<{ provider: string; model: string; purpose: string; n: number }>;

    const key = (provider: string, model: string, purpose: string): string => `${provider}|${model}|${purpose}`;
    const latencyByKey = new Map<string, number[]>();
    for (const row of latencies) {
      const k = key(row.provider, row.model, row.purpose);
      const list = latencyByKey.get(k) ?? [];
      list.push(row.latency_ms);
      latencyByKey.set(k, list);
    }
    const deliveredByKey = new Map(delivered.map(row => [key(row.provider, row.model, row.purpose), row.n]));
    return rows.map(row => {
      const list = (latencyByKey.get(key(row.provider, row.model, row.purpose)) ?? []).sort((a, b) => a - b);
      const avg = list.length > 0 ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length) : null;
      return {
        provider: row.provider,
        model: row.model,
        purpose: row.purpose,
        calls: row.calls,
        successes: row.successes,
        failures: row.failures,
        fallbackAttempts: row.fallback_attempts,
        customers: row.customers,
        promptTokens: row.prompt_tokens,
        cachedTokens: row.cached_tokens,
        completionTokens: row.completion_tokens,
        costUsd: row.cost_usd,
        avgLatencyMs: avg,
        p95LatencyMs: percentile(list, 0.95),
        deliveredReplies: deliveredByKey.get(key(row.provider, row.model, row.purpose)) ?? 0,
      };
    });
  }

  getAssignedModelFunnel(experimentId: string, sinceIso = '', untilIso: string | null = null, excludedPhones: string[] = []): LlmAssignedModelFunnel[] {
    const milestone = (column: string): string =>
      `SUM(CASE WHEN julianday(a.${column}) >= julianday(a.assigned_at) AND julianday(a.${column}) < julianday(a.ends_at) THEN 1 ELSE 0 END)`;
    const rows = this.db.prepare(
      `WITH cohort AS MATERIALIZED (
         SELECT a.*, MIN(COALESCE(@until, '9999-12-31'),
           COALESCE((SELECT MIN(b.assigned_at) FROM llm_experiment_assignments b
             WHERE b.customer_phone = a.customer_phone AND b.id > a.id), '9999-12-31'),
           COALESCE((SELECT MIN(u.created_at) FROM ai_usage u WHERE u.customer_phone = a.customer_phone
             AND u.created_at > a.assigned_at AND u.purpose = 'reply' AND u.experiment_id IS NOT a.experiment_id), '9999-12-31')
         ) AS ends_at
         FROM llm_experiment_assignments a
         WHERE a.experiment_id = @experiment AND a.assigned_at >= @since AND (@until IS NULL OR a.assigned_at < @until)
           AND a.customer_phone NOT IN (SELECT value FROM json_each(@excluded))
       ), deliveries AS (
         SELECT a.id, MIN(m.id) AS first_reply, COUNT(DISTINCT CASE WHEN u.model_alias <> a.assigned_model THEN u.id END) AS other_turns
         FROM cohort a JOIN ai_usage u ON u.customer_phone = a.customer_phone AND u.experiment_id = a.experiment_id
         JOIN messages m ON m.llm_usage_id = u.id AND m.customer_phone = a.customer_phone
         WHERE u.purpose = 'reply' AND m.direction = 'outbound' AND m.created_at >= a.assigned_at AND m.created_at < a.ends_at
         GROUP BY a.id
       )
       SELECT a.assigned_model AS assigned_model,
              COUNT(*) AS customers,
              SUM(EXISTS(SELECT 1 FROM messages m WHERE m.customer_phone = a.customer_phone AND m.direction = 'inbound'
                AND m.id > d.first_reply AND m.created_at >= a.assigned_at AND m.created_at < a.ends_at)) AS continued,
              ${milestone('group_known_at')} AS group_known,
              ${milestone('plan_selected_at')} AS plan_selected,
              ${milestone('quoted_at')} AS price_given,
              ${milestone('handoff_at')} AS handed_off,
              ${milestone('booked_at')} AS booked,
              ${milestone('opted_out_at')} AS opted_out,
              COALESCE(SUM(d.other_turns), 0) AS other_model_turns,
              COALESCE(SUM((SELECT SUM(u.estimated_cost_usd) FROM ai_usage u WHERE u.customer_phone = a.customer_phone
                AND u.experiment_id = a.experiment_id AND u.purpose = 'reply'
                AND u.created_at >= a.assigned_at AND u.created_at < a.ends_at)), 0) AS cost_usd
       FROM cohort a LEFT JOIN deliveries d ON d.id = a.id
       GROUP BY a.assigned_model
       ORDER BY a.assigned_model`
    ).all({ experiment: experimentId, since: sinceIso, until: untilIso, excluded: JSON.stringify(excludedPhones) }) as Array<{
      assigned_model: string; customers: number; continued: number; group_known: number; plan_selected: number;
      price_given: number; handed_off: number; booked: number; opted_out: number; other_model_turns: number; cost_usd: number;
    }>;
    return rows.map(row => ({
      assignedModel: row.assigned_model,
      customers: row.customers,
      continued: row.continued,
      groupKnown: row.group_known,
      planSelected: row.plan_selected,
      priceGiven: row.price_given,
      handedOff: row.handed_off,
      booked: row.booked,
      optedOut: row.opted_out,
      servedByOtherModelTurns: row.other_model_turns,
      costUsd: row.cost_usd,
    }));
  }

  getCustomerModelUsage(phone: string): LlmCustomerModelUsage[] {
    const rows = this.db.prepare(
      `SELECT COALESCE(u.provider, 'legacy') AS provider, u.model AS model, COALESCE(u.purpose, 'reply') AS purpose,
              COUNT(*) AS calls,
              SUM(CASE WHEN u.success = 1 THEN 0 ELSE 1 END) AS failures,
              SUM(CASE WHEN u.attempt_kind = 'fallback' THEN 1 ELSE 0 END) AS fallback_attempts,
              COALESCE(SUM(u.estimated_cost_usd), 0) AS cost_usd,
              (SELECT COUNT(DISTINCT d.id) FROM messages m JOIN ai_usage d ON d.id = m.llm_usage_id
                 WHERE m.customer_phone = ? AND m.direction = 'outbound' AND COALESCE(d.provider, 'legacy') = COALESCE(u.provider, 'legacy')
                   AND d.model = u.model AND COALESCE(d.purpose, 'reply') = COALESCE(u.purpose, 'reply')) AS delivered,
              MIN(u.created_at) AS first_at, MAX(u.created_at) AS last_at
       FROM ai_usage u WHERE u.customer_phone = ?
       GROUP BY 1, 2, 3 ORDER BY first_at`
    ).all(phone, phone) as Array<{
      provider: string; model: string; purpose: string; calls: number; failures: number; fallback_attempts: number;
      cost_usd: number; delivered: number; first_at: string; last_at: string;
    }>;
    return rows.map(row => ({
      provider: row.provider,
      model: row.model,
      purpose: row.purpose,
      calls: row.calls,
      failures: row.failures,
      fallbackAttempts: row.fallback_attempts,
      costUsd: row.cost_usd,
      deliveredReplies: row.delivered,
      firstAt: row.first_at,
      lastAt: row.last_at,
    }));
  }

  getReplyModelsByMessageIds(messageIds: number[]): Map<number, { provider: string; model: string; alias: string | null }> {
    const result = new Map<number, { provider: string; model: string; alias: string | null }>();
    for (let start = 0; start < messageIds.length; start += SQLITE_IN_CHUNK) {
      const chunk = messageIds.slice(start, start + SQLITE_IN_CHUNK);
      if (chunk.length === 0) continue;
      const rows = this.db.prepare(
        `SELECT m.id AS id, COALESCE(u.provider, 'legacy') AS provider, u.model AS model, u.model_alias AS alias
         FROM messages m JOIN ai_usage u ON u.id = m.llm_usage_id
         WHERE m.id IN (${chunk.map(() => '?').join(',')})`
      ).all(...chunk) as Array<{ id: number; provider: string; model: string; alias: string | null }>;
      for (const row of rows) result.set(row.id, { provider: row.provider, model: row.model, alias: row.alias });
    }
    return result;
  }
}

export class SqliteOwnerAlertRepo implements OwnerAlertRepository {
  constructor(private db: Database.Database) {}

  wasAlertedToday(phone: string, alertType: string): boolean {
    const now = new Date();
    const todayUtcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    return this.wasAlertedSince(phone, alertType, todayUtcMidnight);
  }

  wasAlertedSince(phone: string, alertType: string, sinceIso: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM owner_alerts WHERE customer_phone = ? AND alert_type = ? AND sent_at >= ?'
    ).get(phone, alertType, sinceIso);
    return !!row;
  }

  insert(phone: string, channel: string, score: number, alertType: string, body: string): void {
    this.db.prepare(
      'INSERT INTO owner_alerts (customer_phone, channel, score, alert_type, sent_at, body) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(phone, channel, score, alertType, new Date().toISOString(), body);
  }
}

interface OwnerAlertOutboxDbRow {
  id: number;
  customer_phone: string;
  alert_type: string;
  score: number;
  body: string;
  status: OwnerAlertOutboxStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}

function toOutboxRow(row: OwnerAlertOutboxDbRow): OwnerAlertOutboxRow {
  return {
    id: row.id,
    customerPhone: row.customer_phone,
    alertType: row.alert_type,
    score: row.score,
    body: row.body,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export class SqliteOwnerAlertOutboxRepo implements OwnerAlertOutboxRepository {
  constructor(private db: Database.Database) {}

  enqueue(input: { phone: string; alertType: string; score: number; body: string; error: string | null; nextAttemptAt: string }): number {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const open = this.db.prepare(
        "SELECT id FROM owner_alert_outbox WHERE customer_phone = ? AND alert_type = ? AND status IN ('pending', 'sending') ORDER BY id DESC LIMIT 1"
      ).get(input.phone, input.alertType) as { id: number } | undefined;
      if (open) {
        this.db.prepare(
          'UPDATE owner_alert_outbox SET score = ?, body = ?, last_error = ?, updated_at = ? WHERE id = ?'
        ).run(input.score, input.body, input.error, now, open.id);
        return open.id;
      }
      return Number(this.db.prepare(
        `INSERT INTO owner_alert_outbox (customer_phone, alert_type, score, body, status, attempts, next_attempt_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`
      ).run(input.phone, input.alertType, input.score, input.body, input.nextAttemptAt, input.error, now, now).lastInsertRowid);
    })();
  }

  listDue(nowIso: string, staleSendingBeforeIso: string, limit: number): OwnerAlertOutboxRow[] {
    const rows = this.db.prepare(
      `SELECT * FROM owner_alert_outbox
       WHERE (status = 'pending' AND next_attempt_at <= ?) OR (status = 'sending' AND updated_at < ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`
    ).all(nowIso, staleSendingBeforeIso, limit) as OwnerAlertOutboxDbRow[];
    return rows.map(toOutboxRow);
  }

  claim(id: number, nowIso: string, staleSendingBeforeIso: string): boolean {
    return this.db.prepare(
      `UPDATE owner_alert_outbox SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'sending' AND updated_at < ?))`
    ).run(nowIso, id, nowIso, staleSendingBeforeIso).changes === 1;
  }

  markDelivered(id: number): void {
    this.setStatus(id, 'delivered', null);
  }

  markSuperseded(id: number, reason: string): void {
    this.setStatus(id, 'superseded', reason);
  }

  markAbandoned(id: number, error: string): void {
    this.setStatus(id, 'abandoned', error);
  }

  reschedule(id: number, nextAttemptAt: string, error: string): void {
    this.db.prepare(
      "UPDATE owner_alert_outbox SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?"
    ).run(nextAttemptAt, error.slice(0, 300), new Date().toISOString(), id);
  }

  private setStatus(id: number, status: OwnerAlertOutboxStatus, note: string | null): void {
    this.db.prepare(
      'UPDATE owner_alert_outbox SET status = ?, last_error = COALESCE(?, last_error), updated_at = ? WHERE id = ?'
    ).run(status, note?.slice(0, 300) ?? null, new Date().toISOString(), id);
  }

  listUnalertedHandoffs(sinceIso: string, enteredBeforeIso: string, alertLookbackMs: number, limit: number): UnalertedHandoff[] {
    // An alert sent shortly BEFORE the handoff (reservation cooldown) already told the team.
    const lookbackSeconds = Math.round(alertLookbackMs / 1000);
    const rows = this.db.prepare(
      `SELECT c.customer_phone, COALESCE(c.lead_score, 0) AS score, c.human_pending_at
       FROM conversations c
       WHERE c.conversation_mode = 'human_pending'
         AND c.human_pending_at >= ? AND c.human_pending_at < ?
         AND c.opt_out_at IS NULL AND c.converted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM bridge_sessions b WHERE b.customer_phone = c.customer_phone)
         AND NOT EXISTS (SELECT 1 FROM owner_alerts a WHERE a.customer_phone = c.customer_phone
           AND julianday(a.sent_at) >= julianday(c.human_pending_at) - (? / 86400.0))
         AND NOT EXISTS (SELECT 1 FROM owner_alert_outbox o WHERE o.customer_phone = c.customer_phone
           AND o.created_at >= c.human_pending_at)
       ORDER BY c.human_pending_at ASC LIMIT ?`
    ).all(sinceIso, enteredBeforeIso, lookbackSeconds, limit) as Array<{ customer_phone: string; score: number; human_pending_at: string }>;
    return rows.map(row => ({ customerPhone: row.customer_phone, score: row.score, humanPendingAt: row.human_pending_at }));
  }

  countOpen(): { pending: number; abandonedLast24h: number } {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const row = this.db.prepare(
      `SELECT SUM(CASE WHEN status IN ('pending', 'sending') THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'abandoned' AND updated_at >= ? THEN 1 ELSE 0 END) AS abandoned
       FROM owner_alert_outbox`
    ).get(since) as { pending: number | null; abandoned: number | null };
    return { pending: row.pending ?? 0, abandonedLast24h: row.abandoned ?? 0 };
  }
}

export class SqliteMediaSendRepo implements MediaSendRepository {
  constructor(private db: Database.Database) {}

  countRecentImages(phone: string, cutoffIso: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM media_sends WHERE customer_phone = ? AND sent_at >= ?'
    ).get(phone, cutoffIso) as { cnt: number };
    return row.cnt;
  }

  // substr() instead of LIKE: '_' is a single-char wildcard in LIKE and the
  // gallery prefix ends with one, so LIKE would also match 'galleryX...'.
  countRecentImagesWithPrefix(phone: string, cutoffIso: string, prefix: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM media_sends WHERE customer_phone = ? AND sent_at >= ? AND substr(media_id, 1, ?) = ?'
    ).get(phone, cutoffIso, prefix.length, prefix) as { cnt: number };
    return row.cnt;
  }

  hasRecentSameImage(phone: string, imageId: string, cutoffIso: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM media_sends WHERE customer_phone = ? AND media_id = ? AND sent_at >= ? LIMIT 1'
    ).get(phone, imageId, cutoffIso);
    return !!row;
  }

  // Same reason the prefix count avoids LIKE: '_' is a single-char wildcard, and
  // both the namespace prefix and the gallery id are full of them, so a LIKE
  // pattern also matches a DIFFERENT photo ('galleryX/a.jpg' for 'gallery_/a.jpg').
  // substr() on both ends keeps the comparison exact.
  getLastSentAtForImage(phone: string, imageId: string, scopedPrefix?: string): string | null {
    if (!scopedPrefix) {
      const exact = this.db.prepare(
        'SELECT sent_at FROM media_sends WHERE customer_phone = ? AND media_id = ? ORDER BY sent_at DESC LIMIT 1'
      ).get(phone, imageId) as { sent_at: string } | undefined;
      return exact?.sent_at ?? null;
    }
    const scopedSuffix = `_${imageId}`;
    const row = this.db.prepare(
      `SELECT sent_at FROM media_sends
       WHERE customer_phone = ?
         AND (media_id = ?
           OR (substr(media_id, 1, ?) = ? AND substr(media_id, -?) = ?))
       ORDER BY sent_at DESC LIMIT 1`
    ).get(
      phone,
      imageId,
      scopedPrefix.length,
      scopedPrefix,
      scopedSuffix.length,
      scopedSuffix,
    ) as { sent_at: string } | undefined;
    return row?.sent_at ?? null;
  }

  claimSend(phone: string, mediaId: string, cutoffIso: string): number | null {
    return this.db.transaction(() => {
      if (this.hasRecentSameImage(phone, mediaId, cutoffIso)) return null;
      const result = this.db.prepare(
        'INSERT INTO media_sends (customer_phone, media_id, sent_at) VALUES (?, ?, ?)'
      ).run(phone, mediaId, new Date().toISOString());
      return Number(result.lastInsertRowid);
    })();
  }

  releaseClaim(id: number): void {
    this.db.prepare('DELETE FROM media_sends WHERE id = ?').run(id);
  }

  recordSend(phone: string, mediaId: string): void {
    this.db.prepare(
      'INSERT INTO media_sends (customer_phone, media_id, sent_at) VALUES (?, ?, ?)'
    ).run(phone, mediaId, new Date().toISOString());
  }
}

interface PaymentReservationRow {
  id: number;
  external_reference: string;
  customer_phone: string;
  preference_id: string | null;
  payment_url: string | null;
  expected_amount_cop: number;
  plan_id: string | null;
  booking_date: string | null;
  people: number | null;
  transport_need: string | null;
  deposit_percent: number | null;
  availability_confirmed_at: string | null;
  status: PaymentReservation['status'];
  created_at: string;
  approved_at: string | null;
  mercado_pago_payment_id: string | null;
}

export class SqlitePaymentReservationRepo implements PaymentReservationRepository {
  constructor(private db: Database.Database) {}

  createPending(reservation: PaymentReservationCreate): boolean {
    const result = this.db.prepare(`
      INSERT INTO payment_reservations
        (external_reference, customer_phone, expected_amount_cop, plan_id, booking_date,
         people, transport_need, deposit_percent, availability_confirmed_at, status, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
      WHERE NOT EXISTS (
        SELECT 1 FROM payment_reservations WHERE customer_phone = ? AND status = 'pending'
      )
    `).run(
      reservation.externalReference,
      reservation.customerPhone,
      reservation.expectedAmountCop,
      reservation.planId,
      reservation.date,
      reservation.people,
      reservation.transportNeed,
      reservation.depositPercent,
      reservation.availabilityConfirmedAt,
      new Date().toISOString(),
      reservation.customerPhone,
    );
    return result.changes > 0;
  }

  attachPreference(externalReference: string, preferenceId: string, paymentUrl: string): void {
    this.db.prepare(
      'UPDATE payment_reservations SET preference_id = ?, payment_url = ? WHERE external_reference = ?'
    ).run(preferenceId, paymentUrl, externalReference);
  }

  getByExternalReference(externalReference: string): PaymentReservation | null {
    const row = this.db.prepare(
      'SELECT * FROM payment_reservations WHERE external_reference = ?'
    ).get(externalReference) as PaymentReservationRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      externalReference: row.external_reference,
      customerPhone: row.customer_phone,
      preferenceId: row.preference_id,
      paymentUrl: row.payment_url,
      expectedAmountCop: row.expected_amount_cop,
      planId: row.plan_id,
      date: row.booking_date,
      people: row.people,
      transportNeed: row.transport_need,
      depositPercent: row.deposit_percent,
      availabilityConfirmedAt: row.availability_confirmed_at,
      status: row.status,
      createdAt: row.created_at,
      approvedAt: row.approved_at,
      mercadoPagoPaymentId: row.mercado_pago_payment_id,
    };
  }

  getPendingByCustomerPhone(customerPhone: string): PaymentReservation | null {
    const row = this.db.prepare(`
      SELECT external_reference
      FROM payment_reservations
      WHERE customer_phone = ? AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 1
    `).get(customerPhone) as { external_reference: string } | undefined;
    return row ? this.getByExternalReference(row.external_reference) : null;
  }

  markApproved(externalReference: string, mercadoPagoPaymentId: string): boolean {
    const result = this.db.prepare(`
      UPDATE payment_reservations
      SET status = 'approved', approved_at = ?, mercado_pago_payment_id = ?
      WHERE external_reference = ? AND status = 'pending'
    `).run(new Date().toISOString(), mercadoPagoPaymentId, externalReference);
    return result.changes > 0;
  }

  markFailed(externalReference: string): void {
    this.db.prepare(`
      UPDATE payment_reservations
      SET status = 'failed'
      WHERE external_reference = ? AND status = 'pending'
    `).run(externalReference);
  }

  reopenFailed(externalReference: string): void {
    this.db.prepare(`
      UPDATE payment_reservations
      SET status = 'pending'
      WHERE external_reference = ? AND status = 'failed'
    `).run(externalReference);
  }
}

type SummaryDbRow = {
  customer_phone: string; collected_name: string | null; lead_score: number;
  sales_phase: string | null; collected_plan: string | null;
  collected_people: number | null; collected_date: string | null;
  collected_transport_need: string | null; collected_adults: number | null;
  collected_children: number | null; collected_child_ages_json: string | null;
  collected_travel_origin: string | null; entry_marker: string | null;
  entry_temperature: 'cold' | 'funnel' | 'retargeting' | null;
  last_seen_at: string;
};

export class SqliteStatsRepo implements StatsRepository {
  constructor(private db: Database.Database) {}

  private static mapRowToSummary(r: SummaryDbRow): ConversationSummary {
    return {
      customerPhone: r.customer_phone,
      name: r.collected_name,
      score: r.lead_score,
      phase: r.sales_phase,
      plan: r.collected_plan,
      people: r.collected_people,
      date: r.collected_date,
      transportNeed: r.collected_transport_need,
      adults: r.collected_adults,
      children: r.collected_children,
      childAges: parseChildAgesJson(r.collected_child_ages_json),
      travelOrigin: r.collected_travel_origin,
      entryMarker: r.entry_marker,
      entryTemperature: r.entry_temperature,
      lastSeenAt: r.last_seen_at,
    };
  }

  getDailyStats(todayStart: string, hotLeadThreshold: number, excludedPhones: string[] = []): DailyStats {
    const today = new Date().toISOString().slice(0, 10);
    return this.getPeriodStats(today, todayStart, null, hotLeadThreshold, excludedPhones);
  }

  getPeriodStats(label: string, sinceIso: string, untilIso: string | null, hotLeadThreshold: number, excludedPhones: string[] = []): DailyStats {
    const params = { threshold: hotLeadThreshold, since: sinceIso, until: untilIso, excludedJson: JSON.stringify(excludedPhones) };
    // Cumulative-state snapshot (all-time): represents where the funnel stands
    // now, not flow within the period. /report and /status rely on these totals.
    // The `period` ('hoy'|'todo'|...) does not bound these.
    const cumulative = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))) as total_conversations,
        (SELECT COUNT(*) FROM conversations WHERE opt_out_at IS NULL AND customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))) as active_conversations,
        (SELECT COUNT(*) FROM conversations WHERE lead_score >= @threshold AND opt_out_at IS NULL AND customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))) as hot_leads
    `).get(params) as {
      total_conversations: number;
      active_conversations: number;
      hot_leads: number;
    };

    // Flow metrics bounded to [since, until): what happened during the period.
    const flow = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND first_seen_at >= @since AND (@until IS NULL OR first_seen_at < @until)) as new_conversations,
        (SELECT COUNT(*) FROM messages WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND direction = 'inbound' AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as messages_inbound,
        (SELECT COUNT(*) FROM messages WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND direction = 'outbound' AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as messages_outbound,
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND opt_out_at >= @since AND (@until IS NULL OR opt_out_at < @until)) as opted_out,
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND handed_off_at >= @since AND (@until IS NULL OR handed_off_at < @until)) as handed_off,
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND soft_closed_at >= @since AND (@until IS NULL OR soft_closed_at < @until)) as soft_closed,
        (SELECT COUNT(*) FROM conversations WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND converted_at >= @since AND (@until IS NULL OR converted_at < @until)) as booked_today,
        (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as ai_spent_usd,
        (SELECT COUNT(*) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as ai_calls,
        (SELECT COALESCE(SUM(prompt_tokens), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as ai_prompt_tokens,
        (SELECT COALESCE(SUM(completion_tokens), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until)) as ai_completion_tokens,
        (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until) AND COALESCE(purpose, 'reply') = 'reply') as ai_reply_cost,
        (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until) AND COALESCE(purpose, 'reply') = 'lead_analysis') as ai_analysis_cost,
        (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM ai_usage WHERE customer_phone NOT IN (SELECT value FROM json_each(@excludedJson)) AND created_at >= @since AND (@until IS NULL OR created_at < @until) AND COALESCE(purpose, 'reply') = 'follow_up') as ai_follow_up_cost
    `).get(params) as {
      new_conversations: number;
      messages_inbound: number;
      messages_outbound: number;
      opted_out: number;
      handed_off: number;
      soft_closed: number;
      booked_today: number;
      ai_spent_usd: number;
      ai_calls: number;
      ai_prompt_tokens: number;
      ai_completion_tokens: number;
      ai_reply_cost: number;
      ai_analysis_cost: number;
      ai_follow_up_cost: number;
    };

    return {
      label,
      totalConversations: cumulative.total_conversations,
      newConversations: flow.new_conversations,
      activeConversations: cumulative.active_conversations,
      messagesInbound: flow.messages_inbound,
      messagesOutbound: flow.messages_outbound,
      hotLeads: cumulative.hot_leads,
      hotLeadPercentage: cumulative.active_conversations > 0
        ? Math.round((cumulative.hot_leads / cumulative.active_conversations) * 1000) / 10
        : 0,
      optedOut: flow.opted_out,
      handedOff: flow.handed_off,
      softClosed: flow.soft_closed,
      bookedToday: flow.booked_today,
      aiSpentUsd: Math.round(flow.ai_spent_usd * 10000) / 10000,
      aiCalls: flow.ai_calls,
      aiPromptTokens: flow.ai_prompt_tokens,
      aiCompletionTokens: flow.ai_completion_tokens,
      aiReplyCost: Math.round(flow.ai_reply_cost * 10000) / 10000,
      aiAnalysisCost: Math.round(flow.ai_analysis_cost * 10000) / 10000,
      aiFollowUpCost: Math.round(flow.ai_follow_up_cost * 10000) / 10000,
    };
  }

  getRecentConversations(limit: number, lineId?: string | null): ConversationSummary[] {
    // When a lineId is given, restrict to that line's leads PLUS not-yet-assigned
    // (pre-handoff) leads, which have no owner yet.
    const lineFilter = lineId ? 'AND (assigned_line_id = ? OR assigned_line_id IS NULL)' : '';
    const stmt = this.db.prepare(`
      SELECT customer_phone, collected_name, lead_score, sales_phase,
             collected_plan, collected_people, collected_date, collected_transport_need,
             collected_adults, collected_children, collected_child_ages_json,
             collected_travel_origin, entry_marker, entry_temperature, last_seen_at
      FROM conversations
      WHERE opt_out_at IS NULL ${lineFilter}
      ORDER BY last_seen_at DESC
      LIMIT ?
    `);
    const rows = (lineId ? stmt.all(lineId, limit) : stmt.all(limit)) as SummaryDbRow[];
    return rows.map(SqliteStatsRepo.mapRowToSummary);
  }

  getRecentInboundAfterFirstReply(limit: number, lineId?: string | null, excludedPhones: string[] = []): ConversationSummary[] {
    const lineFilter = lineId ? 'AND (c.assigned_line_id = @lineId OR c.assigned_line_id IS NULL)' : '';
    const rows = this.db.prepare(`
      SELECT c.customer_phone, c.collected_name, c.lead_score, c.sales_phase,
             c.collected_plan, c.collected_people, c.collected_date, c.collected_transport_need,
             c.collected_adults, c.collected_children, c.collected_child_ages_json,
             c.collected_travel_origin, c.entry_marker, c.entry_temperature,
             MAX(m.created_at) AS last_seen_at
      FROM conversations c
      JOIN messages m ON m.customer_phone = c.customer_phone
      WHERE c.opt_out_at IS NULL
        ${lineFilter}
        AND c.customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))
        AND m.direction = 'inbound'
        AND m.created_at > COALESCE((
          SELECT MIN(created_at) FROM messages
          WHERE customer_phone = c.customer_phone AND direction = 'outbound'
        ), '9999-12-31T00:00:00.000Z')
      GROUP BY c.customer_phone
      ORDER BY last_seen_at DESC
      LIMIT @limit
    `).all({ lineId: lineId ?? null, excludedJson: JSON.stringify(excludedPhones), limit }) as SummaryDbRow[];
    return rows.map(SqliteStatsRepo.mapRowToSummary);
  }

  getTopLeads(limit: number, threshold: number, lineId?: string | null, excludedPhones: string[] = []): ConversationSummary[] {
    const lineFilter = lineId ? 'AND (assigned_line_id = @lineId OR assigned_line_id IS NULL)' : '';
    const rows = this.db.prepare(`
      SELECT customer_phone, collected_name, lead_score, sales_phase,
             collected_plan, collected_people, collected_date, collected_transport_need,
             collected_adults, collected_children, collected_child_ages_json,
             collected_travel_origin, entry_marker, entry_temperature, last_seen_at
      FROM conversations
      WHERE opt_out_at IS NULL
        AND lead_score >= @threshold
        AND customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))
        ${lineFilter}
      ORDER BY lead_score DESC
      LIMIT @limit
    `).all({
      threshold,
      lineId: lineId ?? null,
      excludedJson: JSON.stringify(excludedPhones),
      limit,
    }) as SummaryDbRow[];
    return rows.map(SqliteStatsRepo.mapRowToSummary);
  }

  getLeadCountsByLine(hotLeadThreshold: number, excludedPhones: string[] = []): LineLeadCount[] {
    const rows = this.db.prepare(`
      SELECT COALESCE(assigned_line_id, 'unassigned') as line_id,
             COUNT(*) as total,
             SUM(CASE WHEN lead_score >= @threshold THEN 1 ELSE 0 END) as hot,
             SUM(CASE WHEN converted_at IS NOT NULL THEN 1 ELSE 0 END) as booked
      FROM conversations
      WHERE opt_out_at IS NULL
        AND customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))
      GROUP BY line_id
      ORDER BY total DESC
    `).all({ threshold: hotLeadThreshold, excludedJson: JSON.stringify(excludedPhones) }) as { line_id: string; total: number; hot: number; booked: number }[];
    return rows.map(r => ({ lineId: r.line_id, total: r.total, hot: r.hot, booked: r.booked }));
  }

  getLeadCountsByLineForPeriod(sinceIso: string, untilIso: string | null, hotLeadThreshold: number, excludedPhones: string[] = []): LineLeadCount[] {
    const rows = this.db.prepare(`
      SELECT COALESCE(assigned_line_id, 'unassigned') as line_id,
             SUM(CASE WHEN first_seen_at >= ? AND (? IS NULL OR first_seen_at < ?) THEN 1 ELSE 0 END) as total,
             SUM(CASE WHEN lead_score >= ? AND first_seen_at >= ? AND (? IS NULL OR first_seen_at < ?) THEN 1 ELSE 0 END) as hot,
             SUM(CASE WHEN converted_at >= ? AND (? IS NULL OR converted_at < ?) THEN 1 ELSE 0 END) as booked
      FROM conversations
      WHERE opt_out_at IS NULL
        AND customer_phone NOT IN (SELECT value FROM json_each(?))
        AND (
          (first_seen_at >= ? AND (? IS NULL OR first_seen_at < ?))
          OR (converted_at >= ? AND (? IS NULL OR converted_at < ?))
        )
      GROUP BY line_id
      ORDER BY total DESC, booked DESC
    `).all(
      sinceIso, untilIso, untilIso,
      hotLeadThreshold, sinceIso, untilIso, untilIso,
      sinceIso, untilIso, untilIso,
      JSON.stringify(excludedPhones),
      sinceIso, untilIso, untilIso,
      sinceIso, untilIso, untilIso,
    ) as { line_id: string; total: number; hot: number; booked: number }[];
    return rows.map(r => ({ lineId: r.line_id, total: r.total, hot: r.hot, booked: r.booked }));
  }

  getPhaseBreakdown(): PhaseBreakdown[] {
    const rows = this.db.prepare(`
      SELECT COALESCE(sales_phase, 'unknown') as phase, COUNT(*) as count
      FROM conversations
      WHERE opt_out_at IS NULL
      GROUP BY phase
      ORDER BY count DESC
    `).all() as { phase: string; count: number }[];

    return rows.map(r => ({ phase: r.phase, count: r.count }));
  }
}

export class SqliteSystemErrorRepo implements SystemErrorRepository {
  private insertStmt: Database.Statement;
  private pruneStmt: Database.Statement;

  constructor(private db: Database.Database) {
    this.insertStmt = db.prepare(
      'INSERT INTO system_errors (error_type, severity, message, stack, context_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    this.pruneStmt = db.prepare(
      'DELETE FROM system_errors WHERE created_at < ?'
    );
  }

  insert(type: string, severity: string, message: string, stack?: string, context?: Record<string, unknown>): void {
    const contextJson = context ? JSON.stringify(context) : null;
    this.insertStmt.run(type, severity, message, stack ?? null, contextJson, new Date().toISOString());
  }

  pruneOlderThan(days: number): number {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const result = this.pruneStmt.run(cutoff);
    return result.changes;
  }

  listSince(sinceIso: string, limit: number, errorType?: string): SystemErrorRow[] {
    if (errorType) {
      return this.db.prepare(
        'SELECT * FROM system_errors WHERE created_at >= ? AND error_type = ? ORDER BY id DESC LIMIT ?'
      ).all(sinceIso, errorType, limit) as SystemErrorRow[];
    }
    return this.db.prepare(
      'SELECT * FROM system_errors WHERE created_at >= ? ORDER BY id DESC LIMIT ?'
    ).all(sinceIso, limit) as SystemErrorRow[];
  }

  getLastCriticalBefore(beforeIso: string): SystemErrorRow | null {
    const row = this.db.prepare(
      "SELECT * FROM system_errors WHERE severity = 'critical' AND created_at < ? ORDER BY id DESC LIMIT 1"
    ).get(beforeIso) as SystemErrorRow | undefined;
    return row ?? null;
  }
}

export class SqliteIdentityAliasRepo implements IdentityAliasRepository {
  constructor(private db: Database.Database) {}

  record(bsuid: string, phone: string): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO customer_identity_aliases (bsuid, phone, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(bsuid) DO UPDATE SET phone = excluded.phone, last_seen_at = excluded.last_seen_at`
    ).run(bsuid, phone, now, now);
  }

  getPhone(bsuid: string): string | null {
    const row = this.db.prepare('SELECT phone FROM customer_identity_aliases WHERE bsuid = ?').get(bsuid) as { phone: string } | undefined;
    return row?.phone ?? null;
  }
}

export class SqliteWebhookQuarantineRepo implements WebhookQuarantineRepository {
  constructor(private db: Database.Database) {}

  insert(item: { sender: string | null; reason: string; fields: string | null; rawJson: string }): void {
    this.db.prepare(
      'INSERT INTO webhook_quarantine (sender, reason, fields, raw_json, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(item.sender, item.reason, item.fields, item.rawJson, new Date().toISOString());
  }

  listPending(limit: number): WebhookQuarantineRow[] {
    return this.db.prepare(
      'SELECT * FROM webhook_quarantine WHERE replayed_at IS NULL ORDER BY id ASC LIMIT ?'
    ).all(limit) as WebhookQuarantineRow[];
  }

  countPending(): number {
    const row = this.db.prepare('SELECT count(*) AS n FROM webhook_quarantine WHERE replayed_at IS NULL').get() as { n: number };
    return row.n;
  }

  markReplayed(id: number): void {
    this.db.prepare('UPDATE webhook_quarantine SET replayed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  pruneOlderThan(days: number): number {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    return this.db.prepare('DELETE FROM webhook_quarantine WHERE created_at < ?').run(cutoff).changes;
  }
}

export class SqliteMetaConversionEventRepo implements MetaConversionEventRepository {
  constructor(private db: Database.Database) {}

  claim(phone: string, eventName: MetaConversionEventName, valueCop: number | null): string | null {
    return this.db.transaction((): string | null => {
      const now = new Date().toISOString();
      const inserted = this.db.prepare(
        `INSERT OR IGNORE INTO meta_conversion_events (customer_phone, event_name, event_id, status, value_cop, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`
      ).run(phone, eventName, randomUUID(), valueCop, now);
      if (inserted.changes === 0) {
        const retried = this.db.prepare(
          `UPDATE meta_conversion_events SET status = 'pending', error = NULL, value_cop = ?
           WHERE customer_phone = ? AND event_name = ? AND status = 'failed'`
        ).run(valueCop, phone, eventName);
        if (retried.changes === 0) return null;
      }
      const row = this.db.prepare(
        'SELECT event_id FROM meta_conversion_events WHERE customer_phone = ? AND event_name = ?'
      ).get(phone, eventName) as { event_id: string } | undefined;
      return row?.event_id ?? null;
    })();
  }

  markSent(eventId: string): void {
    this.db.prepare("UPDATE meta_conversion_events SET status = 'sent', error = NULL, sent_at = ? WHERE event_id = ?")
      .run(new Date().toISOString(), eventId);
  }

  markFailed(eventId: string, error: string): void {
    this.db.prepare("UPDATE meta_conversion_events SET status = 'failed', error = ? WHERE event_id = ?")
      .run(error.slice(0, 300), eventId);
  }

  recordSkipped(phone: string, eventName: MetaConversionEventName, reason: string): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO meta_conversion_events (customer_phone, event_name, event_id, status, skip_reason, created_at)
       VALUES (?, ?, ?, 'skipped', ?, ?)`
    ).run(phone, eventName, randomUUID(), reason, new Date().toISOString());
  }
}

export class SqliteCustomerDataRepo implements CustomerDataRepository {
  constructor(private db: Database.Database) {}

  deleteCustomer(phone: string): ReturnType<CustomerDataRepository['deleteCustomer']> {
    return this.db.transaction((customerPhone: string) => {
      const messageIds = this.db.prepare(
        'SELECT whatsapp_message_id FROM messages WHERE customer_phone = ? AND whatsapp_message_id IS NOT NULL'
      ).all(customerPhone) as Array<{ whatsapp_message_id: string }>;

      let processedMessages = 0;
      for (const row of messageIds) {
        processedMessages += this.db.prepare('DELETE FROM processed_webhook_messages WHERE whatsapp_message_id = ?').run(row.whatsapp_message_id).changes;
      }

      const bridgeSessions = this.db.prepare('DELETE FROM bridge_sessions WHERE customer_phone = ?').run(customerPhone).changes;
      const followupSubscriptionEvents = this.db.prepare('DELETE FROM followup_subscription_events WHERE customer_phone = ?').run(customerPhone).changes;
      const followupEvents = this.db.prepare('DELETE FROM followup_events WHERE customer_phone = ?').run(customerPhone).changes;
      const followupSubscriptions = this.db.prepare('DELETE FROM followup_subscriptions WHERE customer_phone = ?').run(customerPhone).changes;
      const followupConsent = this.db.prepare('DELETE FROM followup_consent WHERE customer_phone = ?').run(customerPhone).changes;
      const followupConsentGrants = this.db.prepare('DELETE FROM followup_consent_grants WHERE customer_phone = ?').run(customerPhone).changes;
      const mediaSends = this.db.prepare('DELETE FROM media_sends WHERE customer_phone = ?').run(customerPhone).changes;
      const outboundMedia = this.db.prepare('DELETE FROM outbound_media WHERE customer_phone = ?').run(customerPhone).changes;
      const paymentReservations = this.db.prepare('DELETE FROM payment_reservations WHERE customer_phone = ?').run(customerPhone).changes;
      const ownerAlerts = this.db.prepare('DELETE FROM owner_alerts WHERE customer_phone = ?').run(customerPhone).changes;
      const aiUsage = this.db.prepare('DELETE FROM ai_usage WHERE customer_phone = ?').run(customerPhone).changes;
      const messages = this.db.prepare('DELETE FROM messages WHERE customer_phone = ?').run(customerPhone).changes;
      const conversations = this.db.prepare('DELETE FROM conversations WHERE customer_phone = ?').run(customerPhone).changes;
      // The key may be a phone or a BSUID; an alias row is PII under either side.
      const identityAliases = this.db.prepare('DELETE FROM customer_identity_aliases WHERE bsuid = ? OR phone = ?').run(customerPhone, customerPhone).changes;
      const quarantinedItems = this.db.prepare('DELETE FROM webhook_quarantine WHERE sender = ?').run(customerPhone).changes;
      const metaConversionEvents = this.db.prepare('DELETE FROM meta_conversion_events WHERE customer_phone = ?').run(customerPhone).changes;
      const llmExperimentAssignments = this.db.prepare('DELETE FROM llm_experiment_assignments WHERE customer_phone = ?').run(customerPhone).changes;
      const ownerAlertOutbox = this.db.prepare('DELETE FROM owner_alert_outbox WHERE customer_phone = ?').run(customerPhone).changes;

      return {
        conversations,
        messages,
        processedMessages,
        aiUsage,
        ownerAlerts,
        mediaSends,
        outboundMedia,
        paymentReservations,
        bridgeSessions,
        followupConsent,
        followupConsentGrants,
        followupEvents,
        followupSubscriptions,
        followupSubscriptionEvents,
        identityAliases,
        quarantinedItems,
        metaConversionEvents,
        llmExperimentAssignments,
        ownerAlertOutbox,
      };
    })(phone);
  }
}

interface TranscriptConversationRow {
  customer_phone: string;
  language: 'es' | 'en' | null;
  first_seen_at: string;
  last_seen_at: string;
  lead_score: number | null;
  collected_name: string | null;
  collected_date: string | null;
  collected_people: number | null;
  collected_transport_need: string | null;
  collected_lodging_need: string | null;
  collected_pet: string | null;
  collected_plan: string | null;
  collected_adults: number | null;
  collected_children: number | null;
  collected_child_ages_json: string | null;
  collected_travel_origin: string | null;
  handed_off_at: string | null;
  converted_at: string | null;
  conversation_mode: ConversationMode | null;
  entry_marker: string | null;
  entry_temperature: 'cold' | 'funnel' | 'retargeting' | null;
  entry_marker_at: string | null;
  ad_referral_json: string | null;
}

function parseChildAgesJson(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      && parsed.every((age): age is number => Number.isInteger(age) && age >= 0 && age <= 17)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

interface TranscriptMessageRow {
  direction: string;
  message_type: string;
  body: string | null;
  created_at: string;
  app_version: string | null;
  sender: string | null;
}

interface DayMessageLlmColumns {
  reply_source: 'llm' | 'fixed' | null;
  llm_provider: string | null;
  llm_model: string | null;
  llm_served_model: string | null;
  llm_purpose: string | null;
  llm_alias: string | null;
  llm_assigned_model: string | null;
  llm_experiment_id: string | null;
  llm_turn_id: string | null;
  llm_attempt_kind: string | null;
  llm_latency_ms: number | null;
}

interface TranscriptUsageRow {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  estimated_cost_usd: number | null;
}

export class SqliteTranscriptRepo implements TranscriptRepository {
  constructor(private db: Database.Database) {}

  getAllTranscripts(): TranscriptRecord[] {
    const conversations = this.db.prepare(`
      SELECT customer_phone, language, first_seen_at, last_seen_at, lead_score,
        entry_marker, entry_temperature, entry_marker_at, ad_referral_json,
        collected_name, collected_date, collected_people, collected_transport_need,
        collected_lodging_need, collected_pet, collected_plan, handed_off_at,
        collected_adults, collected_children, collected_child_ages_json, collected_travel_origin,
        converted_at, conversation_mode
      FROM conversations
      ORDER BY last_seen_at DESC
    `).all() as TranscriptConversationRow[];

    const messagesStmt = this.db.prepare(`
      SELECT direction, message_type, body, created_at, app_version, sender
      FROM messages
      WHERE customer_phone = ?
      ORDER BY created_at ASC, id ASC
    `);

    const usageStmt = this.db.prepare(`
      SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM ai_usage
      WHERE customer_phone = ?
    `);

    return conversations.map(conv => {
      const messages = messagesStmt.all(conv.customer_phone) as TranscriptMessageRow[];
      const usage = usageStmt.get(conv.customer_phone) as TranscriptUsageRow | undefined;
      const turns: TranscriptTurn[] = messages.map(m => ({
        at: m.created_at,
        role: m.direction === 'inbound' ? 'customer' : 'bot',
        type: m.message_type,
        text: m.body ?? '',
        appVersion: m.app_version ?? null,
      }));
      const hasUsage = usage && (usage.prompt_tokens || usage.completion_tokens || usage.estimated_cost_usd);
      return {
        customerPhone: conv.customer_phone,
        language: conv.language,
        firstSeenAt: conv.first_seen_at,
        lastSeenAt: conv.last_seen_at,
        leadScore: conv.lead_score ?? 0,
        mode: conv.conversation_mode,
        entryMarker: conv.entry_marker,
        entryTemperature: conv.entry_temperature,
        entryMarkerAt: conv.entry_marker_at,
        adReferral: conv.ad_referral_json,
        handedOff: Boolean(conv.handed_off_at),
        converted: Boolean(conv.converted_at),
        collected: {
          name: conv.collected_name,
          date: conv.collected_date,
          people: conv.collected_people,
          transportNeed: conv.collected_transport_need,
          lodgingNeed: conv.collected_lodging_need,
          pet: conv.collected_pet,
          plan: conv.collected_plan,
          adults: conv.collected_adults,
          children: conv.collected_children,
          childAges: parseChildAgesJson(conv.collected_child_ages_json),
          travelOrigin: conv.collected_travel_origin,
        },
        aiUsage: hasUsage ? {
          promptTokens: usage.prompt_tokens ?? 0,
          completionTokens: usage.completion_tokens ?? 0,
          estimatedCostUsd: usage.estimated_cost_usd ?? 0,
        } : null,
        turns,
      };
    });
  }

  getDayActivity(sinceIso: string, untilIso: string | null, excludedPhones: string[] = []): DayActivityResult {
    interface ActiveConvRow {
      customer_phone: string;
      language: 'es' | 'en' | null;
      first_seen_at: string;
      last_activity_at: string;
      lead_score: number;
      collected_name: string | null;
      collected_date: string | null;
      collected_people: number | null;
      collected_plan: string | null;
      collected_transport_need: string | null;
      collected_adults: number | null;
      collected_children: number | null;
      collected_child_ages_json: string | null;
      collected_travel_origin: string | null;
      entry_marker: string | null;
      entry_temperature: 'cold' | 'funnel' | 'retargeting' | null;
      entry_marker_at: string | null;
      ad_referral_json: string | null;
      lead_intent: string | null;
      sales_phase: string | null;
      handed_off_at: string | null;
      converted_at: string | null;
      lead_pain: LeadPain | null;
      message_count: number;
      inbound_count: number;
      outbound_count: number;
      ai_cost_usd: number;
      ai_prompt_tokens: number;
      ai_completion_tokens: number;
      ai_calls: number;
    }

    const activeConvs = this.db.prepare(`
      SELECT
        c.customer_phone,
        c.language,
        c.first_seen_at,
        MAX(m.created_at) AS last_activity_at,
        c.lead_score,
        c.collected_name,
        c.collected_date,
        c.collected_people,
        c.collected_plan,
        c.collected_transport_need,
        c.collected_adults,
        c.collected_children,
        c.collected_child_ages_json,
        c.collected_travel_origin,
        c.entry_marker,
        c.entry_temperature,
        c.entry_marker_at,
        c.ad_referral_json,
        c.lead_intent,
        c.sales_phase,
        c.handed_off_at,
        c.converted_at,
        c.lead_pain,
        COUNT(m.id) AS message_count,
        SUM(CASE WHEN m.direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_count,
        SUM(CASE WHEN m.direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_count,
        COALESCE((
          SELECT SUM(estimated_cost_usd) FROM ai_usage
          WHERE customer_phone = c.customer_phone
            AND created_at >= @since
            AND (@until IS NULL OR created_at < @until)
        ), 0) AS ai_cost_usd,
        COALESCE((
          SELECT SUM(prompt_tokens) FROM ai_usage
          WHERE customer_phone = c.customer_phone
            AND created_at >= @since
            AND (@until IS NULL OR created_at < @until)
        ), 0) AS ai_prompt_tokens,
        COALESCE((
          SELECT SUM(completion_tokens) FROM ai_usage
          WHERE customer_phone = c.customer_phone
            AND created_at >= @since
            AND (@until IS NULL OR created_at < @until)
        ), 0) AS ai_completion_tokens,
        COALESCE((
          SELECT COUNT(*) FROM ai_usage
          WHERE customer_phone = c.customer_phone
            AND created_at >= @since
            AND (@until IS NULL OR created_at < @until)
        ), 0) AS ai_calls
      FROM conversations c
      JOIN messages m ON m.customer_phone = c.customer_phone
      WHERE m.created_at >= @since
        AND (@until IS NULL OR m.created_at < @until)
        AND c.customer_phone NOT IN (SELECT value FROM json_each(@excludedJson))
      GROUP BY c.customer_phone
      ORDER BY last_activity_at DESC
    `).all({ since: sinceIso, until: untilIso, excludedJson: JSON.stringify(excludedPhones) }) as ActiveConvRow[];

    const messagesStmt = this.db.prepare(`
      SELECT m.direction, m.message_type, m.body, m.created_at, m.app_version, m.sender, m.reply_source,
             u.provider AS llm_provider, u.model AS llm_model, u.model_alias AS llm_alias,
             u.served_model AS llm_served_model, u.purpose AS llm_purpose,
             u.assigned_model AS llm_assigned_model, u.experiment_id AS llm_experiment_id,
             u.turn_id AS llm_turn_id, u.attempt_kind AS llm_attempt_kind, u.latency_ms AS llm_latency_ms
      FROM messages m
      LEFT JOIN ai_usage u ON u.id = m.llm_usage_id
      WHERE m.customer_phone = ?
        AND m.created_at >= ?
        AND (? IS NULL OR m.created_at < ?)
      ORDER BY m.created_at ASC, m.id ASC
    `);
    const photosStmt = this.db.prepare(`
      SELECT sent_at AS at, theme_site_id AS site, theme_type AS theme, flow
      FROM outbound_media
      WHERE customer_phone = ? AND datetime(sent_at) >= datetime(?) AND (? IS NULL OR datetime(sent_at) < datetime(?))
      ORDER BY sent_at ASC, id ASC
    `);
    const llmRepo = new SqliteLlmRoutingRepo(this.db);
    const reportParams = { since: sinceIso, until: untilIso, excluded: JSON.stringify(excludedPhones) };
    const assignmentRows = this.db.prepare(`
      SELECT * FROM llm_experiment_assignments
      WHERE assigned_at >= @since AND (@until IS NULL OR assigned_at < @until)
        AND customer_phone NOT IN (SELECT value FROM json_each(@excluded))
      ORDER BY assigned_at, id
    `).all(reportParams) as LlmAssignmentDbRow[];
    const assignments = new Map(assignmentRows.map(row => [row.customer_phone, toLlmAssignment(row)]));
    const usageRows = this.db.prepare(`
      SELECT customer_phone, COALESCE(provider, 'legacy') AS provider, model, COALESCE(purpose, 'reply') AS purpose,
             COUNT(*) AS calls,
             SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failures,
             SUM(CASE WHEN attempt_kind = 'fallback' THEN 1 ELSE 0 END) AS fallback_attempts,
             COALESCE(SUM(estimated_cost_usd), 0) AS cost_usd,
             MIN(created_at) AS first_at, MAX(created_at) AS last_at
      FROM ai_usage
      WHERE created_at >= @since AND (@until IS NULL OR created_at < @until)
        AND customer_phone NOT IN (SELECT value FROM json_each(@excluded))
      GROUP BY 1, 2, 3, 4 ORDER BY first_at
    `).all(reportParams) as Array<{
      customer_phone: string; provider: string; model: string; purpose: string; calls: number; failures: number;
      fallback_attempts: number; cost_usd: number; first_at: string; last_at: string;
    }>;
    const usageByPhone = Map.groupBy(usageRows, row => row.customer_phone);
    let totalMessages = 0;
    let totalInbound = 0;
    let totalOutbound = 0;
    let totalAiCost = 0;

    let followUpsSent = 0;
    let followUpsReplied = 0;
    let followUpHandoffs = 0;
    let followUpBookings = 0;
    let bridgeConversations = 0;
    let botDepositConversations = 0;
    let botDepositWithoutBridge = 0;

    const followUpsByPhone = this.followUpsByPhone(sinceIso, untilIso);
    const conversations: DayConversationSummary[] = activeConvs.map(conv => {
      const followUps = followUpsByPhone.get(conv.customer_phone) ?? [];
      for (const followUp of followUps) {
        if (FOLLOW_UP_SENT_STATUSES.has(followUp.status)) followUpsSent += 1;
      }
      const repliedSends = followUps.filter(followUp => followUp.replied && FOLLOW_UP_SENT_STATUSES.has(followUp.status));
      followUpsReplied += repliedSends.length;
      // Attributed only when the handoff/booking happened after a replied follow-up.
      const happenedAfterReply = (stamp: string | null): boolean => {
        if (!stamp) return false;
        const eventAt = Date.parse(stamp.endsWith('Z') ? stamp : `${stamp.replace(' ', 'T')}Z`);
        return (untilIso === null || eventAt < Date.parse(untilIso))
          && repliedSends.some(send => send.repliedAt !== null && eventAt >= Date.parse(send.repliedAt));
      };
      if (happenedAfterReply(conv.handed_off_at)) followUpHandoffs += 1;
      if (happenedAfterReply(conv.converted_at)) followUpBookings += 1;

      const msgRows = messagesStmt.all(
        conv.customer_phone, sinceIso, untilIso, untilIso,
      ) as Array<TranscriptMessageRow & DayMessageLlmColumns>;

      // Close metrics: a deposit request names the deposit and a booking step (cupo,
      // reserva, validar) in the same message, so "el anticipo es 25%" alone does not count.
      // Rows written before the `sender` column count as bot.
      const operatorMessages = msgRows.filter(m => m.sender === 'operator').length;
      const hasBotDeposit = msgRows.some(m => m.direction === 'outbound' && m.sender !== 'operator'
        && /\b(?:anticipo|dep[oó]sito|deposit)\b/i.test(m.body ?? '')
        && /\b(?:cupo|reserv\w*|valid\w*|spot|book\w*)\b/i.test(m.body ?? ''));
      if (operatorMessages > 0) bridgeConversations += 1;
      if (hasBotDeposit) botDepositConversations += 1;
      if (hasBotDeposit && operatorMessages === 0) botDepositWithoutBridge += 1;

      const messages: DayMessage[] = msgRows.map(m => ({
        at: m.created_at,
        direction: m.direction as 'inbound' | 'outbound',
        type: m.message_type,
        text: m.body ?? '',
        appVersion: m.app_version ?? null,
        ...(m.direction === 'outbound' ? { sender: m.sender === 'operator' ? 'operator' as const : 'bot' as const } : {}),
        ...(m.reply_source ? { replySource: m.reply_source } : {}),
        ...(m.llm_model ? {
          llm: {
            provider: m.llm_provider ?? 'legacy',
            model: m.llm_model,
            servedModel: m.llm_served_model,
            purpose: m.llm_purpose ?? 'reply',
            alias: m.llm_alias,
            assignedModel: m.llm_assigned_model,
            experimentId: m.llm_experiment_id,
            turnId: m.llm_turn_id,
            attemptKind: m.llm_attempt_kind,
            latencyMs: m.llm_latency_ms,
          },
        } : {}),
      }));
      const usageByModel = (usageByPhone.get(conv.customer_phone) ?? []).map(row => ({
        provider: row.provider,
        model: row.model,
        purpose: row.purpose,
        calls: row.calls,
        failures: row.failures,
        fallbackAttempts: row.fallback_attempts,
        costUsd: Math.round(row.cost_usd * 1_000_000) / 1_000_000,
        deliveredReplies: messages.filter(message => message.llm?.model === row.model
          && message.llm.provider === row.provider && message.llm.purpose === row.purpose).length,
        firstAt: row.first_at,
        lastAt: row.last_at,
      }));

      totalMessages += conv.message_count;
      totalInbound += conv.inbound_count;
      totalOutbound += conv.outbound_count;
      totalAiCost += conv.ai_cost_usd;

      return {
        customerPhone: conv.customer_phone,
        name: conv.collected_name,
        score: conv.lead_score,
        phase: conv.sales_phase,
        plan: conv.collected_plan,
        intent: conv.lead_intent,
        language: conv.language,
        people: conv.collected_people,
        date: conv.collected_date,
        transportNeed: conv.collected_transport_need,
        adults: conv.collected_adults,
        children: conv.collected_children,
        childAges: parseChildAgesJson(conv.collected_child_ages_json),
        travelOrigin: conv.collected_travel_origin,
        entryMarker: conv.entry_marker,
        entryTemperature: conv.entry_temperature,
        entryMarkerAt: conv.entry_marker_at,
        adReferralJson: conv.ad_referral_json,
        photosSent: photosStmt.all(conv.customer_phone, sinceIso, untilIso, untilIso) as DayConversationSummary['photosSent'],
        firstSeenAt: conv.first_seen_at,
        lastActivityAt: conv.last_activity_at,
        messageCount: conv.message_count,
        inboundCount: conv.inbound_count,
        outboundCount: conv.outbound_count,
        aiCostUsd: Math.round(conv.ai_cost_usd * 10000) / 10000,
        aiPromptTokens: conv.ai_prompt_tokens,
        aiCompletionTokens: conv.ai_completion_tokens,
        aiCalls: conv.ai_calls,
        aiUsageBreakdown: this.computeBreakdownForPhone(conv.customer_phone, sinceIso, untilIso),
        llmUsageByModel: usageByModel,
        llmAssignment: assignments.get(conv.customer_phone) ?? null,
        followUps,
        operatorMessages,
        bookedAt: conv.converted_at,
        notBookedReason: inferNotBookedReason(conv.converted_at, conv.lead_pain, lastBotOrCustomerDirection(msgRows)),
        messages,
      };
    });

    return {
      totals: {
        label: '',
        generatedAt: new Date().toISOString(),
        totalConversations: conversations.length,
        totalMessages,
        totalInbound,
        totalOutbound,
        totalAiCostUsd: Math.round(totalAiCost * 10000) / 10000,
        followUpsSent,
        followUpsReplied,
        followUpHandoffs,
        followUpBookings,
        bridgeConversations,
        botDepositConversations,
        botDepositWithoutBridge,
        llmUsageByModel: llmRepo.getServedModelStats(sinceIso, untilIso, excludedPhones),
        llmExperiments: (this.db.prepare(`SELECT experiment_id, started_at, configuration_json FROM llm_experiments
          WHERE (@until IS NULL OR started_at < @until) AND (started_at >= @since OR experiment_id IN (
            SELECT experiment_id FROM llm_experiment_assignments WHERE assigned_at >= @since AND (@until IS NULL OR assigned_at < @until)
              AND customer_phone NOT IN (SELECT value FROM json_each(@excluded))
          )) ORDER BY started_at`).all(reportParams) as Array<{
          experiment_id: string; started_at: string; configuration_json: string;
        }>).map(row => ({
          experimentId: row.experiment_id,
          startedAt: row.started_at,
          configurationJson: row.configuration_json,
          arms: llmRepo.getAssignedModelFunnel(row.experiment_id, sinceIso, untilIso, excludedPhones),
        })),
      },
      conversations,
    };
  }

  /**
   * Automated outbound rows for every customer inside the report window, keyed by phone.
   * Follow-up tables store `datetime('now')` (space, no Z) while messages store ISO, so
   * every comparison goes through `datetime()`; string comparison mixes the formats.
   * `replied` = the customer wrote again within 72h after the send.
   */
  private followUpsByPhone(sinceIso: string, untilIso: string | null): Map<string, DayFollowUpSummary[]> {
    const rows = this.db.prepare(`
      WITH sends AS (
        SELECT customer_phone, 'one_shot' AS kind, status,
               COALESCE(sent_at, failed_at, claimed_at) AS at, whatsapp_message_id
        FROM followup_events
        UNION ALL
        SELECT customer_phone, event_kind AS kind, status,
               COALESCE(delivered_at, accepted_at, failed_at, scheduled_for) AS at, whatsapp_message_id
        FROM followup_subscription_events
      )
      SELECT s.customer_phone, s.kind, s.status,
             strftime('%Y-%m-%dT%H:%M:%SZ', s.at) AS at,
             s.whatsapp_message_id,
             (
               SELECT strftime('%Y-%m-%dT%H:%M:%fZ', m.created_at) FROM messages m
               WHERE m.customer_phone = s.customer_phone
                 AND m.direction = 'inbound'
                 AND datetime(m.created_at) > datetime(s.at)
                  AND datetime(m.created_at) <= datetime(s.at, '+${FOLLOW_UP_REPLY_WINDOW_HOURS} hours')
                  AND (@until IS NULL OR datetime(m.created_at) < datetime(@until))
                ORDER BY datetime(m.created_at), m.id LIMIT 1
              ) AS replied_at
      FROM sends s
      WHERE s.at IS NOT NULL
        AND datetime(s.at) >= datetime(@since)
        AND (@until IS NULL OR datetime(s.at) < datetime(@until))
      ORDER BY datetime(s.at) ASC
    `).all({ since: sinceIso, until: untilIso }) as Array<{
      customer_phone: string; kind: string; status: string; at: string; whatsapp_message_id: string | null; replied_at: string | null;
    }>;
    const byPhone = new Map<string, DayFollowUpSummary[]>();
    for (const row of rows) {
      const list = byPhone.get(row.customer_phone) ?? [];
      list.push({ kind: row.kind, status: row.status, at: row.at, whatsappMessageId: row.whatsapp_message_id, replied: row.replied_at !== null, repliedAt: row.replied_at });
      byPhone.set(row.customer_phone, list);
    }
    return byPhone;
  }

  private computeBreakdownForPhone(phone: string, sinceIso: string, untilIso: string | null): AiUsageBreakdown {
    const zero = (): TokenBreakdown => ({ calls: 0, promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0 });
    const breakdown: AiUsageBreakdown = { reply: zero(), lead_analysis: zero(), follow_up: zero(), totalCalls: 0, totalPromptTokens: 0, totalCompletionTokens: 0, totalCostUsd: 0 };
    const rows = this.db.prepare(
      'SELECT COALESCE(purpose, \'reply\') as purpose, COUNT(*) as calls, COALESCE(SUM(prompt_tokens), 0) as prompt_tokens, COALESCE(SUM(completion_tokens), 0) as completion_tokens, COALESCE(SUM(estimated_cost_usd), 0) as cost_usd FROM ai_usage WHERE customer_phone = ? AND created_at >= ? AND (? IS NULL OR created_at < ?) GROUP BY COALESCE(purpose, \'reply\')'
    ).all(phone, sinceIso, untilIso, untilIso) as Array<{ purpose: string; calls: number; prompt_tokens: number; completion_tokens: number; cost_usd: number }>;
    for (const r of rows) {
      const tb: TokenBreakdown = { calls: r.calls, promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens, estimatedCostUsd: r.cost_usd };
      if (r.purpose === 'reply') breakdown.reply = tb;
      else if (r.purpose === 'lead_analysis') breakdown.lead_analysis = tb;
      else if (r.purpose === 'follow_up') breakdown.follow_up = tb;
      breakdown.totalCalls += r.calls;
      breakdown.totalPromptTokens += r.prompt_tokens;
      breakdown.totalCompletionTokens += r.completion_tokens;
      breakdown.totalCostUsd += r.cost_usd;
    }
    return breakdown;
  }
}

export class SqliteFollowupConsentRepo implements FollowupConsentRepository {
  constructor(private db: Database.Database) {}

  hasConsent(phone: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM followup_consent
      WHERE customer_phone = ? AND granted_at IS NOT NULL AND revoked_at IS NULL
    `).get(phone);
    return !!row;
  }

  grantConsent(phone: string, grantedBy: string): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO followup_consent (customer_phone, granted_at, granted_by, revoked_at)
      VALUES (?, datetime('now'), ?, NULL)
    `).run(phone, grantedBy);
  }

  revokeConsent(phone: string): void {
    this.db.prepare(`
      UPDATE followup_consent SET revoked_at = datetime('now')
      WHERE customer_phone = ?
    `).run(phone);
  }
}

export class SqliteFollowupConsentGrantRepo implements FollowupConsentGrantRepository {
  constructor(private db: Database.Database) {}

  record(grant: FollowupConsentGrantRow): void {
    this.db.prepare(`
      INSERT INTO followup_consent_grants (customer_phone, decision, decided_at, inbound_message_id, source, actor_id, ask_cycle_key, app_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      grant.customer_phone,
      grant.decision,
      grant.decided_at,
      grant.inbound_message_id ?? null,
      grant.source,
      grant.actor_id ?? null,
      grant.ask_cycle_key ?? null,
      grant.app_version ?? null
    );
  }

  listByPhone(phone: string, limit = 100): FollowupConsentGrantRow[] {
    return this.db.prepare(`
      SELECT id, customer_phone, decision, decided_at, inbound_message_id, source, actor_id, ask_cycle_key, app_version, created_at
      FROM followup_consent_grants
      WHERE customer_phone = ?
      ORDER BY datetime(decided_at) DESC, id DESC
      LIMIT ?
    `).all(phone, limit) as FollowupConsentGrantRow[];
  }

  /** Newest decision of any kind — may be a decline or a revocation, not only a grant. */
  latestDecision(phone: string): FollowupConsentGrantRow | null {
    // `.get()` yields undefined for no row; the contract is `null`, and an undefined
    // leaking out makes `=== null` checks silently false.
    const row = this.db.prepare(`
      SELECT id, customer_phone, decision, decided_at, inbound_message_id, source, actor_id, ask_cycle_key, app_version, created_at
      FROM followup_consent_grants
      WHERE customer_phone = ?
      ORDER BY datetime(decided_at) DESC, id DESC
      LIMIT 1
    `).get(phone) as FollowupConsentGrantRow | undefined;
    return row ?? null;
  }

  latestCustomerDecision(phone: string): FollowupConsentGrantRow | null {
    const row = this.db.prepare(`
      SELECT id, customer_phone, decision, decided_at, inbound_message_id, source, actor_id, ask_cycle_key, app_version, created_at
      FROM followup_consent_grants
      WHERE customer_phone = ? AND source = 'customer_reply'
      ORDER BY datetime(decided_at) DESC, id DESC
      LIMIT 1
    `).get(phone) as FollowupConsentGrantRow | undefined;
    return row ?? null;
  }

  countBetween(startIso: string, endIso: string): number {
    // datetime() on both sides: writers mix JS ISO strings with SQLite's
    // 'YYYY-MM-DD HH:MM:SS', which compare wrong as plain text.
    const row = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM followup_consent_grants
      WHERE datetime(decided_at) >= datetime(?) AND datetime(decided_at) < datetime(?)
    `).get(startIso, endIso) as { cnt: number };
    return row.cnt;
  }
}

export class SqliteFollowupEventRepo implements FollowupEventRepository {
  constructor(private db: Database.Database) {}

  /**
   * Reserves the send inside a single transaction. The `UNIQUE(customer_phone,
   * anchor_at)` key makes this idempotent under concurrent ticks.
   * A `failed` row is retried only until `maxAttempts`. A `pending` row older
   * than `stalePendingMinutes` may be reclaimed after a crash. `uncertain` and
   * `sent` are terminal for the customer.
   */
  claim(phone: string, anchorAt: string, maxAttempts: number, stalePendingMinutes: number): number | null {
    const claimTx = this.db.transaction((): number | null => {
      const terminal = this.db.prepare(
        "SELECT id FROM followup_events WHERE customer_phone = ? AND status IN ('sent', 'uncertain') LIMIT 1"
      ).get(phone) as { id: number } | undefined;
      if (terminal) return null;

      const existing = this.db.prepare(
        `SELECT id, attempts, status,
                CASE WHEN claimed_at <= datetime('now', printf('-%d minutes', ?)) THEN 1 ELSE 0 END AS is_stale
         FROM followup_events WHERE customer_phone = ? AND anchor_at = ?`
      ).get(Math.max(1, stalePendingMinutes), phone, anchorAt) as {
        id: number;
        attempts: number;
        status: string;
        is_stale: number;
      } | undefined;

      if (!existing) {
        const info = this.db.prepare(`
          INSERT INTO followup_events (customer_phone, anchor_at, claimed_at, attempts, status)
          VALUES (?, ?, datetime('now'), 1, 'pending')
        `).run(phone, anchorAt);
        return Number(info.lastInsertRowid);
      }

      if (existing.status === 'pending') {
        // Fresh pending = another worker mid-flight. Stale pending = crash recovery.
        if (!existing.is_stale || existing.attempts >= maxAttempts) return null;

        this.db.prepare(`
          UPDATE followup_events
          SET claimed_at = datetime('now'), attempts = attempts + 1,
              failed_at = NULL, error_reason = NULL
          WHERE id = ? AND status = 'pending'
        `).run(existing.id);
        return existing.id;
      }

      if (existing.attempts >= maxAttempts) return null;

      this.db.prepare(`
        UPDATE followup_events
        SET status = 'pending', attempts = attempts + 1, claimed_at = datetime('now'),
            failed_at = NULL, error_reason = NULL
        WHERE id = ?
      `).run(existing.id);
      return existing.id;
    });

    return claimTx();
  }

  markSent(claimId: number, whatsappMessageId: string): void {
    // Clears the `dispatch_in_progress` marker written by markDispatching(), so a
    // delivered row does not keep a failure reason forever.
    this.db.prepare(`
      UPDATE followup_events
      SET sent_at = datetime('now'), whatsapp_message_id = ?, status = 'sent',
          failed_at = NULL, error_reason = NULL
      WHERE id = ?
    `).run(whatsappMessageId, claimId);
  }

  markDispatching(claimId: number): void {
    this.db.prepare(`
      UPDATE followup_events
      SET failed_at = datetime('now'), error_reason = 'dispatch_in_progress', status = 'uncertain'
      WHERE id = ? AND status = 'pending'
    `).run(claimId);
  }

  markFailed(claimId: number, reason: string): void {
    this.db.prepare(`
      UPDATE followup_events
      SET failed_at = datetime('now'), error_reason = ?, status = 'failed'
      WHERE id = ?
    `).run(reason.slice(0, 300), claimId);
  }

  markUncertain(claimId: number, reason: string): void {
    this.db.prepare(`
      UPDATE followup_events
      SET failed_at = datetime('now'), error_reason = ?, status = 'uncertain'
      WHERE id = ?
    `).run(reason.slice(0, 300), claimId);
  }

  /**
   * Releases a claim that never reached Meta (e.g. the bot was paused between the
   * candidate scan and dispatch). The row is removed so `attempts` keeps meaning
   * "Meta send attempts" and a transient local guard cannot burn the retry budget.
   */
  releaseClaim(claimId: number): void {
    this.db.prepare('DELETE FROM followup_events WHERE id = ? AND status = ?').run(claimId, 'pending');
  }

  getLatest(phone: string): FollowupEventRow | null {
    const row = this.db.prepare(`
      SELECT id, customer_phone, anchor_at, claimed_at, attempts, sent_at, whatsapp_message_id, failed_at, error_reason, status
      FROM followup_events
      WHERE customer_phone = ?
      ORDER BY claimed_at DESC, id DESC LIMIT 1
    `).get(phone) as FollowupEventRow | undefined;
    return row ?? null;
  }

  latestSendAt(phone: string): string | null {
    const row = this.db.prepare(`
      SELECT COALESCE(sent_at, failed_at, claimed_at) AS sent_at
      FROM followup_events
      WHERE customer_phone = ? AND status IN ('pending', 'sent', 'uncertain')
      ORDER BY datetime(COALESCE(sent_at, failed_at, claimed_at)) DESC, id DESC
      LIMIT 1
    `).get(phone) as { sent_at: string | null } | undefined;
    return row?.sent_at ?? null;
  }

  listReachedMetaBetween(sinceIso: string, untilIso: string): FollowupEventRow[] {
    // datetime() on both sides: stored values mix SQLite's 'YYYY-MM-DD HH:MM:SS'
    // (datetime('now')) with JS ISO strings, which compare wrong as plain text.
    return this.db.prepare(`
      SELECT id, customer_phone, anchor_at, claimed_at, attempts, sent_at,
             whatsapp_message_id, failed_at, error_reason, status
      FROM followup_events
      WHERE status IN ('sent', 'uncertain')
        AND datetime(COALESCE(sent_at, failed_at)) >= datetime(@sinceIso)
        AND datetime(COALESCE(sent_at, failed_at)) < datetime(@untilIso)
      ORDER BY datetime(COALESCE(sent_at, failed_at)) ASC
    `).all({ sinceIso, untilIso }) as FollowupEventRow[];
  }
}

export class SqliteFollowupSubscriptionRepo implements FollowupSubscriptionRepository {
  constructor(private db: Database.Database) {}

  getByPhone(phone: string): FollowupSubscriptionRow | null {
    const row = this.db.prepare('SELECT * FROM followup_subscriptions WHERE customer_phone = ?').get(phone) as FollowupSubscriptionRow | undefined;
    return row ?? null;
  }

  listStatuses(phones: string[]): { customer_phone: string; status: FollowupSubscriptionStatus }[] {
    if (phones.length === 0) return [];

    const CHUNK = 400;
    const rows: { customer_phone: string; status: FollowupSubscriptionStatus }[] = [];
    for (let start = 0; start < phones.length; start += CHUNK) {
      const chunk = phones.slice(start, start + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      rows.push(...this.db.prepare(
        `SELECT customer_phone, status FROM followup_subscriptions WHERE customer_phone IN (${placeholders})`
      ).all(...chunk) as { customer_phone: string; status: FollowupSubscriptionStatus }[]);
    }
    return rows;
  }

  ensureExists(phone: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO followup_subscriptions (customer_phone, status, updated_at)
      VALUES (?, 'unasked', datetime('now'))
    `).run(phone);
  }

  /**
   * Only an `unasked` or already-`pending` cycle may be marked as asked.
   *
   * The sender calls this AFTER awaiting Meta, and the customer's reply can land
   * during that await: an unconditional write reset a freshly recorded `active` or
   * `declined` back to `pending`, erasing durable consent — or, with a standing
   * operator grant, erasing the refusal that blocks the one-shot template.
   */
  markAsked(phone: string, outboundMessageId: string | null): void {
    this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'pending', asked_at = datetime('now'), ask_outbound_message_id = ?, updated_at = datetime('now')
      WHERE customer_phone = ? AND status IN ('unasked', 'pending')
    `).run(outboundMessageId, phone);
  }

  resetUnaskedIfPending(phone: string): void {
    this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'unasked', asked_at = NULL, ask_outbound_message_id = NULL,
          updated_at = datetime('now')
      WHERE customer_phone = ? AND status = 'pending'
    `).run(phone);
  }

   deferPendingAskAfterCustomerInbound(phone: string): boolean {
     const result = this.db.prepare(`
       UPDATE followup_subscriptions
       SET status = 'unasked', asked_at = NULL, ask_outbound_message_id = NULL,
           deferred_reask_used = 1, consent_session = consent_session + 1,
           updated_at = datetime('now')
       WHERE customer_phone = ?
         AND status = 'pending'
         AND deferred_reask_used = 0
         AND ask_outbound_message_id IS NOT NULL
     `).run(phone);
     return result.changes > 0;
   }

  releaseSilentInChatAsks(input: { silentSinceIso: string; windowExpiryIso: string }): number {
    const result = this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'unasked', asked_at = NULL, ask_outbound_message_id = NULL,
          deferred_reask_used = 1, consent_session = consent_session + 1,
          updated_at = datetime('now')
      WHERE status = 'pending'
        AND deferred_reask_used = 0
        AND ask_outbound_message_id IS NOT NULL
        -- In-chat asks only: a proactive ask always has its consent_ask event row.
        AND NOT EXISTS (
          SELECT 1 FROM followup_subscription_events e
          WHERE e.customer_phone = followup_subscriptions.customer_phone
            AND e.event_kind = 'consent_ask'
            AND e.whatsapp_message_id = followup_subscriptions.ask_outbound_message_id
        )
        -- The ask is still our last message, the customer went silent long enough,
        -- and their 24h free-form window is still open.
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.customer_phone = followup_subscriptions.customer_phone
            AND m.whatsapp_message_id = followup_subscriptions.ask_outbound_message_id
            AND m.direction = 'outbound'
            AND NOT EXISTS (
              SELECT 1 FROM messages later
              WHERE later.customer_phone = m.customer_phone
                AND later.direction = 'inbound'
                AND later.id > m.id
            )
        )
        AND datetime((
          SELECT MAX(created_at) FROM messages last_in
          WHERE last_in.customer_phone = followup_subscriptions.customer_phone
            AND last_in.direction = 'inbound'
        )) <= datetime(@silentSinceIso)
        AND datetime((
          SELECT MAX(created_at) FROM messages last_in
          WHERE last_in.customer_phone = followup_subscriptions.customer_phone
            AND last_in.direction = 'inbound'
        )) > datetime(@windowExpiryIso)
    `).run(input);
    return result.changes;
  }

  affirm(phone: string, inboundMessageId: string, consentSource: string): void {
    this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'active', decided_at = datetime('now'), decision_inbound_message_id = ?,
          consent_source = ?, activated_at = datetime('now'), updated_at = datetime('now')
      WHERE customer_phone = ?
    `).run(inboundMessageId, consentSource, phone);
  }

  decline(phone: string, inboundMessageId: string): void {
    this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'declined', decided_at = datetime('now'), decision_inbound_message_id = ?, updated_at = datetime('now')
      WHERE customer_phone = ?
    `).run(inboundMessageId, phone);
  }

  /**
   * An OPERATOR revocation is immutable except by another operator action. A later
   * customer stop request must not downgrade `operator` to `customer_opt_out`:
   * that provenance is what makes `/block` permanent, so overwriting it would let
   * the customer reopen a block by sending a stop phrase and then writing again.
   */
  revoke(phone: string, revokeSource: string): void {
    this.db.prepare(`
      UPDATE followup_subscriptions
      SET status = 'revoked',
          revoked_at = CASE
            WHEN revoke_source = 'operator' AND @source <> 'operator' THEN revoked_at
            ELSE datetime('now')
          END,
          revoke_source = CASE
            WHEN revoke_source = 'operator' AND @source <> 'operator' THEN revoke_source
            ELSE @source
          END,
          updated_at = datetime('now')
      WHERE customer_phone = @phone
    `).run({ source: revokeSource, phone });
  }

   reopenAfterCustomerInbound(phone: string): boolean {
     const result = this.db.prepare(`
       UPDATE followup_subscriptions
       SET status = 'unasked', asked_at = NULL, ask_outbound_message_id = NULL,
           decided_at = NULL, decision_inbound_message_id = NULL, consent_source = NULL,
           activated_at = NULL, revoked_at = NULL, revoke_source = NULL,
           deferred_reask_used = 0, consent_session = consent_session + 1,
           updated_at = datetime('now')
       WHERE customer_phone = ?
         AND status = 'revoked'
         AND revoke_source = 'customer_opt_out'
     `).run(phone);
     return result.changes > 0;
   }

}

export class SqliteFollowupSubscriptionEventRepo implements FollowupSubscriptionEventRepository {
  constructor(private db: Database.Database) {}

  listByStatus(status: FollowupSubscriptionEventStatus, limit: number): FollowupSubscriptionEventRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM followup_subscription_events
      WHERE status = ? AND scheduled_for <= datetime('now')
      ORDER BY scheduled_for ASC
      LIMIT ?
    `).all(status, limit) as FollowupSubscriptionEventRow[];
    return rows;
  }

  claim(
    phone: string,
    eventKind: FollowupSubscriptionEventKind,
    cycleKey: string,
    maxAttempts: number,
    staleClaimedMinutes: number
  ): number | null {
    const claimToken = `${phone}:${eventKind}:${cycleKey}:${Date.now()}:${Math.random()}`.slice(0, 100);

    const claimTx = this.db.transaction(() => {
      const existing = this.db.prepare(`
        SELECT id, status, attempts,
               CASE WHEN datetime(dispatching_until) > datetime('now') THEN 1 ELSE 0 END AS dispatch_is_fresh,
               CAST((julianday('now') - julianday(claimed_at)) * 24 * 60 AS INTEGER) as claimed_minutes_ago
        FROM followup_subscription_events
        WHERE customer_phone = ? AND event_kind = ? AND cycle_key = ?
      `).get(phone, eventKind, cycleKey) as
        | { id: number; status: FollowupSubscriptionEventStatus; attempts: number; dispatch_is_fresh: number; claimed_minutes_ago: number | null }
        | undefined;

      if (!existing) {
        const info = this.db.prepare(`
          INSERT INTO followup_subscription_events
          (customer_phone, event_kind, cycle_key, scheduled_for, status, claim_token, claimed_at, updated_at, attempts)
          VALUES (?, ?, ?, datetime('now'), 'claimed', ?, datetime('now'), datetime('now'), 1)
        `).run(phone, eventKind, cycleKey, claimToken);
        return Number(info.lastInsertRowid);
      }

      // Check if already at max attempts
      if (existing.attempts >= maxAttempts) return null;

      // Meta may have accepted a request after we entered `dispatching`. A crash
      // before persisting the response makes delivery unknowable, so never retry:
      // convert the stale row to terminal `uncertain` instead.
      if (existing.status === 'dispatching') {
        if (existing.dispatch_is_fresh) return null;
        this.db.prepare(`
          UPDATE followup_subscription_events
          SET status = 'uncertain', failed_at = datetime('now'),
              error_reason = 'stale_dispatch_delivery_unknown', updated_at = datetime('now')
          WHERE id = ? AND status = 'dispatching'
        `).run(existing.id);
        return null;
      }

      // Check if already claimed (fresh or stale)
      if (existing.status === 'claimed') {
        // Stale? Reclaim it.
        if (existing.claimed_minutes_ago !== null && existing.claimed_minutes_ago >= staleClaimedMinutes) {
          this.db.prepare(`
            UPDATE followup_subscription_events
            SET claim_token = ?, claimed_at = datetime('now'), attempts = attempts + 1, updated_at = datetime('now')
            WHERE id = ? AND status = 'claimed'
          `).run(claimToken, existing.id);
          return existing.id;
        }
        return null; // Fresh claim, already held by another worker
      }

      // Accepted/delivered/uncertain/cancelled are terminal. A definite `failed`
      // response happened before Meta accepted the message and may retry below.
      if (existing.status === 'accepted' || existing.status === 'delivered' || existing.status === 'uncertain' || existing.status === 'cancelled') {
        return null;
      }

      // `due` or definite `failed`: claim another bounded attempt.
      this.db.prepare(`
        UPDATE followup_subscription_events
        SET status = 'claimed', claim_token = ?, claimed_at = datetime('now'),
            failed_at = NULL, error_reason = NULL,
            attempts = attempts + 1, updated_at = datetime('now')
        WHERE id = ?
      `).run(claimToken, existing.id);
      return existing.id;
    });

    return claimTx();
  }

  startDispatching(eventId: number, dispatchingUntilIso: string): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'uncertain', dispatch_started_at = datetime('now'),
          dispatching_until = ?, failed_at = datetime('now'),
          error_reason = 'dispatch_started_delivery_unknown', updated_at = datetime('now')
      WHERE id = ?
    `).run(dispatchingUntilIso, eventId);
  }

  markAccepted(eventId: number, whatsappMessageId: string): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'accepted', accepted_at = datetime('now'), whatsapp_message_id = ?,
          failed_at = NULL, error_reason = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(whatsappMessageId, eventId);
  }

  markDelivered(eventId: number): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'delivered', delivered_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(eventId);
  }

  markFailed(eventId: number, reason: string): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'failed', failed_at = datetime('now'), error_reason = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(reason.slice(0, 500), eventId);
  }

  markUncertain(eventId: number, reason: string): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'uncertain', failed_at = datetime('now'), error_reason = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(reason.slice(0, 500), eventId);
  }

  releaseClaim(eventId: number): void {
    this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'due', claim_token = NULL, claimed_at = NULL,
          dispatch_started_at = NULL, dispatching_until = NULL,
          attempts = MAX(0, attempts - 1), updated_at = datetime('now')
      WHERE id = ? AND status = 'claimed'
    `).run(eventId);
  }

  resetExhaustedCycle(
    phone: string,
    eventKind: FollowupSubscriptionEventKind,
    cycleKey: string,
  ): boolean {
    // `status = 'failed'` is the whole safety argument: that status is only ever
    // written before Meta accepted anything, so replaying the cycle cannot
    // duplicate a delivered message. Terminal `uncertain`/`accepted`/`delivered`
    // rows are deliberately not matched.
    const info = this.db.prepare(`
      UPDATE followup_subscription_events
      SET status = 'due', attempts = 0, claim_token = NULL, claimed_at = NULL,
          dispatch_started_at = NULL, dispatching_until = NULL,
          failed_at = NULL, error_reason = NULL,
          scheduled_for = datetime('now'), updated_at = datetime('now')
      WHERE customer_phone = ? AND event_kind = ? AND cycle_key = ? AND status = 'failed'
    `).run(phone, eventKind, cycleKey);
    return info.changes > 0;
  }

  getByPhoneKindCycle(phone: string, eventKind: FollowupSubscriptionEventKind, cycleKey: string): FollowupSubscriptionEventRow | null {
    const row = this.db.prepare(`
      SELECT * FROM followup_subscription_events
      WHERE customer_phone = ? AND event_kind = ? AND cycle_key = ?
    `).get(phone, eventKind, cycleKey) as FollowupSubscriptionEventRow | undefined;
    return row ?? null;
  }

  getLatest(phone: string): FollowupSubscriptionEventRow | null {
    const row = this.db.prepare(`
      SELECT * FROM followup_subscription_events
      WHERE customer_phone = ?
      ORDER BY updated_at DESC, id DESC LIMIT 1
    `).get(phone) as FollowupSubscriptionEventRow | undefined;
    return row ?? null;
  }

  listByPhone(phone: string, limit: number = 10): FollowupSubscriptionEventRow[] {
    return this.db.prepare(`
      SELECT * FROM followup_subscription_events
      WHERE customer_phone = ?
      ORDER BY id DESC LIMIT ?
    `).all(phone, limit) as FollowupSubscriptionEventRow[];
  }

  isConsentAskMessage(phone: string, whatsappMessageId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM followup_subscription_events
      WHERE customer_phone = ? AND event_kind = 'consent_ask' AND whatsapp_message_id = ?
      LIMIT 1
    `).get(phone, whatsappMessageId) !== undefined;
  }

  hasAskedSince(phone: string, sinceIso: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found FROM followup_subscription_events
      WHERE customer_phone = ?
        AND event_kind = 'consent_ask'
        AND status IN ('accepted', 'delivered', 'uncertain')
        AND datetime(COALESCE(accepted_at, delivered_at, failed_at, updated_at)) > datetime(?)
      LIMIT 1
    `).get(phone, sinceIso) as { found: number } | undefined;
    return row !== undefined;
  }

  ensureExists(
    phone: string,
    eventKind: FollowupSubscriptionEventKind,
    cycleKey: string,
    scheduledForIso: string
  ): number {
    const existing = this.db.prepare(`
      SELECT id FROM followup_subscription_events
      WHERE customer_phone = ? AND event_kind = ? AND cycle_key = ?
    `).get(phone, eventKind, cycleKey) as { id: number } | undefined;

    if (existing) {
      // Update scheduled_for if due is still in future
      this.db.prepare(`
        UPDATE followup_subscription_events
        SET scheduled_for = ?, status = 'due', updated_at = datetime('now')
        WHERE id = ? AND status = 'due'
      `).run(scheduledForIso, existing.id);
      return existing.id;
    }

    const info = this.db.prepare(`
      INSERT INTO followup_subscription_events
      (customer_phone, event_kind, cycle_key, scheduled_for, status, updated_at, attempts)
      VALUES (?, ?, ?, ?, 'due', datetime('now'), 0)
    `).run(phone, eventKind, cycleKey, scheduledForIso);
    return Number(info.lastInsertRowid);
  }

  listReachedMetaBetween(
    eventKind: FollowupSubscriptionEventKind,
    sinceIso: string,
    untilIso: string
  ): FollowupSubscriptionEventRow[] {
    return this.db.prepare(`
      SELECT * FROM followup_subscription_events
      WHERE event_kind = @eventKind
        AND status IN ('accepted', 'delivered', 'uncertain')
        AND datetime(COALESCE(accepted_at, delivered_at, failed_at)) >= datetime(@sinceIso)
        AND datetime(COALESCE(accepted_at, delivered_at, failed_at)) < datetime(@untilIso)
      ORDER BY datetime(COALESCE(accepted_at, delivered_at, failed_at)) ASC
    `).all({ eventKind, sinceIso, untilIso }) as FollowupSubscriptionEventRow[];
  }
}
