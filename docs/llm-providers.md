# LLM Providers, Experiments and Model Reports

The bot can answer with DeepSeek Flash, OpenAI GPT-6 Luna, OpenAI GPT-6.1 Terra, or any
model added by configuration (§2b): any OpenAI-compatible Chat Completions API, cloud or
local. Business code never names a provider: every call goes through
`src/services/llm/llm-router.ts`, and every attempt is recorded in `ai_usage` with the
model that actually ran.

| Alias | Provider | Default model id | Env for the id |
|---|---|---|---|
| `deepseek` | DeepSeek | `deepseek-flash` | `DEEPSEEK_MODEL` |
| `luna` | OpenAI | `gpt-6-luna` | `OPENAI_LUNA_MODEL` |
| `terra` | OpenAI | `gpt-6.1-terra` | `OPENAI_TERRA_MODEL` |

## 1. Get the OpenAI key (paid from the ChatGPT subscription credits)

The API is billed separately from ChatGPT. Eligible ChatGPT Pro / Business plans include
monthly **API credits** that must be claimed once and land in ONE API organization.

1. ChatGPT → Settings → Billing (Business: workspace billing / Admin Console). Confirm the
   plan and find the **API credits** benefit. The subscription must be paid and at least
   7 days old, and the same email must own the API organization.
2. Claim the benefit and select the API organization that should receive the credits.
3. platform.openai.com → select THAT organization → Billing → **Credit grants**. Check
   the amount and the expiry date (credits do not roll over).
4. Create two projects in that organization: `andean-scapes-dev` and `andean-scapes-prod`.
5. In each project: API keys → Create new secret key (name it `andean-whatsapp-dev` /
   `andean-whatsapp-prod`, restricted to model inference). Copy it once.
6. Put the key in `.env.dev` (dev project) or `.env.prod` on the server (prod project):
   `OPENAI_API_KEY=sk-proj-...`. Never commit it, never paste it in chat or Telegram.
7. Billing safety: free credits are spent before purchased credits. Leave **Auto recharge
   off** if only the subscription credits may be spent. When credits run out, OpenAI
   answers `429 credit_balance_exhausted`; the bot then pauses OpenAI for an hour and
   answers with DeepSeek (keep DeepSeek funded).
8. Check access: start the bot and run `/llmhealth` in Telegram. Both models must read `OK`.

## 2. Configure the routing (`.env`)

```dotenv
LLM_PRIMARY_MODEL=deepseek      # customer replies: deepseek | luna | terra (default deepseek)
LLM_FALLBACK_MODEL=deepseek     # used when the primary fails: deepseek | luna | terra | none
LLM_ANALYZER_MODEL=deepseek     # lead analyzer (keep stable during an experiment)
LLM_FOLLOWUP_MODEL=deepseek     # consent ask (keep stable during an experiment)
LLM_AUTO_FAILOVER_ENABLED=true
LLM_FETCH_TIMEOUT_MS=30000      # reply and consent attempt, maximum 30000
LLM_ANALYZER_TIMEOUT_MS=15000   # analysis attempt, maximum 15000
OPENAI_DAILY_BUDGET_USD=3.00    # OpenAI share; when spent, OpenAI routes use the fallback
OPENAI_MONTHLY_BUDGET_USD=85.00
DAILY_AI_BUDGET_USD=5.00        # global cap across providers, must stay above the OpenAI cap
MONTHLY_AI_BUDGET_USD=110.00
```

**DeepSeek Flash is the default for every purpose** (owner decision 2026-12-16, after a
Terra trial). Same-day `pr` pack on the same branch, Spanish: DeepSeek 99 / 0 hard fails /
$0.09, Terra 99 / 0 hard fails / $3.82. OpenAI reported **0% cached input** on every call
(the ~40k-token system prompt billed in full each turn), so Terra cost ~40x DeepSeek, not
the 4-8x its list price suggests; projected production ~$65-75/month vs ~$2-3. Luna is
untested and estimated at ~3-4x DeepSeek. Revisit OpenAI only after the cache works
(check `cached_tokens` in `/llmreport`).

The routing stays: `/llmuse luna|terra` switches replies at runtime, the A/B experiment
can send a slice to OpenAI, and any OpenAI failure falls back to DeepSeek. A refusal is
never retried on another provider. With no `OPENAI_API_KEY`, a `luna`/`terra` purpose
resolves to DeepSeek at startup (logged as `[LLM_CONFIG] OPENAI_API_KEY is empty`). An
OpenAI fallback or experiment arm without a key still fails startup, as do experiment
percentages that do not total 100.

