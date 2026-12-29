CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL UNIQUE,
  language TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  lead_score INTEGER DEFAULT 0,
  hot_alert_sent_at TEXT,
  urgent_alert_sent_at TEXT,
  opt_out_at TEXT,
  -- Compliance record of the LAST stop request. `opt_out_at` is the ACTIVE
  -- suppression flag and may be cleared when the customer reopens the
  -- conversation themselves; this column is written once and never cleared.
  last_opt_out_at TEXT,
  free_entry_detected INTEGER DEFAULT 0,
  ad_referral_json TEXT,
  entry_marker TEXT,
  entry_temperature TEXT,
  entry_marker_at TEXT,
  collected_name TEXT,
  collected_date TEXT,
  collected_date_window TEXT,
  date_status TEXT NOT NULL DEFAULT 'unasked',
  collected_people INTEGER,
  collected_transport_need TEXT,
  collected_lodging_need TEXT,
  collected_pet TEXT,
  collected_plan TEXT,
  collected_adults INTEGER,
  collected_children INTEGER,
  collected_child_ages_json TEXT,
  collected_travel_origin TEXT,
  accepted_addon_ids_json TEXT,
  collected_date_canon_year INTEGER,
  collected_date_canon_month INTEGER,
  collected_date_canon_day INTEGER,
  price_given_at TEXT,
  quote_fingerprint TEXT,
  quote_key TEXT,
  handed_off_at TEXT,
  last_bridge_chat TEXT,
  last_bridge_closed_at TEXT,
  operator_hold_until TEXT,
  soft_closed_at TEXT,
  gallery_nudged_at TEXT,
  converted_at TEXT,
  assigned_line_id TEXT,
  assigned_agent_chat TEXT,
  conversation_mode TEXT DEFAULT 'bot',
  human_pending_at TEXT,
  lead_pain TEXT,
  lead_pain_detail TEXT,
  lead_pain_detected_at TEXT,
  selected_experience_id TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  whatsapp_message_id TEXT UNIQUE,
  customer_phone TEXT NOT NULL,
  direction TEXT NOT NULL,
  message_type TEXT NOT NULL,
  body TEXT,
  created_at TEXT NOT NULL,
  raw_json TEXT,
  app_version TEXT,
  media_id TEXT
);

CREATE TABLE IF NOT EXISTS processed_webhook_messages (
  whatsapp_message_id TEXT PRIMARY KEY,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_cache (
  cache_key TEXT PRIMARY KEY,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT,
  model TEXT NOT NULL,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  estimated_cost_usd REAL DEFAULT 0,
  created_at TEXT NOT NULL,
  purpose TEXT DEFAULT 'reply',
  success INTEGER DEFAULT 1,
  error_type TEXT
);

CREATE TABLE IF NOT EXISTS owner_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  channel TEXT NOT NULL,
  score INTEGER NOT NULL,
  alert_type TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  body TEXT NOT NULL
);

-- Owner/team alerts that no channel delivered. Retried every minute for 24h by the
-- reliability monitor so a Telegram outage never silently loses a lead. Holds the
-- alert body (PII): erased by deleteCustomer.
CREATE TABLE IF NOT EXISTS owner_alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  alert_type TEXT NOT NULL,
  score INTEGER NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'delivered', 'superseded', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_due ON owner_alert_outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_phone ON owner_alert_outbox(customer_phone, created_at);

CREATE TABLE IF NOT EXISTS media_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  media_id TEXT NOT NULL,
  sent_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_reference TEXT NOT NULL UNIQUE,
  customer_phone TEXT NOT NULL,
  preference_id TEXT UNIQUE,
  payment_url TEXT,
  expected_amount_cop INTEGER NOT NULL,
  plan_id TEXT,
  booking_date TEXT,
  people INTEGER,
  transport_need TEXT,
  deposit_percent INTEGER,
  availability_confirmed_at TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  mercado_pago_payment_id TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS bridge_sessions (
  agent_chat_id TEXT PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  return_mode TEXT NOT NULL DEFAULT 'bot'
);

CREATE TABLE IF NOT EXISTS system_errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  error_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'error',
  message TEXT NOT NULL,
  stack TEXT,
  context_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_system_errors_type ON system_errors(error_type);
CREATE INDEX IF NOT EXISTS idx_system_errors_created ON system_errors(created_at);

