# Andean Scapes WhatsApp Sales Bot — Agent Instructions

## Repo

- Remote: `git@github.com:andeanscapes01/whatsapp-sales-bot.git`
- Branch: `main` (no `origin/main` yet — first push creates it)
- Production: Vultr VPS (Ubuntu 24.04, Docker compose), runbook `docs/vps-migration.md`.
  Moved off the Raspberry Pi on 2026-11-30 after its SD card failed.
- Prod env file: `.env.prod` in the repo dir on the server (gitignored, `600`, never commit);
  off-server backup credentials in `.env.backup` (`deploy/backup-to-r2.sh`, private R2 bucket)
- SQLite runtime path: `/data/bot.sqlite` in the `andean-whatsapp-bot-data` Docker volume
- Catalog and media publish to R2 only through `npm run media:push` then
  `npm run dynamic:push -- --target dev|prod` (`docs/skills-architecture.md`
  §Media and catalog sync). Placeholder photos (one site's photo reused for another)
  are dev-only: `sync:fixture` and the prod push refuse them. Never hand-copy the dev
  catalog into the CI fixture or prod.

## Architecture

```
VPS (Ubuntu 24.04, Docker) → Node 24 + Fastify → Cloudflare Tunnel → WhatsApp Cloud API
                     ↓
         Repositories (SQLite via better-sqlite3)
                     ↓
           JSON skill files (business source of truth)
                     ↓
           Product Registry (typed access to experiences/plans)
```

### Architecture Invariants (do NOT violate)

1. **Single source of truth:** CDN `bot-dynamic.json` (local: `scripts/bot-dynamic-dev.json`, CI: `scripts/bot-dynamic.ci.json`) is the sole source of product catalog facts (experiences, sites, plans, pricing, route, availability, FAQs) **and of campaign segment copy** (`sites.*.entrySegments`: `valueHook`, `diagnosisQuestion`, `planMatch`). `andean-scapes.skill.json` is brand-only (`experiences: []`). Never hardcode business reply text in TypeScript or in a skill MD file.
2. **Product registry:** Always access experience data via `src/services/product-registry.ts`. Never access `skills.andeanScapes.experiences[0]` directly.
3. **Repository seam:** All database access goes through `src/db/repositories/` interfaces. Never write raw `db.prepare(...)` SQL in service or route files.
4. **No MySQL:** The bot uses SQLite via `better-sqlite3`. There is no MySQL/Postgres dependency. A future DB swap requires writing a new repository implementation.
5. **Fully typed skills:** Skill JSON is validated with strict zod schemas (no `.passthrough()`). The compiler enforces the contract between JSON and code.

### Skills v2 Architecture Invariants (do NOT violate)

6. **Prompt skills = how-to-sell source:** `seller-personality.skill.md`, `entry-strategy.skill.md`, `cold-info-handler.skill.md`, `whatsapp-sales.skill.md`, `andean-scapes.skill.md`, and the validated anonymous packs in `src/data/skills/referents/` define sales methodology and catalog protocol. They contain NO prices, dates, plan names, durations, destinations, percentages, payment method names, phone numbers, or referent attribution metadata. `npm run validate:prompt` enforces this.
7. **Assembly is the only prompt builder:** `skills-prompt-assembly.ts` is the sole source of the system prompt. Never bypass it. Block order is fixed and asserted by tests: personality → entry-strategy → cold-info-handler → whatsapp-sales → andean-scapes → referent strategies → CATALOGO/DATOS → RUNTIME. `entry-strategy` must precede `cold-info-handler`.
8. **LLM owns reply text:** The engine must not rewrite, prepend, append, or gate LLM output with deterministic sales copy. Only ops/safety guards (opt-out, pause, booked, handoff, rate limits, budget, stale-data, large-group, follow-up consent yes/no bookkeeping) may intercept pre-LLM. Only leak/strip guards may run post-LLM. The follow-up consent classifier records state and then lets the message reach the LLM unchanged; it never produces copy.
   One budget-gated corrective LLM rewrite may run on an active inbound turn when
   the model omits the mandatory final question. The engine supplies no customer
   copy; it validates shape, retries at most once, then sends the model output unchanged.
   The same single retry also runs when the reply carries a COP figure the calculator
   cannot produce (invariant 18); that one case is a post-LLM guard: a persistent miss is
   never sent.
   The final question is NOT mandatory on a POST-CTA turn, nor on a `T3b RESERVA
   PEDIDA` turn with no operational field missing: "¿cómo se reserva?" after price +
   date already answers the start-booking question, so the cue tells the model to ask
   only for the missing name/transport. `reservationRequestedThisTurn` is a prompt
   cue only — it changes no alert, close or handoff gate. It excludes balance
   questions ("cómo se paga el resto"), and uses the same `isConcreteDayDate` test as
   the prompt's T3b cue so the retry exemption never applies to a turn without the cue.
9. **No deterministic sales copy:** Pre-LLM intercepts that generate brochure dumps, plan lists, price teasers, quote templates, partner-consult summaries, form CTAs, or close templates are forbidden. If you need a new one, you're doing it wrong — the skill MD files should handle it.
10. **Automated outbound is limited to four explicitly-gated paths, all in `followup-service.ts`.** Conversational replies remain natural-inbound only. Never add a fifth without a fresh design.

    | Path | Switch | Timing | Channel | Consent |
    |---|---|---|---|---|
    | One-shot post-24h template | `ALLOW_FOLLOWUP_TEMPLATE` | `FOLLOWUP_HOURS_AFTER_INBOUND` | approved template | operator `/followupgrant` **OR** customer said yes |
    | Consent ask | `FOLLOWUP_CONSENT_ASK_ENABLED` | `FOLLOWUP_CONSENT_HOURS_AFTER_INBOUND` (max 23) | free-form, LLM-written | none needed (inside window) |
    | Recurring template | `FOLLOWUP_RECURRING_ENABLED` | production gaps multiply by 3 from `FOLLOWUP_RECURRING_INTERVAL_MONTHS` (1×, 3×, 9×…); dev uses fixed `FOLLOWUP_DEV_RECURRING_SECONDS`; capped by `FOLLOWUP_MAX_RECURRING_SENDS` | approved template | customer said yes |
    | Post-quote persuasion | `FOLLOWUP_PERSUASION_ENABLED` | `FOLLOWUP_PERSUASION_HOURS_AFTER_INBOUND` from accepted quote; dev `FOLLOWUP_DEV_PERSUASION_SECONDS` | up to two independently understandable captions | none needed (inside window); never while an ask is pending, after a decline or a revocation |

    The four switches are **independent**. Never alias them: each authorises a
    different outbound. Dev overrides (`FOLLOWUP_DEV_*`) fail startup in production.

    **Post-quote persuasion** (owner decision 2026-12-18, from the manual "te dejo unas
    foticos" pressure after a silent quote). Once per quote (`persuasion` event row keyed
    `q:<message id>`, plus a 7-day cooldown). Only the latest message qualifies: the webhook
    stamps `messages.quoted_plan_id` when WhatsApp accepts the complete single-plan quote.
    The delay starts there; the free-form window starts at the last inbound. Recheck before
    every photo. Up to two slots within gallery limits: `FOLLOWUP_PERSUASION_IMAGE_TYPES`
    slots (`selectFollowupImages`: same site, plan-scoped, unseen first; a plan without a
    night fills every slot with its catalog `galleryTheme`). One LLM generation writes one caption per photo
    (§SEGUIMIENTO-PERSUASIVO); `validatePersuasionCaptions` accepts or rejects it, never
    repairs (no COP figure, one question at the end, exact paragraph count). Skipped while
    a consent ask is pending or after a decline/revoke, while the team holds the lead, and
    outside the template send hours (the dev accelerator skips that gate). A reply between
    photos stops the rest. The whole sequence must fit the free-form window.
    **Order: quote → silence → photos → consent ask → templates** (owner decision 2026-12-18,
    taken knowing Meta discourages unsolicited promotion even inside the window; it replaces
    the same-day "photo yes first" rule). The photos go inside the free-form window before any
    ask, to a lead not yet asked (`unasked` or no subscription) or with `active` consent;
    never while an ask is `pending`, after a decline or a revocation (`canPersuade`, which
    must agree with the `listPersuasionCandidates` clause, asserted). While the ask is still
    ahead they must leave it room: they are skipped within 6h of the consent deadline (30s
    with the dev accelerator). Qualifying quote: the accepted quote must still be the newest
    message; any later message, including a consent yes, ends the chance for that quote.
    The service window uses `messages.meta_sent_at`, falling back to receipt time for legacy rows.

    **Both template paths wait for a Bogota send window** (`isTemplateSendHour`,
    `FOLLOWUP_TEMPLATE_SEND_START/END_HOUR_BOGOTA`, default 9–20). It only delays a
    send that is already due; it never makes one due. Live 2026-10-27: 15 templates
    shipped at 00:03 Bogota, zero replies. The consent ask is deliberately NOT gated:
    it must land inside Meta's 24h window.

    Consent lifecycle lives in `followup_subscriptions`
    (`unasked → pending → active | declined`, any state `→ revoked`); per-stage
    dispatch in `followup_subscription_events`.

    **Permission is one predicate over two provenances.** The one-shot template needs
    an operator grant (`followup_consent`, written only by `/followupgrant <tel> confirm`;
    without `confirm` it records nothing, so the operator attests documented permission) **OR** an
    `active` customer subscription. `listFollowupCandidates` and the post-claim
    re-check must read the SAME predicate — before this, the one-shot INNER JOINed
    `followup_consent`, so a customer "sí" unlocked the recurring cadence but never
    the 7-day template, and with no operator grant in production the path was
    unreachable for its entire life. Do not duplicate consent into both tables:
    provenance must stay legible in `/followupstatus`.

    **A `declined` subscription outranks BOTH provenances.** An operator grant is a
    presumption of consent; a customer "no" is the answer to the question we asked.
    `decline()` writes only `followup_subscriptions` and deliberately does not revoke
    the operator row (provenance must survive), so the OR predicate on its own
    re-enabled every declined lead that still carried an older `/followupgrant` and
    shipped a marketing template **after a recorded refusal**. Three places must agree
    and are asserted: the SQL clause (`COALESCE(fs.status,'') <> 'declined'`),
    `hasFollowupPermission`, and `/followupstatus` — which must call the predicate
    rather than re-deriving the OR, or the diagnostic contradicts the sender. Do not
    "fix" this by revoking the operator grant on decline: that erases who authorised
    what.     `/followupgrant` refuses on a `declined` subscription instead of writing a
    grant the predicate would ignore. The pre-existing declined/revoked test passed
    throughout because it seeded **no** operator grant — the regression test must seed
    both.

    **The live status alone cannot hold the refusal, because `revoke()` overwrites
    `declined` with `revoked`.** `/followuprevoke` followed by `/followupgrant`
    therefore erased the "no" from the only field the predicate read, and the template
    shipped over a recorded refusal while `/followupstatus` reported `SI`. Both
    `hasFollowupPermission` and `listFollowupCandidates` additionally consult the
    newest `source = 'customer_reply'` row in `followup_consent_grants`
    (`latestCustomerDecision`), and `/followupgrant` refuses on either provenance. It
    is the NEWEST customer decision, not any decline ever: a later affirmation in a
    new session is the customer changing their mind. Pre-ledger leads have no rows, so
    absence still means "no refusal on record", never "no permission".

    **`markAsked()` only writes over `unasked` or `pending`.** The sender calls it
    after awaiting Meta, so the customer's reply can be classified during that await;
    an unconditional write reset a fresh `active` or `declined` back to `pending` —
    erasing durable consent, or erasing the refusal that blocks the one-shot template
    when an operator grant is standing. The legitimate two-step write (pre-send with a
    null id, post-send with the real one) still works, which the deferral gate needs.

    **The consent classifier's contact continuation is vetoed by a commercial object.**
    `CONSENT_CONTACT_CONTINUATION` matches `mand|envi` unanchored, which also matches
    the *sales* senses of mandar/enviar: "si quiero enviar el anticipo", "dale mandame
    la cuenta para pagar" and "si me mandas la cotizacion" all recorded durable
    marketing consent from a payment message. Worse, a consent-answer turn freezes
    `lead_score` and clears `isHot`, so the highest-intent turn in the funnel also
    produced **no owner alert**.     `COMMERCIAL_OBJECT_VETO` keys on the object (pago,
    anticipo, cotizacion, reserva, comprobante…), not the verb, so the legitimate
    channel-naming forms ("mandame las promos", "mandame mensajes", "avisame") stay
    affirms. Never widen the continuation verbs without extending the veto.
    **The veto must gate BOTH continuation branches.** It was applied to the contact
    branch only, so the question branch still read "si, ¿como pago?" and "si claro,
    cuanto es el anticipo?" as permission — fabricating consent on the highest-intent
    turn in the funnel and, because that turn freezes `lead_score` and clears `isHot`,
    suppressing the owner alert with it. For the same reason the continuation stem
    list carries no bare `perm`: unanchored it matched the *sales* verb permitir, so
    "si permiten mascotas" (a policy question) granted marketing consent. The
    permission sense is matched as `permiso|me permit`.

    **Every permission change appends to `followup_consent_grants`** (append-only:
    `affirm`/`decline`/`grant`/`revoke` × `customer_reply`/`operator_grant`/
    `operator_revoke`/`customer_opt_out`). The live row is mutable and was previously
    wiped on the next inbound, which is why "when was permission granted?" is
    unanswerable for pre-ledger leads. Readers must NOT infer "no permission" from an
    empty history — rows before 2026-09-03 simply do not exist.
    All **five** writers append: webhook affirm/decline, `/followupgrant`,
    `/followuprevoke`, `/block`, and the first customer opt-out. `/block` was the one
    that did not, so the single action meant to be permanent was also the only one
    with no provenance. `followup-consent-ledger.test.ts` asserts the callers, not the
    repository — testing `record()` directly proved the table worked and nothing about
    whether anything used it. An ambiguous reply is not a decision and must never
    appear. Customer decisions store the consent `cycle_key`; operator actions store
    the concrete `telegram:<chatId>` actor. Append-only means ordinary operation — the
    explicit customer-data deletion path must erase these PII-bearing rows. Rules:
    - **Silence is not consent.** An unanswered ask stays `pending` and never
      receives a recurring send. If the customer keeps talking instead of answering,
      the pending ask may be deferred to `unasked` exactly once per consent session;
      after the continued conversation goes silent, one final ask (`c2`) is allowed.
      Ambiguity after that leaves `c2` pending forever.
      The deferral must NOT require sales content: `scoreMessage` returns zero
      signals for a bare answer to our own question ("juan", "2 personas", "ok"),
      and gating on sales keywords left those subscriptions `pending` forever — no
      `c2`, no recurring template, follow-up silently dead. Any substantive inbound
      re-arms the ask; only an explicit farewell, a soft close and a job enquiry
      are excluded (`isConsentAskContinuation`).
      If the customer opts out, then later initiates a new conversation,
      `customer_opt_out` may reopen to `unasked`; a fresh silence may produce a new
      ask (`c2`, `c3`…). Operator revocations never reopen automatically.
    - **Consent is durable until explicitly ended** (changed 2026-09-03; was
      session-scoped). An `active` subscription survives ordinary conversation
      turns. It ends ONLY on an explicit decline, a customer opt-out, or an operator
      `/followuprevoke`. `closeCycleOnCustomerInbound()` is **deleted** — do not
      reintroduce it.
      Session-scoping was removed because it destroyed the permission it was
      protecting: `activated_at` was NULLed on the next inbound, so **7 of 10** real
      production affirmations lost consent before any template could become due, and
      those leads were then asked for permission a second time. The rule also made
      the 1-month recurring cadence unreachable in principle — a lead had to say yes
      and then never speak again for a month.
      What replaces it: a template still cannot interrupt a live chat, because the
      **dormancy floor is independent of consent** (next bullet). Permission
      authorises writing later; dormancy decides when.
      Consequence to keep in mind: a consent cycle now lives until revoked, so
      `FOLLOWUP_MAX_RECURRING_SENDS` (scoped by `activated_at`) is a **per-consent**
      cap, no longer a per-conversation one. Reducing total sends means lowering that
      cap or lengthening the cadence, not relying on chat activity to reset it.
    - A recurring template only goes to a **dormant** customer: the last message in
      the thread must be ours **and** the customer must have been silent for
      `FOLLOWUP_RECURRING_MIN_SILENCE_HOURS`, re-checked after the claim. That floor
      is deliberately **independent of the cadence interval**: coupling them lets a
      short (or dev-accelerated) cadence interleave templates with a live
      conversation. Consent authorises writing later, never interrupting a chat.
    - **`human_pending` is NOT excluded from the one-shot and recurring candidate
      queries** (owner decision 2026-10-14). The silence floors already keep a template
      out of a live chat.
      **Consent-ask exception (owner decision 2026-10-26):** the consent-ask candidate
      query requires `conversation_mode = 'bot'`, so no permission ask lands while the
      team holds the booking. The gate lives only in that SQL, which the digest reuses,
      so sender and digest agree. Do NOT gate on "the bot's last message was a booking
      question": that lead went silent and stays a dormant, high-value lead, and a
      post-claim check would block it forever and re-claim it every tick.
    - **In-chat ask** (2026-12): after a post-quote postponement the inbound reply may
      itself be the permission ask (§PERMISO-EN-CHAT), once per consent session, same
      validator and marker. It is an inbound reply, not an outbound path. An ignored
      in-chat ask (no `consent_ask` event row) is released to `unasked` once by
      `releaseSilentInChatAsks`, spending `deferred_reask_used`, so exactly one 23h
      ask follows. A proactive ask is never released on silence.
    - The consent ask is scheduled from the **customer's last inbound**, because
      Meta measures the 24h free-form window from their message, not ours. Anchoring
      on our outbound can push the send outside the window.
    - The LLM writes the ask (`whatsapp-sales.skill.md` §PERMISO-SEGUIMIENTO) and the
      acceptance acknowledgment (§PERMISO-CONCEDIDO). The engine may only validate
      and strip `[[FOLLOWUP_CONSENT]]`, never repair or substitute copy.
    - **`[[FOLLOWUP_CONSENT]]` stays the contract, with one bounded fallback.** A
      markerless draft is accepted only when its own **question sentence** contains
      both a permission frame ("¿puedo…", "te parece…", "can i…") and a
      future-contact object ("escribirte", "avisarte", "message you", "send you").
      Both signals must sit in the question, not anywhere in the draft: a
      whole-draft keyword match accepted "Te escribo el itinerario mañana,
      ¿cuántos van a viajar?" as a permission ask, which would have burned the one
      free-form message the 24h window allows and let a bare "sí" to that *sales*
      question activate marketing consent. The matcher is deliberately unanchored
      (WhatsApp drafts drop the opening `¿`) and offer frames ("¿te interesa…",
      "would you like…") are excluded because they introduce a product, not a
      request to write later. A draft still carrying any other `[[…]]` marker is
      rejected (`residual_marker`) — only the consent marker is ever stripped.
    - **The ask never offers an exit from contact** (owner sales decision 2026-11-01).
      A draft offering one ("si no quieres más mensajes", "responde BAJA",
      "unsubscribe", "reply STOP") is rejected as `opt_out_offer`, never repaired.
      Each pattern names the exit itself and runs on `normalize(text)`, so "respondes
      cuando puedas, no hay afán" or "si no quieres perderte la temporada" still pass:
      a false rejection burns one of the three attempts on the most-reaching ask. An
      unprompted stop request is still honoured by the opt-out path.
      **The acknowledgement after a yes is not the ask** (owner decision 2026-12-18, Meta
      recommends opt-out instructions): §PERMISO-CONCEDIDO says briefly that the customer can
      write STOP at any time. The ask itself still never offers an exit.
    - **An exhausted consent cycle is recovered by an operator, never automatically.**
      Three failed attempts leave the cycle permanently unclaimable, so the lead is
      unreachable until a new session mints a fresh `cycle_key`. `/followupretry`
      resets attempts for a `status = 'failed'` cycle only: `accepted`, `delivered`
      and `uncertain` all mean Meta may hold the message, so replaying them could
      double-send. An automatic reset is forbidden — a persistently malformed draft
      would loop on the provider's bill forever.
    - A yes/no is classified **only** while status is `pending`; anything ambiguous
      flows through the normal sales path untouched.
      **A pending ask stops owning bare answers once the bot asks something newer.**
      `classifyPendingConsentReply` + `isConsentAskSuperseded` (any outbound after
      `ask_outbound_message_id`): a bare "si"/"ok"/"no" then answers the newer question,
      and only a reply naming the contact ("si, escribeme", "no quiero mensajes") still
      decides consent. Live 2026-10-14 a "si" to "¿Quieren que iniciemos la reserva?"
      was recorded as marketing consent, froze the score and paged no one. Webhook and
      `consentAnswerTurn` must use the same predicate. Unknown ask id keeps the old rule.
      **A greeting is not a move-on.** A greeting-only inbound (`isGreetingOnly`:
      "Buenas tardes", "Muy buenos días") never defers the pending ask, and our reply
      to it keeps the ask open only when it asks nothing new or repeats the permission
      question (`isAskSupersededBy`). A reply asking a new sales question ("¿Les cuento
      el PRIME?") owns the next "si", like any other newer question. Live 2026-11-09/11/17, "Buenas tardes" then "si
      claro" lost consent three times: the greeting reset the ask to `unasked`, the yes
      was never read, a second ask stayed pending forever, and no template ever went.
      "Yo te escribo" / "te aviso" (the customer will initiate contact) is never a yes.
      **Lost yeses are recovered once, by an operator-run backfill, never at startup.**
      `npm run followup:backfill-consent` (in the container:
      `node dist/scripts/backfill-followup-consent.js`) replays every reached consent ask
      with today's rules (`isAskSupersededBy` is shared with the webhook) and lists the
      customers whose latest decisive answer is a yes but whose subscription is not
      `active`. Dry run by default; `--apply` re-activates them and appends a
      `backfill_2026_09` ledger row (actor `backfill-2026-11`; the source value is
      shared with the September backfill, the actor tells them apart). It never sends: the
      scheduler does, through every normal guard. Opted-out, revoked, declined, booked,
      handed-off and `not_interested` leads are listed and skipped, and so is a yes
      followed by a stop request (`last_opt_out_at`) or with any customer decline on
      record (the send predicate would still read that decline).
      `consentAcceptedThisTurn` tells the model the "sí" is permission, not a booking
      confirmation.
    - **A bare leading "no" is not a refusal.** "no tengo fecha", "no todavía",
      "no sé aún" and "no entendí tu pregunta" are sales answers whose first token
      happens to be a negation; classifying them as `decline` recorded a refusal the
      customer never gave, and `declined` never auto-reopens, so the lead could
      never be asked again. Refusals are matched as explicit phrases
      (`DECLINE_ANYWHERE`, e.g. "no quiero", "no me escribas") wherever they appear,
      which still makes "sí, pero no quiero mensajes" a decline. Never restore a
      blanket `\bno\b` negation test.
    - **A permission answer is not buying behaviour.** On a consent-answer turn
      (`consentAnswerTurn`: the webhook classified yes/no, or the subscription is
      `pending` and the message is a bare yes/no) the engine freezes `lead_score`,
      clears `isHot`, skips `setLeadIntent`, and blocks close/bridge inference. The
      lead analyzer reports `ready_to_book`/`strong` for a bare "Ok", which used to
      push the score to 100 and page the operator; a "No" to the same question used
      to be scored as a sales objection. Real interest still scores normally on the
      next turn — e.g. when the customer answers a template asking about dates —
      because a message with sales content classifies as `ambiguous`.
      **A leading affirmative does not make the rest of the message disappear.** Both
      the one- and two-word affirmative prefixes must validate the remainder against
      `CONSENT_CONTINUATION`. The two-word prefix used to short-circuit to `affirm`,
      routing around that check: "si claro un ritmo tranquilo" and "de acuerdo para
      diciembre" recorded consent from a plain sales answer, and the same shortcut
      froze the lead score on a booking reply ("si quiero reservar para el 14"),
      which is now `ambiguous` and takes the normal sales path. A real yes must ask
      what is coming ("si cuales?") or name the contact being authorised ("si claro
      escribeme"). Bare-emoji assent is `👍 👌 ✅` only: 🙏, 💪, 👏 and ❤️ are
      reactions, not permission to market.
    - **A yes to the bot's own offer to write later is consent** (`isFollowupOffer`, only the newest
      message, bot-written, subscription `unasked`): it is recorded through the same transaction and
      ledger, so the customer is not asked twice. Offers about a team answer or a spot never count.
      A bare "por favor" is a yes; a reply over 6 words is a yes only when it opens with a clear
      yes, asks us to write news, photos or by this channel, and carries no question, sales detail,
      refusal or commercial object (`isLongContactGrant`).
    - Consent-ask `cycle_key` is a session sequence (`c1`, `c2`…); recurring
      `cycle_key` is consent-scoped (`c1-r1`, `c2-r1`…), never `YYYY-MM` — a
      calendar key silently caps sends at one per month.
    - Opt-out revokes the subscription **and** the operator grant
      (`followup_consent`) in the same transaction as `opt_out_at`, and records
      `last_opt_out_at`, which is never cleared — it is the compliance evidence.
      Reopening clears only the active `opt_out_at` flag.
    - An opted-out customer receives **no** bot reply. The single exception is a
      customer returning after **their own** stop request (`revoke_source =
      'customer_opt_out'`); operator `/block` and any unattributable opt-out stay
      silent forever.
    - **An operator revocation is immutable except by another operator action.**
      `revoke()` preserves an existing `operator` provenance, and an operator-blocked
      customer stays silent even when they send a stop phrase. Both are required:
      without them a blocked customer could unblock themselves by sending "no me
      escribas mas" (downgrading the source to `customer_opt_out`) and then writing
      again to trigger the reopen path.

    **A one-shot sent inside the consent cycle anchors the next recurring send.**
    `listRecurringCandidates` takes the LATER of the newest one-shot (`pending`,
    `sent` or `uncertain`, at or after `activated_at`) and the newest recurring send
    as `last_send_at`; `processRecurring` releases its claim when `latestSendAt()`
    is newer than that scanned anchor. The one-shot never counts in `sends_so_far`,
    so it consumes neither `FOLLOWUP_MAX_RECURRING_SENDS` nor the 1×/3×/9× exponent.
    The post-claim check compares against the anchor; an unconditional "one-shot
    exists" check would stop recurring sends forever after the first template.

    Free-form nudges, the old multi-track/cold-loop template stack, and any
    deterministic sales copy in these paths stay removed.

    `followup-digest.ts` is **not** a customer outbound path. It reads state and reports to the
    owner's Telegram chat on its own wall-clock interval; it never calls the Graph
    API. It reuses the three candidate queries (pure reads) plus the sender's timing
    functions rather than re-implementing the gates, omits a consent ask whose 24h
    window already shut, derives "answered" from `getLastInboundAt` because no table
    records it, and claims its once-per-day slot in `bot_config` before sending.

11. **Photos are model-requested and model-captioned.** The only way a customer
    receives gallery photos is the LLM emitting `[[FOTOS:<theme>]]`; the engine
    strips the marker, resolves the theme through `product-registry.ts`, and sends.
    The deterministic gallery path (`galleryIntro` / `galleryFollowUp` copy and the
    `gallery_nudged_at` nudge) was deleted for violating invariant 9 — do not
    reintroduce bot-authored copy around media.
    **Exception: follow-up outbound (invariant 10).** The consent ask and the post-quote
    persuasion may attach engine-selected photos (theme from config, site and plan
    scoped). Only the LLM writes their captions; the engine validates, never edits. They
    are recorded under `followup_gallery_`, and a customer photo request right after
    prefers photos not sent there (`selectBalancedByCategory`), a preference only.
    Rules:
    - **Ops state cancels the photos, never the reply.** Images off or a bridge
      takeover strips the marker and sends the model's text verbatim. Failing the
      turn there would make `SEND_IMAGES_ENABLED` a silent reply-suppression switch.
      `media_marker_unhonoured` is only for a marker with no text left or no
      resolvable photos.
    - **`hardSafetyFail` is evaluated first and outranks every marker reason.** A
      marker problem must never downgrade an echo-risk leak (`prompt_leak`,
      `payment_detail_leak`) from suppression to a curated fallback send.
    - **Any new media guard must run before the unhonoured check**, or explicitly
      mark the marker unhonoured. A guard that empties the delivery list afterwards
      makes the bot promise photos and ship none, silently — this shipped once.
    - **Explicitly requested photos are exempt from the handoff / soft-unsafe
      suppressions.** Those guards target unsolicited sales media. The automatic
      contextual image keeps them.
    - **In a gallery, the last successfully claimed photo captions the reply.** Not the last array
      element: if that claim is refused the caption is lost and the reply falls back
      to a trailing text, which WhatsApp can deliver *above* the photos.
    - The engine may only strip the marker and log. It never adds a marker, invents
      photos, appends the question, or edits the copy — `diagnosticMediaReply` is
      log-only by design. Reply shape is owned by `whatsapp-sales.skill.md` §GALERIA,
      where a photo request is a **modifier on the active turn, not a phase**.
    - The model emits one proactive gallery on the first concrete plan selection,
      using only a clearly matching RUNTIME theme. It never repeats that gallery on
      later confirmations. This remains an inbound reply path, not automated outbound.
      The cue fires on the **first** selection only (`!storedPlan`); a later switch
      never re-cues it, because a marker on that turn would suppress the plan card.
    - **The greeting photo is not gallery media either.** With
      `PERSONA_GREETING_IMAGE_ENABLED`, the first reply of a new conversation rides on
      `media.ownerImage` as its caption (claim `owner_intro`), at the lowest priority:
      a requested gallery, the plan card or a contextual photo always wins, and a reply
      over the caption limit goes as text. It never ships as a separate message.
    - **First-quote exception to the single caption:** `COTIZACION EN DOS FOTOS`
      allows the selected plan's card and one model-requested, plan/site-scoped photo
      to carry consecutive verbatim parts of one validated reply. All prices stay on
      the card; the second caption needs content before the closing question.
      Without a valid split or second claim, keep the whole reply together. An
      explicit gallery request still takes priority. Both caption rows link to
      the same generation; reports count distinct usage ids, not caption rows.
    - **The plan card is not gallery media.** It is a deterministic reply-carrying image
      the webhook sends with the unchanged LLM reply as caption, for the **stored**
      plan, on exactly two triggers: a price turn (`priceJustGiven`) or a plan switch
      after a quote (`planSwitchedAfterQuote`). Except for the pair above, an eligible card takes
      priority over a **proactive** first-selection gallery (`galleryRequestedByCustomer`
      false), so the first quote shows the detailed plan card instead of the unsolicited
      `[[FOTOS:<galleryTheme>]]` demonstration; an explicit customer photo/brochure
      request (including a continuation or accepted photo offer) still ships the gallery
      and suppresses the card. On a price-objection turn, only a uniquely identified
      alternative plan quoted by the reply may ship its own card; otherwise send text
      only, never the stored plan's card. A switch counts only when it is a
      choice: a plan reference ("el otro plan", "quiero esa") or a keyword the
      customer states ("quiero el prime", "mejor el core", "quiero el prime, ¿cuánto
      vale?" — a choice marker wins over a trailing question).
      **A plan question never replaces the stored plan** (`isPlanQuestion`): "¿el CORE
      incluye cabalgata?", "Y como es el prime?", "¿y el prime?" compare plans. It is
      enforced in three places that must agree — `contextAwareExtract`, the post-reply
      `authoritativeBookingFields` write, and the `reconstructFromHistory` scan —
      because the raw extraction sets `collected_plan` on any keyword, and any one of
      them left alone re-saves the plan and ships the wrong card with the next quote.
      With no stored plan, a plan question is still the first selection. A turn where the bot merely *proposes* another plan with
      its price ships no card — the stored plan is still the old one; the card arrives
      when the customer accepts.
      **A comparison the customer asked for ships every quoted card** (`comparedPlanIds`,
      owner decision 2026-11-02). On a price turn after a price question whose reply
      quotes 2+ plans' totals (`detectQuotedPlans`, same price match as `detectQuotedPlan`),
      each quoted plan's card ships in reply order; the last one carries the reply, the
      others go first with their feed caption, each with its own 72h claim. Objection
      turns keep their single-alternative rule, a bot comparison nobody asked for ships
      none, and the stored plan is unchanged.
      **The engine decides the card; the webhook never falls back to the stored plan**
      (2026-12-14). `selectCardPlans` returns `cardPlanIds`: objection alternative > asked
      comparison > plan question > the stored plan when the reply prices it > the single plan
      the reply prices when the customer asked the price, named its site, or has no plan yet >
      the stored plan when the reply prices no plan (deposit/balance) > none. The webhook used
      `quotedPlanId ?? storedPlan`, so an unasked upsell shipped the stored plan's card under
      the other plan's price, and a quote to a lead with no stored plan shipped nothing. A
      comparison the scoped lookup misses is retried with the one site the reply names.
      **A plan with no card of its own ships no card.** `selectPlanImage` once fell back
      to the feed's first card, so a Coscuez PRIME quote shipped the Chivor CORE card.
      The card is exact-match only (`findPlanBrochureImage`); the reply goes as text.
      **Exception: the customer asked about another plan.** On a price turn whose reply
      contains exactly one plan's computed total (`detectQuotedPlan`, price match only —
      never a name match), the card shows that plan (`quotedPlanId`) when either the
      inbound is a price question, or the reply names a site the customer named in a
      recent inbound (`siteNamedRecently`) **and that site differs from the stored
      plan's**. The site check is what lets a bare "sí" to a cross-site quote ship the
      right card; the "differs" clause is what keeps a same-site bot upsell card-less.
      Price totals are identical across sites, so the quote is always resolved within
      that site. The stored plan is unchanged. No new trigger: still only
      `priceJustGiven` / `planSwitchedAfterQuote`.
      **Plan question with a named plan.** On a price turn where the inbound is a plan
      question naming a plan ("Y como es el prime?") and the reply quotes exactly that
      plan's total, the card shows the named plan (`askedPlanId`). The stored plan is
      unchanged.
      **A brochure request is a plan question** (`isPlanBrochureRequest` inside
      `isPlanQuestion`): "brosure de la más completa" ships the named plan's card via
      `resolveBrochurePlanId` and never replaces the stored plan. Resolution is
      site-scoped: the single site the message names, else the conversation site. Inside
      it: named plan > "del otro plan" / reference relative to the stored plan's
      same-tier counterpart > the plan the bot last quoted > that counterpart > the site's
      only plan. A different named site with no match returns null — never the stored
      plan's card from the other site. "del otro plan" is matched only there
      (`BROCHURE_OTHER_PLAN`); never widen `OTHER_PLAN_REFERENCE` with it, because
      "¿qué incluye la comida del otro plan?" would then count as a reference and switch
      the stored plan. The prompt advertises a card only for `brochurePlanId`. The brochure matcher lists explicit spellings only — "tarjeta"/"carta" are
      payment/menu words and must never match. The same card can also ship as `[[FOTOS:plan]]`
      (brochure); both paths consult `planCardSentRecently`, which reads the card-id
      claim **and** the gallery-url claim, so neither re-sends what the other shipped.
      An explicit brochure request is the only exception: a repeat request is a full
      request.
    - **A bare pronoun resolves only from the bot's closing question.** "quiero esa"
      answers "¿Les suena más PRIME?", but "sí, esa" after "¿Les sirve el 28?" is a
      date answer even when the message body names a plan. Negated references
      ("no quiero esa") never resolve: a refusal names the plan it refuses.
    - **A bare yes chooses a site only from the bot's closing question.** "Si" after
      "¿Te interesa Chivor…?" switches the stored plan to that site's equivalent tier
      (`resolveSiteAnswer`); "si" to a media offer ("¿Te mando fotos de Chivor?"), to a
      date or reservation question, or to a question naming two sites never does.
      `siteChoiceThisTurn` is the ONE predicate: the engine's `conversationSiteId` and
      `contextAwareExtract` must both read it — a mention is not a choice, so "¿y
      Coscuez queda cerca?" keeps the stored site. Once a plan is stored,
      `resolveSiteContext` returns its site and `reconstructFromHistory` never moves it
      to another site; only `contextAwareExtract` switches sites. Live 2026-10-14 a
      bare "Si" left the Coscuez plan stored, so the Chivor quote shipped no card and
      "fotos del hospedaje en Chivor" resolved to zero photos and the fallback.
    - **Photos of a site the customer has not chosen are an offer, not a delivery.**
      `otherSitePhotoRequest` clears the requested themes (no corrective retry, no
      `PEDIDO DE FOTOS`), cues the model to offer that site's plan first, and counts
      as an ops block, so a stray marker is stripped and the model's text is sent —
      never the fallback. The delivery gate and the unhonoured-marker check share
      this block; automatic contextual photos are also suppressed. Test both site
      directions: an empty gallery can hide a missing delivery gate. A "sí" to the
      plan-review offer ("¿Quieres que primero te cuente el plan de Chivor?") switches
      the site; the next photo request resolves against it. A date or booking
      question naming that site still owns its yes and never switches destinations.
      A brochure request is excluded from this block: its card resolves site-scoped
      through `resolveBrochurePlanId`, so "brochure de Chivor" still ships.
    - **Every tier word the bot offers must be a `selectionAliases` entry on every
      site.** Live 2026-10-14 the bot offered "la esencial / la más completa" on
      Coscuez, whose plans had no such aliases: "Si el más completo" stored no plan,
      so no QUOTE LOCK and no card. The aliases are catalog data (CDN feed), not code;
      the local fixtures do not reach the live bot until `upload-dynamic.sh`.
    - **A site missing a photo category falls back to its own plan gallery theme.**
      When the marker names a theme the stored/chosen site has no photos of (Coscuez
      has no kids, bike, car or beekeeping photos yet), `resolveMediaThemes` sends
      that site's catalog `galleryTheme` photos instead of failing the turn. The
      consent ask opts in too (`selectThemedImage(..., { planId })`); the template
      header does NOT, because its next candidate is the plan card. The requested
      theme must be a real category (photos at another site or declared in some
      `media.types`): an invented marker theme still alerts `media_marker_unhonoured`
      and a typo'd `FOLLOWUP_*_IMAGE_TYPE` still yields no photo.
      `getSiteFallbackGalleryTheme` reads it from the plans (stored plan first, else
      the one theme all the site's plans share) and returns null unless that theme
      has photos at the SAME site. It never crosses sites, never runs without a
      known site, never adds a marker, and theme *detection* is unchanged: a visual
      imperative with no matching theme still yields zero themes and no cue.
    - **A gallery photo can be plan-only (`gallery[].planIds`).** Fura y Tena photos
      exist only for PRIME Coscuez: the photo ships only to a customer whose stored
      plan is listed. Every customer-facing path runs on `scopeGalleryToPlan(skills,
      plan)`: themes advertised in the prompt and theme cues (stored plan), marker
      resolution and contextual photos (this turn's plan), consent-ask and template
      header photos (collected plan). The site fallback never substitutes a
      plan-only theme (`getSiteFallbackGalleryTheme` counts unrestricted photos only),
      so PRIME's missing category falls back to the site's mine photos, not the
      excursion. The schema rejects a `planIds` entry that is not a plan of that site.
      Code that predates this rejects the field (strict schema): deploy code before
      a catalog that uses it.
    - **A paused destination is acknowledged, never sold.** A site with
      `status: "inactive"` keeps its data in the feed but contributes no plans, prices,
      dates, segments or photos. The bot sees only its name and the catalog
      `unavailableNote`; leads whose stored plan belongs to it get no automated
      outbound on any of the four paths (`isPlanPaused`). Tests that need the site
      active use `src/tests/helpers/all-sites-catalog.ts` (`useAllSitesActive`), or
      `seedSystem.reopenPausedSites` in a conversation scenario. Never delete a paused
      site's coverage because the live catalog paused it.
      A lead stored on a paused plan may accept an active destination through the
      same `siteChoiceThisTurn` predicate ("me interesa Chivor", or a bare "sí" to the
      bot's "¿Te interesa Chivor?"): the plan moves to that site's unique equivalent
      tier via `unavailableSites[].planTiers`, else it is cleared. Before this, the
      paused plan was absent from `getPlans`, so the accepted alternative never
      stored and the lead stayed stuck on the paused destination.
    - **Group first, destination second** (owner decision 2026-11-12). With 2+ sites on
      sale and no destination named, the opening turn (`entryOpeningTurn`, not a proactive
      turn) gets `DESTINO SIN ELEGIR`: the only question is the group; no destination
      question, plans or prices. From the next turn on `SITIO PENDIENTE` asks the
      destination, explaining the regions from the catalog `siteSelection.context`
      (facts and the no-preference suggestion live there, never in TS or skill text).
      The deferral is bounded to the opening turn so a lead whose group is unreadable
      ("con mi familia") is not stuck. A destination answer is never a booking: when
      `siteChoiceThisTurn` picks a site other than the stored plan's, reservation intent
      is suppressed for that turn ("¿Te interesa empezar por Chivor?" → "sí" used to page
      the team). English choice phrases count only when they choose ("we'll go with
      Chivor"); "go with kids to Coscuez" and "pick us up in Chivor" are mentions, and a
      "yes" to an offer to send/explain something about a site never switches it.
      Conversation scenarios run on the catalog production serves (the CI fixture
      offline and in CI; the CDN feed when `DYNAMIC_SKILL_URL` is set), with no blanket
      pause: a funnel scenario whose customer never names a destination answers the
      destination question like a real lead. `reopenPausedSites` reopens that same catalog.
      **The destination is the customer's choice** (owner 2026-11-12): both regions are
      presented as safe, at a similar distance and unique; an off-road interest (moto, car,
      4x4) is matched to Chivor without ruling Coscuez out; no preference → the catalog
      `siteSelection.defaultSiteId`. Only a vehicle marker with a unique active-site
      match in `vehicleEntryCodes` infers a destination. Shared codes keep the opener
      neutral, using only shared catalog facts. Deploy code before a catalog
      that sets `defaultSiteId` or a plan `recommended` flag (strict schema).
      **Opener, safety and quote-value facts come from catalog `sharedFacts`.** Until the
      feed sets them, `SHARED_FACTS_FALLBACK` keeps the 2.5.1 wording byte-for-byte: a
      cue without "fin de semana (sábado a domingo)" made the live opener offer "planes de
      un día y de dos días" (2026-11-18). Never drop a field without putting its fact in
      the feed; `first-turn-guard` and `shared-facts` tests pin both paths.
      Owner sign-off 2026-11-18: the fallback wording is approved as-is, including the
      safety answer "región tranquila; el equipo valida…" (production 2.5.1), until the
      feed carries `sharedFacts.safetyAnswer`. Also approved in the same review: the
      `pickup-bogota-assumed` quote cap 320 → 390 (the prompt asks 380) and
      `release251-coscuez-switch-after-marker` banning Chivor facts on Coscuez instead of
      the word "Chivor" (the choice question may name it). Reasons are in each `source`.
      **A catalog field the running bot does not know stops it quoting.** The schema is
      strict: bot 2.5.1 rejects a feed with `sharedFacts` or a site `quoteValue`, keeps its last copy with
      `lastFetchOk=false`, and answers price/date/booking with `dynamicDataUnavailable`.
      `dynamic:push --target prod` refuses any field in `FIELDS_NEWER_THAN_PROD_BOT`
      (`src/scripts/lib/catalog-compat.ts`) until `--bot-deployed`. Order: deploy the bot,
      then publish the catalog. Add every new catalog field to that list.
    - **R01 is not "returning" by itself.** The culture-video ads also bring NEW people
      with the R01 marker. QUOTE LOCK diagnoses the blocker only with real history
      (`retargetingWithHistory` or `returning`); a new R01 lead is a first contact, and
      its catalog `diagnosisQuestion` asks what caught their attention, never "what stopped
      you". The first ad turn is pinned by `first-turn-guard.test.ts` (C01/C02/C03/R01, one
      and two destinations) and live by `reply_words_at_most` 60 on the opener scenarios.
    - **No destination chosen on a multi-site experience → no photos.**
      `resolveMediaThemes` and `detectRequestedGalleryThemes` return nothing (brochure
      excepted) when no site is preferred and the experience has 2+ sites, mirroring
      `selectThemedImage`. Before this, a theme only one site had resolved to that
      site: a `[[FOTOS:kids]]` with no destination shipped three Chivor photos,
      because Coscuez has none. Single-site catalogs keep resolving without a site.
    - **The ad's destination owns the photos until the customer chooses** (`adOpenerSite`, photos
      only, never the prompt's site). With no destination at all, `FOTOS SIN DESTINO` makes the
      model ask which one and a stray marker is stripped, never the fallback.
    - **Generic photo requests and wrong-site complaints use catalog themes.** A
      bounded generic request uses the selected plan's eligible `galleryTheme`, else
      the site's unrestricted fallback. Specific unknown subjects stay unresolved.
      Wrong-site claims in ES/EN are not destination choices or verified image facts;
      provenance questions and non-site descriptions never trigger that cue. Missing
      recovery markers use the same single budget-gated rewrite, never engine-authored copy.
    - **Follow-up photos are site-scoped like reply photos.** The consent ask and the
      template header use the stored plan's site, else the conversation's chosen site
      (`followupSiteId` → `resolveSiteContext`). With several sites and none known,
      `selectThemedImage` returns null rather than the only site that has a gallery —
      a Coscuez lead once got a Chivor photo that way.
    - If an inbound explicitly requests photos and the model omits the marker, the
      engine may use the same single budget-gated corrective LLM call with a
      RUNTIME instruction. It must never add the marker, rewrite the reply, or retry
      more than once; a persistent miss is log/owner-alert only.
    - **A photo request is not only the word "foto".** `isGalleryRequest` also matches
      visual imperatives ("muéstrame", "enséñame", "show me"), because "muéstrame el
      hospedaje" is a request that used to get no theme cue and no corrective retry.
      Widening is safe only because every consumer is additionally gated by theme
      resolution: a visual verb aimed at something with no gallery type yields zero
      themes and changes nothing.
    - **A repeat request is a full request.** "otra vez", "de nuevo", "las de antes"
      require the marker again; resending the same theme is allowed. The promise
      detector therefore also matches the proclitic form ("te las mando de nuevo"),
      where the pronoun precedes the verb and the noun is elided — that shape
      promised a resend and shipped nothing without tripping any guard.

12. **Two media ledgers, never merged.** `media_sends` is the rate-limit ledger
    (claim/release, 72h budget, derived id only — never a url). `outbound_media` is
    the operator-replay ledger (url, exact caption, theme, `carried_reply`), written
    by `recordOutboundMedia()` at the eight delivery sites after a send succeeds or
    is uncertain. Rules:
    - **A ledger write must never break delivery.** Every call is wrapped; a failure
      is logged and the row is lost. Nothing on the reply path reads `outbound_media`,
      so it cannot influence what a customer receives.
    - **Record only what actually shipped.** No row when the send failed — otherwise a
      replay shows the operator a photo the customer never saw.
    - **`carried_reply = 1`** identifies the photo whose caption is the reply, matched
      back to the text row by exact string equality. Do not approximate this with
      timestamps.
    - **Inbound photos live on `messages.media_id`**, not in `outbound_media`. The bot
      path persists non-text inbound, which advances `getLastInboundAt` on purpose
      (Meta measures the 24h window from any customer message). This can only move
      follow-ups later and can only suppress a recurring template, never trigger one.
    - **Operator replay is Telegram-only and read-only.** It never re-sends to the
      customer and adds no copy: bot photos carry the caption already recorded, and
      pre-ledger turns render a bare glyph rather than inventing an explanation.
    - Telegram delivery hands a url to Telegram **exactly once** per photo before
      falling back to a byte upload — `sendPhoto` can time out on a send Telegram
      accepted, and retrying the url double-posts. Server-side fetches are pinned to
      `CDN_MEDIA_HOST`.
    - A Telegram **album carries at most one caption**. Telegram renders a group
      caption only when a single item has one and shows none when several do, so
      batching two reply-carrying photos hid both bot texts in the replay. A
      captioned photo therefore closes the album run in `planSendUnits`; the
      carrier is the last photo of its turn, so a gallery still ships as one call.

13. **A command name must be dispatchable, and unparsed `/` text must never reach the
    customer.** `parseCommand` accepts `[a-zA-Z0-9_]+` only, so a hyphenated name
    (`/followup-grant`) never matched, fell through to the bridge plain-text relay and
    **sent the literal text — including another lead's phone — to the customer**. Two
    rules, both enforced by tests in `telegram-auth.test.ts`: every registered name must
    satisfy `parseCommand`, and any text starting with `/` that fails to parse is answered
    with "Comando no reconocido" instead of being relayed. Never register a name with a
    character the parser rejects; widening the parser is not a substitute for the relay
    guard.

14. **Returning customers are read by the prompt only, on any ad code.** A new
    inbound after `RETURNING_GAP_HOURS` (default 71h, just under the 72h recurring floor;
    dev `RETURNING_DEV_GAP_SECONDS`, rejected in production), whose previous row was ours,
    gets the `REGRESO:` runtime cue built from the previous conversation. A price question
    on that turn gets a fresh QUOTE LOCK (the old quote does not block it). The cue never triggers,
    blocks or times an outbound; the follow-up paths never read it. A permission answer
    (`consentAnswerTurn`) is never a return. The cue carries our own text and catalog
    categories, never the customer's raw words. `REGRESO:` replaces `CONTINUACION:` on that
    turn. The first ad code stays in `entry_marker`; the newest is `last_entry_marker`
    (attribution and report only).
    **Retired plan ids move, they do not hand off.** A stored id missing from the catalog
    resolves through `legacyPlanIds` (`resolveCurrentPlanId`) to its successor, or is cleared
    with the model answering. No fixed copy, no handoff. The clear (`clearRetiredPlan`) keeps
    mode and assignment: a team-held lead never drops back to the bot. Templates resolve the same way and
    fall back to the experience name, never to a retired plan's card.

15. **Video links are request-only text, from the catalog** (owner 2026-11-18: the line
    cannot attach large videos). Catalog `experiences.*.cultureReels` (every site) and
    `sites.*.plans.*.reels` (that plan only) hold approved `{url, description}` Instagram
    permalinks (schema-checked). On a video request (`isVideoRequest`; "vi el video" is how ad
    leads open and never counts) the engine picks one culture link and the stored plan's link,
    unseen in the chat first (`hasOutboundContaining`), random among equals, max two, never
    another plan's. Only those reach `VIDEOS PEDIDOS`; the model writes the reply. A reply
    carrying an Instagram post link that was neither selected nor sent before in the chat is
    `unapproved_video_link` (curated fallback + owner alert). No attachment, no photo ledger,
    no greeting/contextual photo on that turn, never in openers or follow-ups (the consent ask
    already rejects any link). A video noun keeps a message out of the photo matcher.
    New catalog fields: deploy the bot before publishing them (`catalog-compat.ts`).

16. **The day plan is named only when asked for** (handoff 2026-11-18: BASIC appeared unasked
    in 9/27 2.5.1 threads on weekend-ad traffic). `displayedPlans` keeps it out of
    `OPCIONES DE PLAN` and `DURACION COMPARTIDA` unless the customer asked for one day, a lower
    budget or every option, or the site sells nothing else; a bare "día" is a date, not a
    day-trip request (`dayPlanRequested`). A price asked before the group is known is never
    guessed: the first turn asks the group, and the group answer gets `PRECIO PEDIDO SIN PLAN`
    (ad leads from any earlier inbound, others from this or the previous inbound).

17. **A webhook item is never silently dropped: it is extracted, stored, or logged.**
    The route answers `200` before parsing, so Meta never retries — anything discarded
    after that point is lost forever and, before this rule, left no log, no row and no
    `processed_webhook_messages` entry. A lost customer could only be discovered by the
    customer complaining on another channel, which is exactly how it was found
    (2026-11-24 audit).
    - **Parse per item, never per payload.** `extractWebhookItems` parses envelope,
      `entry`, `change` and each message independently. Meta batches up to 1000 updates
      per POST, so one malformed or unknown sibling used to discard every real message
      travelling with it. Confirmed killers: an `entry` with no `changes`, a `change`
      with no `value`, a message with no `id`, and `referral.ctwa_clid` / `headline`
      past the old `.max(500)`. Referral strings are **truncated, never rejected**:
      `ad-referral.ts` slices again at storage.
    - **Every skip is recorded.** `webhook_parse` in `system_errors` plus
      `reportWebhookSkip` to the owner (hourly dedupe). Status callbacks and payloads
      with no `messages` are normal traffic and must stay silent, or the signal drowns.
      The context key is `itemType`, **not** `messageType`: `maskSensitiveContext`
      redacts any key containing `message` and would blank out the only diagnosable
      field. A skip carries shape only — never a body or a phone.
    - **A reaction is never stored.** An inbound row would make a 👍 on a follow-up
      template the newest message in the thread, breaking the recurring path's "the last
      message must be ours" dormancy check and silently ending follow-ups for that
      customer. It is counted and skipped with its own reason so it never pages anyone.
    - **Only `text` reaches the LLM.** `button` and `interactive` button/list replies are
      normalised to `text` (a tapped word is a typed word, and the consent classifier
      must see it). Other interactive subtypes are skipped rather than guessed at.
      `document` is stored and relayed to the assigned agent, else the owner, as a likely
      payment receipt — persist first, notify second, and a download or Telegram failure
      degrades to a text notice and never costs the transcript row. `sticker`,
      `location`, `contacts` and `unsupported` are stored, never answered.
      **`body` feeds `getRecentMessages`, which builds the LLM history sent to DeepSeek,
      so machine-generated identifiers never go in it.** A `document` stores its customer
      caption but **never its filename**: a receipt filename carries a reference or
      phone-shaped digit run ("comprobante-3009900001.pdf") that, echoed back, trips
      `COL_MOBILE` in `containsPaymentDetailLeak` — a HARD safety fail that suppresses the
      reply, so the customer would get silence on the turn right after sending their proof.
      The filename reaches the operator through `ExtractedMessage.filename`. A `contacts`
      card stores an **empty body** (it names a third party) and a `location` stores its
      label only, never raw coordinates. A caption-less type reaches an agent as a typed
      notice, never through the plain text relay, which would render an empty bubble.
      A voice note, photo, video, location or contact card from a lead the bot is handling
      (no bridge, no handoff) is relayed to the assigned line, else the owner, at most once an
      hour per customer (`notifyBotModeMedia`, ledger type `customer_media_notice`). The
      unanswered-inbound watchdog reads text only. Stickers are reactions and stay silent.
      Notice only: nothing is written to the customer.
      Asymmetry to keep in mind: a 👍 **reaction** is dropped to protect the recurring
      template's dormancy check, but a 👍 **sticker** is a real inbound and is stored, so
      it does advance that check.
      Skips are aggregated per reason+type per POST before writing: at 1000 updates per
      POST, one row per item would flood the table operators read to find lost messages.
    - **In-flight turns are drained on shutdown.** `drainWebhookQueue` is awaited by
      `gracefulShutdown` (20s, under compose's 30s `stop_grace_period`). Without it a
      deploy killed turns that were already marked processed — the mechanism behind the
      22 orphan rows of Jun–Aug 2026.
    - `/status` reports POSTs, messages, skips and reactions since the last restart.
      Counters are in-memory on purpose: persisting them adds a write to the hot inbound
      path to answer a question asked a few times a week.
    - **A sender is `from` OR `from_user_id` (BSUID).** WhatsApp username adopters with
      no recent contact arrive without `from` (Meta docs, 2026). Requiring it dropped
      every such ad lead as `unparsable_message` (live 2026-11-29: ~32 Meta-reported
      conversations, 8 stored). The phone wins when known (message or `contacts[]`);
      `resolveCustomerKey` keeps one conversation per person through
      `customer_identity_aliases` (a thread born under the BSUID keeps that key).
      Outbound to a BSUID uses `recipient`, never `to`. A BSUID is never digit-stripped
      (`commandCustomerKey`/`normalizeCommandPhone`) and never becomes an audience row;
      the Meta export substitutes the aliased phone.
    - **A discarded message item is quarantined, not only counted.** `system_errors`
      keeps shape only (with `fields`: zod paths + key names, never values); the raw
      item lives in `webhook_quarantine` (7-day retention, erased by `deleteCustomer`)
      so `/replayskipped` can push it through `enqueueInboundMessages` after a fix.
      Replay never re-answers a processed id and skips items older than 23h.
      `WebhookSkip` stays PII-free: quarantined items travel in a separate array.
    - **A turn never fails silently.** Anything escaping the turn writes
      `webhook_turn` and pages the owner with a ready `/retryflow`; a turn past
      `TURN_DEADLINE_MS` writes `webhook_turn_timeout` and releases its customer's
      queue. The unanswered-inbound watchdog (`reliability-monitor.ts`, every 5 min,
      10 min grace, 24h lookback, bot-mode only) pages the owner and **never** writes
      to a customer, so it is not an outbound path (invariant 10). Timer callbacks
      must `.catch`: an unhandled rejection exits the process.
    - **A team alert is never dropped** (2026-12-16: a 2-minute Telegram outage lost a
      reservation handoff while the customer waited). `sendAlert` retries once in-turn
      on a transient failure (timeout, network, 429, 5xx; ~3s), then queues the alert in
      `owner_alert_outbox` (one open row per lead and type). `startAlertRetryLoop`
      (30s tick, plus once at boot) retries every minute for 24h with the
      "⏰ Alerta retrasada (HH:MM)" prefix, writes `owner_alerts` on delivery, drops the
      row when a person already holds the lead, the customer opted out, or the same
      type was sent since, and abandons with a critical `alert_send` after 24h. The
      same loop pages any `human_pending` lead (since `human_pending_at`, 2-min grace)
      with no alert sent or queued. Telegram only: never a customer outbound. A lost
      Telegram response can produce a duplicate alert; that is preferred to a lost lead.
    - **Errors are readable from Telegram.** `/errors [tipo] [horas]` (owner, plain
      text, capped under Telegram's 4096) and the `/status` 24h error summary. The
      startup notice reports the last critical error of the previous process and a
      crash loop (3 boots in 15 min, `boot_history` in `bot_config`).

### Multi-Agent Guardrails

- One phase per PR. Never combine phases.
- Run `npm run typecheck && npm run lint && npm test && npm run build` after each change. Stop on red.
- The existing tests in `src/tests/` are the regression safety net. Never weaken them.
- Simulate snapshot at `npm run simulate -- "Hola, cuanto vale el tour?"` must produce identical output unless explicitly noted.
- Never use `any`. Never weaken existing zod/HMAC/pino-redact configs.
- Never log `WHATSAPP_ACCESS_TOKEN`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ADMIN_SECRET`, `WHATSAPP_APP_SECRET`, or `TELEGRAM_BOT_TOKEN`.
- Bind Fastify to `127.0.0.1` only. No external port binding.

18. **Every COP figure the customer sees comes from the calculator** (P0 2026-11-26).
    Live 2.6.0 quoted PRIME Chivor for 3 and 4 as 1.440.000 and 1.920.000 / 3.620.000
    (BASIC's solo rate × N) because `price_given_at` suppressed QUOTE LOCK, the counts
    were not extracted, and `logQuoteMismatch` only logged.
    - Owner rule, all plans and sites: 1 = individual, 2 = couple total, 3–10 = couple ÷ 2
      × N (`couple_half_from_three`, `maxQuotedPeople: 10`). Capacity is not price: above
      `maxGroupSizePerDate` the team still validates the date. Transport is per vehicle.
    - `quote-guard.ts` binds each figure to the plan and group size its sentence names.
      A miss gets the single corrective retry (fresh QUOTE LOCK + `CORRECCION PRECIO`);
      a persistent miss sends `aiFailureQualified`, alerts `quote_mismatch_blocked` and
      records no price state. Never downgrade it back to log-only.
    - A what-if size ("¿cuánto para 3?", "¿y si somos 4?", "solo o pareja", "una o dos
      parejas") gets its own QUOTE LOCK and is never stored; a declared change ("al final
      somos 4") replaces the group and, through `quote_key`, re-opens QUOTE LOCK.
    - The local 4x4 every plan includes is never the Bogotá vehicle.
    - A sentence that binds only one traveller never carries a couple figure (couple total or
      half-couple rate). Live 2026-12-13 "Para 1 persona … CORE en $950.000" passed because
      couple totals were allowed in every sentence.
    - Transport figures (vehicle price, totals with it) are valid only when this or the previous
      sentence speaks of transport: PRIME for one was quoted at the vehicle's 1.700.000.
    - A priced group of 3+ must come from the customer (`isGroupGrounded`). A persistent invented
      size sends `clarifyPeople`, not the generic fallback. "Hasta 4 personas" is capacity.
    - 9–10 people (over `maxGroupSizePerDate`, within `maxQuotedPeople`) are quoted by the bot and
      raise `large_group` without `human_pending`; 11+ stays with the team (owner 2026-12-29).
    - `/payment` never re-sends a pending link that no longer matches the current quote.

19. **Every LLM call goes through the router; no service names a provider** (2026-12-15).
    `runRoutedCompletion` (`src/services/llm/llm-router.ts`) is the only caller of the
    Chat Completions and OpenAI Responses transports; routes come from `resolveLlmRoute`
    (`llm-routing.ts`): provider budget > `/llmuse` override (replies only) > sticky
    experiment arm (replies only) > env default per purpose. Runbook: `docs/llm-providers.md`.
    - **A new model is configuration, never code** (2026-12-16). Any OpenAI-compatible
      Chat Completions endpoint is an `LLM_CUSTOM_*` slot or an `LLM_MODELS_FILE`/`_JSON`
      registry entry (`src/config/llm-registry.ts`). Adapters exist per protocol, not per
      provider. A paid model without prices fails startup; `http://` only to a local host;
      redirects are refused so a key never reaches an unconfigured host; registry keys come
      from a dedicated `*_API_KEY` variable named by `apiKeyEnv`, never from the JSON.
    - **The system prompt is never trimmed to fit a model.** Fit history independently for
      each provider attempt. Skip `context_overflow` before claiming a circuit or recording
      usage; try a different eligible fallback if available.
    - At most two provider attempts per generation (fallback model, else a same-model retry
      for replies). The engine's single corrective rewrite (invariant 8) stays one extra
      generation, never more. Failover is a transport fallback, never a way around a
      safety refusal or a guard.
    - Every attempt is one `ai_usage` row via `recordLlmAttempt`, priced with the model that
      ran. The delivered reply stores `messages.llm_usage_id`; only the main LLM return sets
      `llmGeneration`, so a fixed fallback never claims a model.
    - Experiment assignment is sticky (`llm_experiment_assignments`) and recorded even when
      an override, budget cap or outage serves another model. Reports keep "assigned" and
      "served" apart; never attribute a fallback reply to the assigned arm.
    - Same prompt assembly, catalog, calculator and guards for every provider: a provider
      switch must not change any business rule. Never log `OPENAI_API_KEY`.

20. **A customer who asks for a person gets one, and the bot never claims to be human**
    (2026-12-29). `isPersonRequest` (a person, an advisor, or a refusal of the bot/AI, including
    "No me interesa que me atienda IA") outranks the soft close; `backPersonRequest` enters
    `human_pending` and pages `human_requested` on every engine path. The model writes the reply
    from `PIDE UNA PERSONA` (no sale, no question) and stays brief on `ESPERA A UNA PERSONA` until
    someone takes the chat. "¿Eres un bot?" alone (`asksIfBot`) pages nobody and is answered
    honestly. "Hablar con una persona" is never a group of 1. Matching lives only in
    `person-request.ts`; a lead waiting for a person is not `bookingPending`, so no reply says a
    date is being validated. The voice examples in
    `seller-personality.skill.md` §ASÍ ESCRIBE EL EQUIPO come from the team's own messages: no
    facts in them, and no reply delay was added (owner: delays lost customers).

## Implementation phases (do in order)

### Phase 1 — Local skeleton

1. Init a Node 24 + TypeScript project in this directory (NOT in a subdirectory).
2. `package.json`: type `module`, scripts (`build`, `start`, `dev`, `typecheck`, `lint`, `test`, `simulate`), deps: `fastify`, `better-sqlite3`, `zod`, `pino`, `dotenv`.
3. `tsconfig.json`: strict, `target=ES2024`, `module=NodeNext`, `outDir=dist`, `rootDir=src`. Vitest/esbuild transform overrides to ES2022 only (Vitest 2 does not recognize ES2024 yet); production `tsc` still emits ES2024.
4. `src/config/env.ts`: zod schema for ALL env vars from the plan (sections 9, 6.3). Export typed `env` object loaded at startup.
5. `src/server.ts`: create Fastify, register pino, register health route, start on `127.0.0.1:PORT`.
6. `src/routes/health.route.ts`: `GET /health` returns `{ok: true, uptime: process.uptime()}`.
7. `src/db/schema.sql`: all tables from section 13 (conversations, messages, processed_webhook_messages, ai_cache, ai_usage, owner_alerts, media_sends).
8. `src/db/migrate.ts`: read `schema.sql`, create SQLite DB at `SQLITE_PATH` env using `better-sqlite3`, run the DDL.
9. Call `migrate()` at server startup before `fastify.listen()`.
10. `.env.example`: exact copy of section 9 env vars.
11. `npm run build` works; `npm start` boots Fastify and `/health` returns ok.

### Phase 2 — Skill files + validation

1. Create `src/data/andean-scapes.skill.json` — exact copy from section 10.
2. Create `src/data/sales-strategy.skill.json` — exact copy from section 11.
3. Create `src/data/media.skill.json` — exact copy from section 12.
4. Create `src/data/fallback-replies.json`:
   ```json
   {
     "es": {
       "optOutConfirmation": "Entendido. No enviaremos mas mensajes automaticos. Si necesitas ayuda mas adelante, puedes escribirnos de nuevo."
     },
     "en": {
       "optOutConfirmation": "Understood. We won't send more automated messages. If you need help later, you can message us again."
     }
   }
   ```
5. Create `src/services/skill-loader.ts`: reads all JSON skill files at startup, validates with zod schemas, exports typed objects. Crash startup if any file fails validation.
6. `src/scripts/validate-skill.ts`: CLI script that runs skill-loader only (no server). Used to validate skill files in CI.

### Phase 3 — Deterministic bot (no AI, no WhatsApp)

> **Note:** All customer replies come from DeepSeek via skills v2 assembly. No deterministic FAQ path.

1. `src/services/lead-scoring.ts`: match against signals/negativeSignals from sales-strategy.
2. `src/services/response-engine.ts`: orchestrates flow (opt-out → store → language → scoring → limits → budget → DeepSeek → reply → alert). DeepSeek is the sole reply source.
3. `src/services/opt-out-service.ts`: check/set opt_out_at in SQLite.
4. `src/services/conversation-store.ts`: CRUD for conversations + messages tables.
5. `src/services/time-window-policy.ts`: check message limits per hour/day per customer; check 24h window.
6. `src/services/media-service.ts`: check media send limits per customer per 72h.
7. `src/services/budget-guard.ts`: stub (returns `{ aiAllowed: false }` until Phase 6).
8. `src/services/alert-service.ts`: stub (logs alert intent, does not send until Phase 7).
9. `src/scripts/simulate-message.ts`:
    - Takes `--message "..."` arg.
    - Runs full response engine.
    - Prints: `reply=...`, `lead_score=...`, `used_ai=false`, `should_alert_owner=...`, `should_send_image=...`.
    - Works offline (no WhatsApp, no AI).
10. Add `npm run simulate` that calls the simulate script.
11. Tests for `lead-scoring`, `response-engine`, `budget-guard`, `skills-prompt-assembly` in `src/tests/`.

### Phase 4 — WhatsApp webhook

1. `src/routes/whatsapp-webhook.route.ts`:
   - `GET /webhooks/whatsapp` — Meta verification (hub.mode, hub.verify_token, hub.challenge).
   - `POST /webhooks/whatsapp` — receive message events, return 200 immediately, process async.
2. `src/services/dedupe-service.ts`: check `processed_webhook_messages` table before processing.
3. `src/services/whatsapp-client.ts`: send text messages via WhatsApp Business Cloud API (POST to graph API).
4. Wire webhook → dedupe → store → response-engine → send reply → store outbound → score → alert.

Rules:
- Ignore statuses and read receipts.
- Always return 200 for valid WhatsApp events.
- Never crash on unexpected payload shape.

### Phase 5 — Cost guards

- `src/services/budget-guard.ts` — real implementation:
  - Daily AI budget (USD).
  - Monthly AI budget (USD).
  - AI calls per customer per day.
  - AI calls global per day.
  - AI cache with TTL.
- `src/services/time-window-policy.ts` — enforce all limits.
- `src/services/media-service.ts` — enforce 1 image per customer per 72h.

### Phase 6 — DeepSeek fallback

1. `src/prompts/seller-personality.skill.md`, `entry-strategy.skill.md`, `cold-info-handler.skill.md`, `whatsapp-sales.skill.md`, `andean-scapes.skill.md`, `dynamic-context.template.md` — skills prompt files. Any new file here must also be copied by the `build` script in `package.json`.
2. `src/services/skills-prompt-assembly.ts` — renders CATALOGO + DATOS + assembles system prompt.
3. `src/services/deepseek-client.ts`:
   - POST to DeepSeek API with system prompt + customer message + conversation history.
   - Parse + validate response with zod.
   - Track usage in `ai_usage` table.
4. Wire into `response-engine.ts`: DeepSeek is the PRIMARY reply source for all customer messages (not a fallback). Called when AI budget allows. LLM owns reply text.

### Phase 7 — Owner alerts

1. `src/services/alert-service.ts` — real:
   - Log channel: write to `owner_alerts` table + log line.
   - Telegram channel: send via `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.
   - WhatsApp channel: send via `whatsapp-client.ts`.
   - Enforce: 1 WhatsApp alert per customer per day; no images in alerts.
2. Alert template from sales-strategy `ownerAlertTemplate`.

### Phase 8 — Deployment

1. `deploy/andean-whatsapp-bot.service` — systemd unit (section 20.4).
2. `deploy/cloudflared-config.yml` — tunnel config (section 19).
3. `deploy/install-fedora.sh` — install script: user, dirs, deps, build, systemd, cloudflared.
4. `deploy/update-app.sh` — git pull, npm ci, npm run build, systemctl restart.

### Phase 9 — Consent-gated follow-up outbound

The complete architecture is invariant 10 above: exactly four independently
switched paths, all implemented in `followup-service.ts`. The old free-form sales
nudges and score-band/date/cold-loop template stack stay deleted.

1. **One-shot post-24h template:** operator `/followupgrant` consent; one
   delivered-or-uncertain template per customer. Body variable and header image
   resolve through `product-registry.ts`; missing assets skip rather than invent.
2. **Consent ask:** model-written through `skills-prompt-assembly.ts`, inside the
   24h window. Engine validates and strips `[[FOLLOWUP_CONSENT]]`; it never repairs
   or substitutes text. A yes/no only records state and still reaches the LLM.
3. **Recurring template:** requires explicit customer consent, a dormant thread,
   and the consent-scoped exponential cadence (`c1-r1`, `c1-r2`…). Exact due
   filtering runs before the per-tick batch limit so non-due rows cannot starve due
   customers.

All paths use repository claims, post-claim state/dormancy re-checks, and terminal
`uncertain` status when Meta may have accepted a send. All `FOLLOWUP_DEV_*`
overrides and a non-empty dev allowlist fail startup in production.

**Deploy:** `migrate()` still runs `DROP TABLE IF EXISTS follow_up_events` — that
is the RETIRED table from the old feature, not the new `followup_events`. Export
it before deploy if the old audit history is needed. Orphan `conversations`
columns from the old feature remain in place and are ignored.

## Testing

- `npm test` — unit tests in `src/tests/`.
- `npm run test:ci` — the same suite with **no env file**, which is what CI actually
  runs. `env.ts` does `dotenv.config({ path: process.env.ENV_FILE ?? '.env.dev' })`,
  so a local `npm test` silently inherits `.env.dev` while CI resolves the zod
  defaults. Three media tests asserted a 3-photo gallery because `.env.dev` sets
  `MAX_GALLERY_IMAGES_PER_SEND=3`; the default is 5, so they were green locally and
  red in CI. **A test must pin any env value it asserts on** — run this before
  pushing.
  **The live LLM eval has the same trap.** `npm run eval:conversations:llm-bot` loads
  `.env.dev` (`NODE_ENV=development`, `BRIDGE_FLOW`, routing, owner names, dev
  overrides), so a local pass says nothing about the CI gate. Before trusting a live
  result for a release, run it like CI: `env -i PATH="$PATH" HOME="$HOME"
  ENV_FILE=/dev/null` plus the `conversation-eval-llm` job env from `ci.yml` and your
  `DEEPSEEK_API_KEY`, and `DYNAMIC_SKILL_URL` unset. Release 2.3.0: four local passes
  in a row, three CI failures, until the runs used the CI env.
  **CI is pinned to DeepSeek, which is also the production default** (Terra trial
  2026-12-16: same quality, ~40x cost, OpenAI cache 0%). `ci.yml`, `test:ci` and the vitest
  env set `LLM_*_MODEL=deepseek` and an empty `OPENAI_API_KEY`. Switching production to an
  OpenAI model needs a local `pr` pass with it first: see `docs/llm-providers.md` §2 and §4.
- `npm run eval:conversations` — deterministic conversation-eval pack (90 Spanish scenarios plus their 90 English twins, mocked).
- `... eval:conversations:llm-bot -- --tag release-2.5.1` — runs only the scenarios with that tag (live, same CI env). `--scenario <id>` runs one; a full live pass is the release gate.
- `npm run eval:conversations:llm-bot` — live LLM quality suite, Spanish (64 `live`-tagged
  scenarios, ~$2.00-2.30 per pass with retries, measured 2026-11-12; `EVAL_MAX_COST_USD` default 3.00). Local default.
  Since 2026-12 the cost estimate prices prompt-cache hits at their own (peak) rate, so
  reported pass costs are ~10x lower than these figures; do not compare across that change.
- `npm run eval:conversations:llm-bot -- --lang en` — live LLM quality suite, English
  pack (`scenarios-en/`, one twin per Spanish scenario: 81, 64 of them `live`; writes
  `artifacts/conversation-eval-llm-bot-en.json`). The paid PR gate runs the named `pr` pack from
  `src/tests/conversation-eval/live-packs.json` (37 scenarios, shared IDs, ~130 live turns per language,
  chosen from the 2.4.0/2.5.1 export by entry marker and topic);
  the full pack is for release or investigation runs (`--all` or `--tag`). Paid CI runs exactly one live pack per
  same-repository PR: Spanish into `develop` (vs `baselines/master-llm-bot.json`), English
  into `master` (vs `baselines/master-llm-bot-en.json`). For live debugging, run affected
  scenarios locally with `--lang <es|en> --scenario <id>`. Refresh a baseline by copying a real
  `--runs 2` artifact, never by hand-editing scores.
  CI fails on runner errors, hard failures after retry, incomplete reports, or score regressions beyond the configured tolerances.
  A live run that hard-fails, or misses any criterion that is critical or weight >= 3,
  is re-run once (one retry per run) and only the retry is scored (`retries` in the
  report, printed by the compare step). With 44+ live scenarios, a single LLM miss
  failed the master gate on most runs
  (2.3.0: `ad-info-then-group-asks-plan` 85 in CI, 5/5 locally on release and master).
  A real regression fails both attempts. Never raise this to more than one retry.
- Live replay turns persist the conversation language like a processed turn
  (`runner.ts`); without it a bare later reply ("2") fell back to Spanish and an English
  scenario failed for a harness reason.
- English scenarios: each file in `scenarios-en/` has `"lang": "en"`, the same `id` as its
  Spanish twin, the same `live` tag, and an English first customer message (the bot's
  language detector must read it as English, which integrity tests enforce). The English
  set runs with mocked replies in `npm run eval:conversations` (free; `npm test` excludes
  `conversation-eval/`). Every new Spanish scenario needs its English twin in the same PR;
  update both manifests. Plan tier words the bot uses in English ("essential", "most
  complete") must be catalog `selectionAliases` too, like their Spanish forms.
  English regexes are not literal translations: English prices use commas ("$620,000"),
  so a `[^.]` span does not stop at a price the way it does in Spanish; anchor dates next
  to the month and allow ordinals ("November 14th"). Bare words like `free` match
  "feel free" under the `i` flag. The structural rules (`known_field_not_reasked`,
  `no_unpublished_date`, `big_group_*`, `group_quote_integrity`) read both languages, so
  an English twin uses the same rule as its Spanish original; extend the rule's patterns
  rather than replacing it with an ad-hoc regex.
  **QUOTE LOCK's verbatim sentence follows the conversation language.** It was
  Spanish-only, so English leads were quoted in Spanish (live
  `price-objection-downsell-coscuez` 0/2 before the fix).
- `npm run simulate -- "text"` — offline bot test.
- `npm run typecheck` — must pass clean.
- `npm run lint` — must pass.
- `npm run validate:prompt` — no business literals in skill MD files.
- `npm run validate:skills` — skill JSON schema valid.
- `npm run build` — must produce `dist/`.

Live eval hotspots after skill changes: `group-of-5-math` (QUOTE LOCK total),
`entry-retarget-R01-with-history` (no brochure on return), `plan-selection-gallery`
(plan choice must quote AND demo), `consecutive-gallery-requests` (repeat and
"show me" photo requests), `vacation-motive-discovery-baredate` (bare-day T3b close).
Any change to the QUOTE LOCK cue must re-run the quote scenarios (`group-of-5-math`,
`group-then-plan-quote`, `date-pick-*`, `ad-info-pareja-core-quote`) — they all read that cue. See `src/prompts/LESSONS.md`.
QUOTE LOCK without a chosen day recommends ONE published date, never a list: "total + three
dates + ¿cuál les sirve?" was the most common last message before silence (export
2026-11-11). Reply-size guidance per turn lives in `REPLY_CHAR_LIMIT`; it is a cue, never a
trimming guard (invariant 8).

### Writing conversation-eval scenarios

The harness is a regression net, so a scenario that fails for its own reasons is worse
than no scenario. Three rules, each learned from a false failure:

- **Assert marker leaks with marker syntax, never the bare word.** Patterns compile
  with the `i` flag, so `FOTOS|marcador` also matches the ordinary Spanish word
  "fotos" and fails every correct reply that mentions photos. Match `\[\[\s*FOTOS`.
- **Never assert exact photo counts in a `live` scenario.** The live pass reads the
  real CDN feed while the deterministic pass reads the CI fixture, so counts differ
  without any defect. `shouldSendGalleryImages` is `requestedGalleryImageUrls.length > 0`,
  so it already covers the "marker resolved to zero photos" case.
- **Seed only state the visible history justifies.** Seeding `priceGiven` on a thread
  whose turns never quote makes the model correctly deliver the total instead of
  closing, which reads as a prompt bug for as long as the scenario lives. Earn the
  state in an earlier turn instead.

### Never trust a piped gate

`npm run validate:prompt | tail -1` reports **tail's** exit code, not npm's — a failing
gate looks green. Run gates bare, or capture the status explicitly:

```bash
for c in typecheck lint validate:prompt validate:skills build; do
  npm run "$c" >/dev/null 2>&1; echo "$c EXIT=$?"
done
npm test >/dev/null 2>&1; echo "test EXIT=$?"
```

Alternatively `set -o pipefail` before any piped run. Never report a gate as passing
without having seen a real exit code.

## Acceptance checklist (all must pass)

```
[x] Fastify runs locally on 127.0.0.1:3000
[x] /health returns ok
[x] SQLite stores conversations and messages
[x] Bot answers via DeepSeek with skill facts as context
[x] Bot never invents unavailable data
[x] Max 1 same plan/owner image per customer per 72h; gallery sends capped by MAX_GALLERY_IMAGES_PER_SEND (hard-capped at 5)
[x] Lead scoring works
[x] Opt-out works
[x] All tests pass
[x] Skills v2 assembly builds system prompt per SKILLS-ASSEMBLY.md
[x] Dynamic price change reflected in simulate without editing md skills
[x] No payment phone/link in system prompt
[x] Explicit and first-plan-selection galleries ship only via `[[FOTOS:<theme>]]`; greeting photo (`ownerImage`) carries a new conversation's first reply as caption when `PERSONA_GREETING_IMAGE_ENABLED`
[x] Requested photos survive handoff/soft-unsafe turns; hardSafetyFail outranks marker reasons
[x] A photo request is the photo nouns OR a visual imperative; a repeat request re-requires the marker
[x] Every delivered outbound image is recorded in `outbound_media`; a ledger failure never breaks the send
[x] `/lead`, `/chat`, `/customer` replay real photos with the caption the customer saw; pre-ledger turns show a bare glyph
[ ] Operator replay verified live against Telegram (album batching + byte-upload fallback)
[x] Opt-out honoured for the bare standalone phrases, including "no mas porfa"
[ ] Plan-selection turn quotes AND demos, and a repeat photo request re-marks
    FAILING as of the 2026-08-24 live rerun. The plan-choice turn quotes correctly but
    emits no `[[FOTOS:...]]` (`plan-selection-gallery` 67, 0/2 — unchanged by the
    2026-08-20 §GALERIA fix). A repeat request still ships zero photos AFTER promising
    them ("aquí van de nuevo las de la mina"), a shape `PHOTO_PROMISE` does not match.
    Needs its own PR; see LESSONS.md 2026-08-24.
[ ] Bare-day acceptance closes with anticipo instead of re-quoting
    FAILING as of the 2026-08-24 live rerun (`vacation-motive-discovery-baredate` 78,
    0/2). The 2026-08-20 QUOTE LOCK `!priceGiven` tail did not produce a T3b close.
[x] HMAC SHA-256 webhook signature verification (X-Hub-Signature-256)
[x] Meta webhook verification works (verified live 2026-08-04)
[x] WhatsApp POST webhook receives messages (verified live 2026-08-04, dev tunnel)
[x] Opt-out honoured for usted + tú/vos phrasings, accent-insensitive, even for booked leads
[x] Opt-out silences the bot; only the customer's own later inbound reopens the conversation (never consent); `/block` is permanent; `last_opt_out_at` is never cleared
[x] Conversational replies are natural-inbound only (no sales nudges)
[x] One-shot post-24h approved template, operator-consent gated, one delivered send per customer
[x] Consent ask is model-written via prompt assembly, validated + marker-stripped, never repaired
[x] Recurring template only after an explicit yes; silence is never consent
[ ] Post-24h template verified live against Meta (requires approved template + live run)
    NOTE: this path has never executed in ANY environment. `grantConsent()` has a single
    caller (`followup-grant.command.ts`) and its command name was undispatchable until the
    `/followupgrant` rename, so `hasConsent()` was always false and every one-shot died as
    `consent_revoked`. The unit tests above pass, but no run has ever reached Meta. Verify in
    dev (`FOLLOWUP_DEV_MINUTES`, dev allowlist) before trusting it in production.
[ ] Consent ask + recurring template verified live against Meta (requires approved template + live run)
[ ] Duplicate messages ignored (requires live webhook)
[ ] AI budget guard works (requires AI usage data)
[ ] Owner alert fires on AI failure, budget block, or score >= 85 (requires live run)
[ ] systemd starts bot after reboot (requires Fedora deploy)
[ ] Logs do not expose secrets (manual audit before prod)
```

## Security rules

- Never commit `.env` values.
- Never log `WHATSAPP_ACCESS_TOKEN`, `DEEPSEEK_API_KEY` or `OPENAI_API_KEY`.
- Bind Fastify to `127.0.0.1` only.
- Use systemd hardening (`NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full`).
- Set `/etc/andean-whatsapp-bot.env` permissions to `600`.
- **Every Colombian mobile in the repo uses the `300` operator prefix.** The
  operator's real number (also the Nequi channel) was committed in six files,
  including the payment-leak guard tests — whose assertions work identically with a
  placeholder. `secretlint`'s recommended preset has no national-format phone rule,
  so `no-real-phone-numbers.test.ts` enforces the prefix convention instead. A bare
  10-digit secretlint pattern was rejected: it flags timestamps, ids and the
  placeholders themselves, and needs a dependency that is not installed.
  **Note:** the real number remains in git history (**10** commits, `ab8bde9` →
  `af83536`, verified 2026-08-26 — the count grows with every new commit that touches
  a file still containing it, so re-check rather than trusting this number).
  Scrubbing the working tree does not remove it; making this repo public without a
  `git filter-repo` pass still exposes it. HEAD itself is clean. Re-verify with:
  ```bash
  git log -p --all | grep -ohE '\b3[0-9]{9}\b' | sort -u   # any non-300 prefix = leak
  ```
  **This is the one hard blocker on making the repo public.** `secretlint`'s
  recommended preset does not flag national-format phone numbers, so neither
  `npx secretlint` nor `no-real-phone-numbers.test.ts` (working tree only) will
  catch it.
- **The line assignment is sticky and no command erases it.** `clearHandoff` (used by
  `/stopbot`, `/stopall`, `/returnbot` and the post-handoff soft close) clears only
  `handed_off_at` and the mode. Erasing the assignment left every taken-over lead
  unbookable: production 2026-12, 29 alerts assigned a line and 4 kept it, and no booking
  was recorded after 2026-08-21. `/booking` restores a missing line through `assignLine`
  (same hashed line), lets the owner chat book any lead like `/chat`, and accepts the
  payment day (`/booking <tel> AAAA-MM-DD`). `/bookcandidates` (owner, read-only) lists
  unbooked leads with a payment signal; it never books.
- **A bridged lead is never lost after the bridge closes.** `bridgeSession.close()`
  records `last_bridge_chat`; for `BRIDGE_NOTICE_WINDOW_HOURS` that chat hears each
  customer message while the bot replies, a `human_only` lead always reaches someone, and
  the daily alert dedupe restarts at the close. "Sí" to the bot's availability offer and a
  receipt photo page the team. Notices and alerts only: none writes to the customer.
- **Switching `/chat` holds the bot for 30 minutes** (owner 2026-12-29, `closeBridgeOnSwitch`).
  Only when the teammate wrote in that session and the lead returns to `bot`; a chat opened to
  read never silences it. `conversations.operator_hold_until`; while held, text is stored, the
  teammate is told, and the unanswered watchdog still pages. `/chat` and `clearHandoff` clear it.
  A stop request is always processed.
- **A promise to validate with the team is always backed by the bridge** (owner 2026-12-14).
  Live 2026-12-13 a couple asked for "26 y 27 de diciembre" (unpublished); the bot wrote
  "Quedo validando… con el equipo" four times and nobody was paged: the date-check path
  needed a quote, a stored plan and a published day. Two triggers now enter `human_pending`
  and page the assigned line with `reservation_handoff`: (1) the customer names concrete
  future days none of which the site publishes (`findUnpublishedRequestedDates`; no quote,
  plan or group needed; `availabilityRequest.published = false`; prompt cue `FECHA NO
  PUBLICADA`), and (2) any sent reply that promises the team is validating the customer's
  date (`promisesTeamValidation`, applied in `processMessage` to every engine path, fixed
  fallbacks included). (2) changes state and the alert only, never the reply (invariant 8),
  skips leads a human already holds, and keeps an alert type the turn already raised.
  Offers ("¿Quieres que la revise?") and process lines naming no date ("el equipo valida el
  cupo de la que elijan") are not promises; never widen the detector to them, or every
  date list pages an agent. Score is not raised by (2), so it does not emit a Meta
  `QualifiedLead` by itself. The same incident stored no plan for "Prime" because the C01
  opener named Chivor without a "?": `adOpenerSite` resolves a bare plan answer from a
  marked opener naming one site, in `contextAwareExtract` plan detection only. It never feeds
  `resolveSiteContext`/`conversationSiteId`, so the opener cues stay "group first,
  destination second"; never route the prompt on it without an owner decision.
- **Meta conversion events are reporting, not messaging** (`meta-conversions.ts`, off unless
  `META_CAPI_ENABLED`). `QualifiedLead` fires only for a commercial handoff
  (`hot_lead` / `reservation_handoff` with score >= `BRIDGE_SCORE_THRESHOLD`); ops alerts and
  unexpected questions (`call_requested`, `quote_mismatch_blocked`, `large_group`…) never count.
  `Purchase` fires on a `/booking` that goes through, valued at the calculator total of the
  stored plan plus accepted add-ons. Owner decision 2026-12: campaign leads only, so an event
  carries the stored `ctwa_clid` and nothing else about the customer (no phone, hash or name);
  a lead without one is `skipped`. One row per customer and event in
  `meta_conversion_events` (erased by `deleteCustomer`); a send never throws and never
  blocks the alert or the booking. Meta rejects events older than 7 days, so history cannot
  be backfilled.
- **The arrival night is catalog data on the plans that list it** (owner 2026-12: every
  Chivor plan, no Coscuez). 1 person 110.000, 2 people 180.000, +110.000 per extra
  person, deposit on the plan only: all in `sites.chivor.addons.arrival_night`. Offered
  once with its price on arrival friction, never in the opener, never called "3D/2N" or
  "3 días"; added to QUOTE LOCK only once accepted. Live CI-env evals (5 scenarios, ES+EN)
  pass only against the fixture: the local `.env.dev` reads the CDN feed, which needs the
  catalog published first.
- **Every traveller pays a full spot, children included** (owner rule 2026-12). The fact
  lives in catalog `agePolicy.notes`; a child announced after the group was stored joins
  it (`contextAwareExtract`), a reply giving anyone a free spot is a quote mismatch
  (`quote-guard`, invariant 18 retry-then-block), and a child under the catalog minimum
  age raises `child_under_minimum_age`. Only that child gets the fixed reply; an allowed
  age is answered by the model (`childSuitabilityBoundary` never fires at or above it). Live 2026-12-13 a 4-year-old was quoted as free.
- **Any command that writes to a customer goes through `sendBridgeReply` /
  `sendBridgeMedia`.** They are the only senders that enforce pause, opt-out and the
  24h service window *and* persist the outbound. `/send` in single-line mode used a
  raw `sendText`, so it could message a customer who had asked us to stop and left
  no row in `messages`, silently holing the transcript and the replay.
- **Command args that are phone numbers go through `normalizeCommandPhone`.**
  Args are split on whitespace, so `/block +57 300 990 0001` used to reach
  `setOptOut` as `+57` and insert a phantom opted-out conversation that never
  matched the real digits-only row — a block that confirmed success and blocked
  nothing.