The OpenAI caps below only matter when OpenAI is used (override or experiment). They are
split because dev and prod share the $100/month ChatGPT Pro credits while each bot counts
only its own spend: prod `3.00/85.00`, dev `1.00/15.00`.

Env changes need a container restart. `/llmuse` changes the reply model immediately;
`/llmauto` clears a saved override; `/llmstatus` shows the effective configuration.

## 2b. Add any model (no code)

Every provider other than OpenAI speaks the OpenAI-compatible **Chat Completions** API
(`POST {baseUrl}/chat/completions`): DeepSeek, Qwen, Kimi, GLM, MiniMax, OpenRouter, and
local servers (Ollama, LM Studio, vLLM). One transport serves them all
(`src/services/llm/chat-completions.ts`), so a new model is configuration only. A provider
whose API is not Chat Completions-compatible still needs an adapter.

**One model, quickly: the `custom` slot.** A preset fills the endpoint:

```dotenv
LLM_CUSTOM_PROVIDER=qwen        # openrouter|qwen|moonshot|zhipu|minimax|ollama|lmstudio|vllm
LLM_CUSTOM_MODEL=qwen-plus      # the provider's model id
LLM_CUSTOM_API_KEY=sk-...
LLM_CUSTOM_INPUT_COST_PER_MILLION_USD=0.40          # required for a paid endpoint
LLM_CUSTOM_CACHED_INPUT_COST_PER_MILLION_USD=0.08   # defaults to the input price
LLM_CUSTOM_OUTPUT_COST_PER_MILLION_USD=1.20
LLM_PRIMARY_MODEL=custom        # or try it first: /llmuse custom
```

Prices are examples: copy the real ones from the provider's price page, at the **peak**
rate, so the budget guard never under-counts. Any other endpoint: leave the preset empty
and set `LLM_CUSTOM_BASE_URL`. Preset endpoints were valid when written; verify them in the
provider's docs.

**A local model (Ollama on the same machine):**

```dotenv
LLM_CUSTOM_PROVIDER=ollama
LLM_CUSTOM_BASE_URL=http://host.docker.internal:11434/v1   # in Docker; npm run dev: omit (localhost)
LLM_CUSTOM_MODEL=qwen3:14b
LLM_CUSTOM_CONTEXT_WINDOW_TOKENS=65536   # required: what the server really serves
```

- No key and no prices are needed for a local server; its calls cost $0.
- The sales prompt is ~40k tokens. Ollama defaults to a **4k context** and truncates
  silently: create the model with a larger `num_ctx` (Modelfile `PARAMETER num_ctx 65536`)
  and set the same value here. `npm run measure:prompt` checks every routed model.
- The dev compose maps `host.docker.internal` on Linux too. Plain `http://` is accepted
  only for localhost, `host.docker.internal` and private network addresses.
- Local-only, with no DeepSeek key: set every purpose to `custom` and
  `LLM_FALLBACK_MODEL=none`. Otherwise DeepSeek stays the fallback and floor.

**Several models: the registry.** Same format inline (`LLM_MODELS_JSON`, one line in the
env file) or as a mounted file (`LLM_MODELS_FILE=/config/llm-models.json`). Keys never go
in the JSON: `apiKeyEnv` names the env variable that holds the key (it must end in
`_API_KEY`; the DeepSeek/OpenAI/custom keys cannot be borrowed).

```json
{
  "providers": {
    "qwen": { "dailyBudgetUsd": 1, "monthlyBudgetUsd": 20 },
    "mylab": { "baseUrl": "https://llm.mylab.example/v1", "apiKeyEnv": "MYLAB_API_KEY" }
  },
  "models": {
    "qwen": { "provider": "qwen", "model": "qwen-plus",
              "pricing": { "input": 0.4, "cachedInput": 0.08, "output": 1.2 },
              "extraBody": { "enable_thinking": false } },
    "kimi": { "provider": "moonshot", "model": "kimi-k2", "pricing": { "input": 0.6, "output": 2.5 } },
    "pro":  { "provider": "deepseek", "model": "<another-deepseek-model-id>", "pricing": { "input": 1, "output": 4 } },
    "llama": { "provider": "ollama", "model": "llama3.3:70b", "contextWindowTokens": 65536 }
  }
}
```