-- Conversation history lookups group/filter by phone + time + direction.
CREATE INDEX IF NOT EXISTS idx_messages_phone_created_direction
  ON messages(customer_phone, created_at, direction);

-- LIVE: Explicit marketing opt-in for the single post-24h template. Operator-granted
-- (Telegram /followupgrant); `granted_by` is the provenance record.
CREATE TABLE IF NOT EXISTS followup_consent (
  customer_phone TEXT PRIMARY KEY,
  granted_at TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  revoked_at TEXT
);

-- Append-only permission audit trail. Every customer answer to a consent ask, every
-- operator grant/revocation, and every compliance revocation appends exactly one row.
-- Rows are never updated or deleted during ordinary operation, so consent history
-- survives live-row mutations. Explicit customer-data deletion removes them as PII.
-- decision: 'affirm' | 'decline' | 'grant' | 'revoke'
-- source:   'customer_reply' | 'operator_grant' | 'operator_revoke'
--         | 'customer_opt_out' | 'backfill_2026_09'
-- actor_id: concrete operator identity when the source is an operator action
-- Rows written before this table existed are simply absent; readers must not infer
-- "no permission" from an empty history.
CREATE TABLE IF NOT EXISTS followup_consent_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('affirm', 'decline', 'grant', 'revoke')),
  decided_at TEXT NOT NULL,
  inbound_message_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('customer_reply', 'operator_grant', 'operator_revoke', 'customer_opt_out', 'backfill_2026_09')),
  actor_id TEXT,
  ask_cycle_key TEXT,
  app_version TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_followup_consent_grants_phone_decided
  ON followup_consent_grants(customer_phone, decided_at);

-- LIVE: one row per (phone, anchor) for the one-shot post-24h template. The UNIQUE key
-- is the idempotency guarantee: two overlapping scheduler ticks cannot both insert the
-- same claim.
-- status: pending | sent | failed | uncertain
--   uncertain = Meta may have accepted the message (never auto-retry).
CREATE TABLE IF NOT EXISTS followup_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  anchor_at TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  sent_at TEXT,
  whatsapp_message_id TEXT,
  failed_at TEXT,
  error_reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE (customer_phone, anchor_at)
);
CREATE INDEX IF NOT EXISTS idx_followup_events_phone_status
  ON followup_events(customer_phone, status);