Then set each preset's key (openrouter `OPENROUTER_API_KEY`, qwen `DASHSCOPE_API_KEY`,
moonshot `MOONSHOT_API_KEY`, zhipu `ZHIPU_API_KEY`, minimax `MINIMAX_API_KEY`) and route to
the alias, e.g. `LLM_PRIMARY_MODEL=qwen`. A model on the `deepseek` or `openai` provider reuses their
pinned endpoint and key.

| Model field | Meaning |
|---|---|
| `provider` | Preset, a `providers` entry, `deepseek` or `openai` |
| `model` | The provider's model id |
| `pricing` | USD per million tokens; required unless the endpoint is local |
| `contextWindowTokens`, `maxOutputTokens` | Default to the DeepSeek values; required context for local |
| `extraBody` | Extra request fields (thinking switches, provider routing); cannot override model, messages, limits or temperature |
| `maxTokensParam` | `max_tokens` (default) or `max_completion_tokens` |
| `temperature` | `false` for models that reject a temperature |

`providers` entries take `baseUrl`, `apiKeyEnv`, `dailyBudgetUsd`, `monthlyBudgetUsd`.
Changing a cloud preset's origin requires a separate `apiKeyEnv`. Never share a key
variable across origins. Remote models need a nonzero input or output price. A
spent provider budget routes to the fallback, like OpenAI's. Startup fails on an unknown
alias, a duplicate, a paid model without prices, an unsafe URL or a fallback/experiment arm
without its key. A purpose model without its key is served by DeepSeek (logged).

**What every model gets for free:** failover, circuit breaker, per-attempt `ai_usage` rows
with cache tokens, `/llmuse`, `/llmstatus`, `/llmhealth`, `/llmreport`, the experiment and
the budget caps. Each model gets the newest history that fits its own window. A model
that cannot hold the system prompt and current message is skipped (`context_overflow`)
without recording a call. Missing input is estimated; missing output for a generated
reply is charged at the request's output limit.

Before production: check `cached_tokens` in `/llmreport` after a few calls (Terra's 0%
cache made it ~40x DeepSeek), run the `pr` pack with it (§4), and read the provider's data
terms: it receives customer conversations.

## 3. Experiments

```dotenv
LLM_EXPERIMENT_ENABLED=true
LLM_EXPERIMENT_ID=sales-pilot-v1        # new id = new comparison
LLM_EXPERIMENT_DEEPSEEK_PERCENT=80
LLM_EXPERIMENT_LUNA_PERCENT=10
LLM_EXPERIMENT_TERRA_PERCENT=10
LLM_EXPERIMENT_NEW_CUSTOMERS_ONLY=true  # customers who already got AI replies are not enrolled
```

Any arms, including registry models: `LLM_EXPERIMENT_WEIGHTS=deepseek:80,qwen:20` (use it
instead of the three percentages, not with them). Order matters: it fixes each bucket's arm.

- Only **customer replies** are split. Analyzer and follow-up keep their own env model so
  the arms differ in one thing only.
- Assignment is sticky per customer and experiment (`llm_experiment_assignments`), from a
  deterministic hash bucket. Restarts, deploys and percentage changes do not move a
  customer; new percentages apply to new customers only.
- The first configuration of an experiment id is pinned in `llm_experiments`; a later
  boot with different weights logs `[LLM_CONFIG] experiment configuration changed`.
- Override, budget cap and outages may serve another model; the turn keeps its assigned
  arm and records the served model, so both views stay honest.

Suggested rollout: dev evals per model → `80/10/10` canary → `34/33/33` comparison → winner.

## 4. Live evals per model

The eval refuses to run with a different fallback or an experiment enabled, so a score
always belongs to one model. The artifact records `llm.replyModel` and each turn's `servedModel` when reported.

**CI always runs on DeepSeek**: every job in `ci.yml`, `npm run test:ci` and the vitest env
pin `LLM_*_MODEL=deepseek` with an empty `OPENAI_API_KEY`, so the paid PR gate spends no
OpenAI credits. Before switching production to an OpenAI model, run the `pr` pack in ES
and EN with that model locally (CI env, `LLM_AUTO_FAILOVER_ENABLED=false`).