-- Customer consent lifecycle for the consent ask → recurring-template flow.
-- status: unasked | pending | active | declined | revoked
-- consent_session: incremented each time a new ask session opens (reopen, deferral, closure)
--   so cycle keys are `c1`, `c2`, … per session instead of globally burned
CREATE TABLE IF NOT EXISTS followup_subscriptions (
  customer_phone TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'unasked',
  asked_at TEXT,
  ask_outbound_message_id TEXT,
  ask_attempts INTEGER DEFAULT 0,
  consent_session INTEGER NOT NULL DEFAULT 1,
  deferred_reask_used INTEGER NOT NULL DEFAULT 0,
  decided_at TEXT,
  decision_inbound_message_id TEXT,
  consent_source TEXT,
  activated_at TEXT,
  revoked_at TEXT,
  revoke_source TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_followup_subscriptions_status
  ON followup_subscriptions(status);

-- Per-stage dispatch ledger for the consent-gated follow-up flow.
-- event_kind: consent_ask | recurring
-- cycle_key:  'c1','c2',... for consent asks; 'c1-r1','c2-r1',... for recurring sends.
--   NOTE: the recurring key is a SEQUENCE INDEX, not YYYY-MM. A calendar key would
--   collapse to one row per month, which makes short dev intervals untestable and
--   silently caps production at one send per calendar month.
-- status: due | claimed | dispatching | accepted | delivered | failed | uncertain | cancelled
-- UNIQUE (customer_phone, event_kind, cycle_key) ensures one send per phase per cycle.
CREATE TABLE IF NOT EXISTS followup_subscription_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  cycle_key TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due',
  claim_token TEXT,
  claimed_at TEXT,
  dispatch_started_at TEXT,
  dispatching_until TEXT,
  accepted_at TEXT,
  delivered_at TEXT,
  failed_at TEXT,
  error_reason TEXT,
  whatsapp_message_id TEXT,
  attempts INTEGER DEFAULT 0,
  updated_at TEXT,
  UNIQUE (customer_phone, event_kind, cycle_key)
);
CREATE INDEX IF NOT EXISTS idx_followup_subscription_events_due_status
  ON followup_subscription_events(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_followup_subscription_events_phone_kind_status
  ON followup_subscription_events(customer_phone, event_kind, status);
CREATE INDEX IF NOT EXISTS idx_messages_direction_phone_created
  ON messages(direction, customer_phone, created_at);

-- Replay ledger for OUTBOUND customer-facing images: the resolved CDN url, the
-- caption actually sent, and which flow produced it. Every row is outbound;
-- inbound customer photos are recorded on `messages.media_id` instead.
--
-- Deliberately separate from `media_sends`, which stays a pure rate-limit ledger
-- (claim/release semantics, 72h budget). This table is append-only and is never
-- read by the reply path, so a write failure here can never affect delivery.
--
-- `turn_inbound_message_id` is the WhatsApp id of the INBOUND message that
-- triggered the turn; NULL means there was no inbound turn (follow-up outbound).
-- `carried_reply = 1` marks the photo whose caption is the bot reply text, which
-- is how a transcript replay avoids rendering that reply twice.
CREATE TABLE IF NOT EXISTS outbound_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  media_url TEXT NOT NULL,
  media_id TEXT NOT NULL,
  caption TEXT,
  carried_reply INTEGER NOT NULL DEFAULT 0,
  flow TEXT NOT NULL,
  theme_site_id TEXT,
  theme_type TEXT,
  turn_inbound_message_id TEXT,
  sequence INTEGER,
  sent_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_media_phone_sent
  ON outbound_media(customer_phone, sent_at);

-- WhatsApp username adopters arrive with a business-scoped user ID (BSUID,
-- `CO.1349…`) and no phone. When Meta later sends both identifiers for the same
-- person, the pair is recorded here so the conversation key stays stable and
-- the phone can still feed customer-list audiences. PII: erased by deleteCustomer.
CREATE TABLE IF NOT EXISTS customer_identity_aliases (
  bsuid TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customer_identity_aliases_phone
  ON customer_identity_aliases(phone);

-- Raw webhook message items the parser could not turn into a message. Kept for
-- a short retention so a fix can be deployed and the lost customers replayed
-- (/replayskipped). `system_errors` keeps only the shape; the raw item, which
-- carries the sender and body, lives here and nowhere else. PII: erased by
-- deleteCustomer (matched on `sender`) and pruned after 7 days.
CREATE TABLE IF NOT EXISTS webhook_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT,
  reason TEXT NOT NULL,
  fields TEXT,
  raw_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  replayed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhook_quarantine_created
  ON webhook_quarantine(created_at);

-- Conversion events reported to Meta (Conversions API for Business Messaging).
-- One row per customer and event: QualifiedLead on a commercial handoff, Purchase on
-- /booking. Only campaign leads (stored ctwa_clid) are sent; others are 'skipped'.
-- event_id is random so no customer identifier ever leaves in it.
CREATE TABLE IF NOT EXISTS meta_conversion_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_phone TEXT NOT NULL,
  event_name TEXT NOT NULL CHECK (event_name IN ('QualifiedLead', 'Purchase')),
  event_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  skip_reason TEXT,
  value_cop INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (customer_phone, event_name)
);

-- Sticky A/B arm per customer and experiment (LLM_EXPERIMENT_*). The arm is what
-- the customer was ASSIGNED; the model that actually answered each turn is on
-- `ai_usage` (an override, budget cap or outage may serve another model). PII:
-- erased by deleteCustomer.
CREATE TABLE IF NOT EXISTS llm_experiment_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  assigned_model TEXT NOT NULL,
  assigned_provider TEXT NOT NULL,
  assignment_bucket INTEGER NOT NULL,
  assignment_source TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  app_version TEXT,
  config_fingerprint TEXT,
  UNIQUE (experiment_id, customer_phone)
);
CREATE INDEX IF NOT EXISTS idx_llm_experiment_assignments_phone
  ON llm_experiment_assignments(customer_phone);

-- First configuration seen for each experiment id, non-secret fields only. A later
-- boot with different percentages keeps this row (assignments are sticky) and logs.
CREATE TABLE IF NOT EXISTS llm_experiments (
  experiment_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  configuration_json TEXT NOT NULL,
  config_fingerprint TEXT NOT NULL,
  app_version TEXT
);