```bash
LLM_AUTO_FAILOVER_ENABLED=false LLM_PRIMARY_MODEL=luna  npm run eval:conversations:llm-bot -- --pack pr
LLM_AUTO_FAILOVER_ENABLED=false LLM_PRIMARY_MODEL=terra npm run eval:conversations:llm-bot -- --pack pr
LLM_AUTO_FAILOVER_ENABLED=false LLM_PRIMARY_MODEL=luna  npm run eval:conversations:llm-bot -- --pack pr --lang en
```

## 5. Telegram (owner only)

| Command | What it does |
|---|---|
| `/llmstatus` | Active models, experiment, model availability, spend per budgeted provider, last changes |
| `/llmuse <alias>` | Force the reply model now (persists across restarts); any configured alias |
| `/llmauto` | Remove the override, back to `.env` |
| `/llmhealth` | Check keys and model access (no tokens spent); a server with no `/models` shows `sin chequeo` and relies on the circuit breaker |
| `/llmreport [dias]` | Per served model: calls, failures, fallbacks, cache %, cost, latency avg/p95, delivered replies; per experiment arm: continued, group, plan, price, team, bookings, opt-outs, cost per booking |

`/status` shows the routing summary, `/report` and `/stats` show cost per model.
`/customer`, `/chat` and `/lead` show the customer's arm and the models that answered them.

Arm reports count customers enrolled during the requested period. Observation ends at the
period boundary, next assignment or first reply attempt outside the experiment. Costs
include experiment reply attempts, including discarded drafts. Other-model turns count
only linked outbound replies. Continuation requires an inbound after a delivered experiment
reply. Group and plan count first changes after enrollment; earlier state is not backfilled.

Emergency rollback: `/llmuse deepseek`.

## 6. Data you can review later

| Where | What |
|---|---|
| `ai_usage` | One row per provider attempt: `provider`, `model` (requested), `served_model`, `model_alias`, `purpose`, `turn_id` (inbound WhatsApp id), `experiment_id`, `assigned_model`, `route_source` (default/experiment/override/budget/unconfigured), `attempt_number`, `attempt_kind` (primary/fallback/retry), `fallback_reason`, `latency_ms`, `http_status`, tokens incl. `cached_tokens` and `reasoning_tokens`, `estimated_cost_usd`, `pricing_version`, `prompt_fingerprint`, `app_version` |
| `messages.llm_usage_id` | The generation a delivered reply came from; `reply_source` = `llm` or `fixed` |
| `llm_experiment_assignments` | Customer → arm, bucket, time, app version |
| `llm_experiments` | First configuration of each experiment |
| JSON export (`/daysummary`) | `totals.llmUsageByModel`, `totals.llmExperiments`, per conversation `llmUsageByModel` + `llmAssignment`, per outbound message `replySource` + `llm` |

Rows written before this feature have NULL attribution and appear as provider `legacy`.

## 7. Logs

Structured pino lines, no prompt text, no keys, customers as a hashed `customerRef`:
`[LLM_CONFIG]` boot routing · `[LLM_ASSIGNMENT]` arm assigned · `[LLM_ROUTE]` (debug) ·
`[LLM_REQUEST]` (debug) · `[LLM_RESPONSE]` attempt result with tokens/latency ·
`[LLM_FAILOVER]` · `[LLM_CIRCUIT]` · `[LLM_BUDGET]` · `[LLM_USAGE]` ledger row with cost ·
`[LLM_QUALITY]` corrective rewrite outcome · `[LLM_DELIVERY]` reply stored with its model.

## 8. Failure handling

- At most two provider attempts per generation: the fallback model when the primary
  fails, otherwise a same-model retry for customer replies. The engine's single
  corrective rewrite is a separate generation.
- Circuit breaker: `LLM_FAILURE_THRESHOLD` consecutive faults pause a model for
  `LLM_RECOVERY_COOLDOWN_SECONDS`; a bad key or exhausted credits pause the whole provider
  for 12× that. The next request after the pause is the recovery probe. Owner notices
  are sent on pause and recovery. State is in memory: a restart probes again.
- Empty or truncated output does not count as a provider fault.
- Global and provider budgets are checked before each attempt. With failover disabled,
  exhausted budgets and open circuits stop generation. Refusals and content filtering
  are terminal, including when retry is enabled. Only inference confirms recovery.
