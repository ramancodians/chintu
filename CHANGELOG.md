# Changelog

## 2026-11-30

- **Hermes business agents (branch `feat/business-hermes-sync`, PR open, not deployed).** Syncs Codex's local
  Hermes work into main: per-business owner agents (`modules/business-agents`, `/api/business-agents`), on-demand
  runtime leases, verified business reception calls answered by a tenant Hermes runtime (customer lane, stateless
  per-call history, dialogue closed on hangup), reception forms continued on WhatsApp, consented post-call
  transcripts/summaries, owner-approved bookings and follow-up reminders, plus `ops/hermes/**` (runtime Dockerfile,
  launcher, skills). Migrations renamed to `20261201000100`…`20261201000700` (two collided with main's
  `20261130120000_contact_book` / `20261130150000_self_improvement`); all additive. Off unless
  `CHINTU_HERMES_RUNTIME_FILE` points at an operator manifest, so prod boots unchanged without the Hermes container.

- **Chintu knows he can send WhatsApp (call prompt).** `calling/agent.md` now lists the business details form on
  WhatsApp under CAN (sent to the caller's own number after one yes during signup) and answers "what can you do?"
  with it. Free-text WhatsApp and messaging anyone else stay under CANNOT. Prod config (no code): the D10 WhatsApp
  bridge was switched on 2026-11-30 (Chintu platform business `c5r8hpwugerfsdp01qsu6wgd7`, `CHINTU_D10_WHATSAPP_KEY`
  + `CHINTU_WHATSAPP_BUSINESS_ID` in Chintu runtime.env, `D10_CHINTU_WHATSAPP_POLICY` in D10 secrets.env).

- **Direct call intake, no double verification (branch `feat/call-intake-direct`, PR open, not deployed).**
  Reception intake (`calling/reception-intake.ts`) no longer reads the caller's name or city back with "I heard X.
  Is that right?": the answer is saved at once and the next question follows with one short acknowledgement. A city
  volunteered with the name is saved too (new `location` field in the intake classifier). Unclear answers get one
  re-ask, then Chintu moves on; declining one question skips only that question. The WhatsApp details-form consent
  stays (explicit spoken yes, same strict match), as one short yes/no with at most one re-ask. Call prompt
  (`calling/agent.md`): direct, no praise or apology spirals, no read-backs except one for a spoken phone number,
  keep volunteered details, never re-ask. IVR Agent: `ask_keypad` is no longer used to re-confirm what the caller
  already said, keyed answers are never read back, default re-prompts 2 -> 1, the "Dhanyavaad" after each keypad
  answer is off. Data Gatherer: one question at a time, no "sahi hai?", details volunteered for any open voice item
  are saved, per call 3 -> 5 target items and 8 -> 14 turns (WhatsApp follow-ups stay at 3 items; calling window,
  daily caps and opt-out unchanged). Silence Killer: dropped four long, over-polite filler lines. Shorter Hindi and
  English consent and retry copy. Tests updated for the new flow (not run, MVP mode). No migration, no env vars.
- **Daily conversation memory (branch `feat/daily-conversation-memory`, PR open, not deployed).** New
  `backend/modules/daily-memory`: a system BullMQ repeatable job (`daily-memory` queue, `0 3 * * *` Asia/Kolkata)
  summarises each active business's previous-day WhatsApp/SMS/web conversations and calls (plus Calling Service
  summaries when the read bridge is bound) with DeepSeek v4.1 Flash, chunked for long days, into the business's
  knowledge-base vault: `memory/MEMORY.md` (what to know now: open follow-ups, recurring customers; index of days,
  people, topics), `memory/daily/YYYY-MM-DD.md`, `memory/people/*.md`, `memory/topics/*.md`. Idempotent per
  (business, date); per-business failures isolated. Read back via Assistant tool `memory_recall`, MCP
  `recall_conversation_memory` (`biz:communications:read`), and a 1,500-char MEMORY.md excerpt in the in-app
  Assistant's system context. Manual run: `bun run backend/scripts/daily-memory.ts --business <id> --date <yyyy-mm-dd>`.
  No migration, no new env vars.
- **Self-Improving Agent (branch `feat/self-improving-agent`, PR open, not deployed).** New ADK agent
  `backend/modules/self-improve`, the only agent on Claude Opus 5.5 (`anthropic/claude-opus-5.5` via OpenRouter;
  every other agent stays on DeepSeek, ESLint enforces it). BullMQ sweep nightly at 04:00 Asia/Kolkata (after
  daily-memory) over businesses active in the last 24h, plus `bun scripts/self-improve.ts <businessId> [--dry-run]`
  and owner-only `POST /api/self-improve/run`. One Opus call per business (<=30k in / 6k out tokens, ~$0.24 worst
  case), $10/day budget, tokens + cost logged per run. It edits `skills/SKILLS.md` (now appended to the Assistant
  prompt), FAQ `BusinessKnowledgeEntry` rows, daily-memory notes and `Business.about`; every change cites verified
  quotes, sensitive ones (prices, hours, phones, addresses, legal/medical, payments) become owner proposals, safety
  edits are dropped. Versioned + revertable in `SelfImprovementChange`; MCP `list_self_improvements`,
  `prepare_self_improvement_revert|approve`; "Chintu learned N things today" note in the owner's INTERNAL thread;
  `self-improve/LEARNINGS.md` per business feeds reverts/rejections back. Migration
  `20261130150000_self_improvement` (additive, NOT applied; `deploy.sh` runs `migrate deploy` on deploy).
- **Chintu calls and messages on your behalf (branch `feat/chintu-calls-messages`, not deployed).** Organiser jobs
  take `deliver: call | whatsapp`: "remind me in 1 hour to get groceries, call me" now phones (or WhatsApps) the
  creator's verified `User.phone` from the business number when the job fires; the in-app message is always kept and
  records a failed call/send. New `modules/on-behalf`: Assistant tools `call_contact` and `message_contact` reach a
  person **only by contact-book id** (`modules/contacts`, business-scoped), require `confirmed: true` after the user
  approves recipient + exact words, and go through CallingService / MessagesService so Guardrail recipient, rate-limit
  and quiet-hour checks apply. Organiser runs can use them ("at 5pm call Ravi and tell him his order is ready").
- **Call agent.md + call-path caching (branch `feat/call-agent-speed`, PR open, not deployed).** New
  `backend/modules/calling/agent.md` is the one instruction file for every reception call: persona, short-reply
  rules and a verified CAN / CANNOT capabilities list (PR #6 items kept in a maintainer comment), so "what can you
  do?" is answered in one or two sentences with no tool call. `calling/agent-prompt.ts` reads it once at module load
  and memoizes the per-language system prompt; it replaces the old inline `instructions()` in `reception-live.ts`
  (both the conversation and Gemini Live paths). Trimmed `IVR_USAGE_RULES` (908 → 553 chars), `ask_keypad`
  description (443 → 292) and the language tool descriptions. New `backend/lib/cache.ts`: in-process LRU in front
  of Redis (`REDIS_URL`, ioredis like the Organiser), JSON get/set/getOrSet/del with TTLs in `CACHE_TTL`, fails open,
  disabled under `bun test`, no new env vars. Cached: IVR number → business route (5 min), business exists (10 min),
  live IVR menu (10 min, invalidated on IVR save), returning-caller greeting TTS (24 h). Number rent/release and
  business deletion invalidate their keys. The IVR answer webhook now counts the visit and prepares the
  returning-caller greeting in parallel; the greeting's profile and language reads run in parallel.
- **Contact book (branch `feat/contact-book`, PR open, not deployed).** New `backend/modules/contacts`: one
  business-scoped lookup over a new `Contact` table (suppliers, vendors, family) plus existing customers and staff,
  without copying customer rows. Ids are `contact:` / `customer:` / `staff:` + row id; phones come back as E.164.
  `searchBusinessContacts` / `getBusinessContact` are the interface the call/message tools use, so recipients come
  only from the business's own book (businessId from trusted context only). REST `/api/contacts`; MCP
  `search_contacts`, `get_contact`, `prepare_contact_create|update|deletion` (scopes `biz:customers:*`); Assistant
  `contacts_search`, `contacts_add`, `contacts_update`. Guardrail `checkRecipient` now counts the business's own
  contacts as known recipients (`kind: 'contact'`, not team, so rate limits and quiet hours still apply).
  Migration `20261130120000_contact_book` (additive: new table + 2 indexes).
- **Phone reply latency quick fix.** Prod recordings showed a 7.9 s median (p90 14 s) gap between the caller
  finishing and Chintu speaking, because the whole reply (up to 600 chars) was synthesized in one blocking TTS
  request before any audio played. `reception-conversation.ts` now splits the reply into up to 4 sentence chunks
  (`speechChunks`; consent and read-back prompts stay one clip), fires all TTS requests in parallel and plays the first as soon as it is ready; a failed later
  chunk truncates the reply instead of ending the call. Same TTS cost, no extra LLM calls. Not yet deployed (PR open).
- **Voice "shimmer" fillers.** New filler agent `calling/reception-fillers.ts` pre-generates short thinking clips
  (`config/reception-fillers.ts`: hi, en, kn, ta, te, mr, bn, gu; others fall back to Hindi) in Chintu's call voice
  once at startup and caches them under `data/call-audio/chintu-reception/fillers/` (file name = text hash, so
  edited copy regenerates). A turn with no reply audio 700 ms after the caller stops plays a filler, then "still
  working" fillers 1.2 s after each one ends (max 3), so silence stays under 2 s. Barge-in clears them; the real
  reply queues right after. Silence Killer (merged in #4) owns hi/en/ur, so these clips
  play only for kn/ta/te/mr/bn/gu callers, never alongside it or during an IVR keypad form. Non-hi/en copy needs
  native review.
- **Agents integration (branch `chintu-agents-20261130`, pushed, not deployed).** Merges IVR Agent, Silence Killer,
  Guardrail Agent and Aggressive Data Gatherer. Guardrail migration renamed to `20261130100500_guardrail_events` so
  the order is data_gatherer 090000, ivr_agent 100000, guardrail 100500. Cross-agent wiring: the Silence Killer stays
  quiet while `isKeypadActive(callId)` (checked at gap start and before every filler) and cuts the current filler when
  a keypad prompt starts (`onKeypadActivity` → `cancelGap({ cut: true })`); keypad 9 (`reserved:'opt_out'`) on a
  reception call calls `suppressNextGap()` before the confirmation reply; `ask_keypad` is marked `sideEffect: false`
  and matched by the guardrail's read pattern; Data Gatherer WhatsApp follow-ups and the STOP ack sent from the
  platform WhatsApp business pass `onBehalfOf` so the guardrail checks the recipient against the owner's own business
  (owner = known team recipient, quiet hours do not apply). Gatherer calls already go through the guarded
  `startOutboundCall`. One `/api/dev/agents` catalog lists all four new agents.
- **IVR Agent: keypad (DTMF) forms on the fly (branch `feat/ivr-agent`, pushed, not deployed).** New
  `backend/modules/ivr-agent`. Voice agents call `ask_keypad` for every yes/no, choice, number, date, amount or
  rating instead of trusting speech recognition. Forms: confirm (1/2), choice (1-8), number (+#; pincode, phone,
  quantity, amount, time HHMM), date (aaj/kal/parson or DDMM), rating (1-5). Reserved keys on every form: 9 = opt out,
  0 = repeat, * = back to voice. Streamed calls: `reception-live.ts` pauses the AI turn, plays the prompt over the
  Plivo stream, routes `dtmf` frames to the form and injects the result as a tool result; `IVR_USAGE_RULES` is
  appended to the reception prompt. XML calls: `<GetDigits>`/`<Play>` built per form, callbacks at
  `POST /api/ivr-agent/xml/:token/{start,digits}` (Plivo-signed, HMAC form token). Prompt audio is content-addressed
  clips in the live line's voice (namespace `ivr-agent`, served by `/api/audio`); seed the fixed fragments with
  `bun scripts/seed-ivr-agent-audio.ts`. `ask_keypad` is in the shared ai tool registry, offered only to runs with
  `AiRunInput.callId`. MCP `get_ivr_form_result`. `isKeypadActive(callId)` / `onKeypadActivity` for the Silence
  Killer. Results logged to `IvrFormLog` (migration `20261130100000_ivr_agent`, applied to the local dev DB only).
  Dev `/api/dev/agents` card. Offline check: `bun scripts/simulate-ivr-agent.ts`.
- **Silence Killer (voice loading agent).** New `backend/modules/silence-killer`: fills the 3–5 s processing gap on
  live calls with pre-generated Hinglish fillers in the reception voice (Charon, male first person). 40 content-addressed
  Gemini TTS clips (20 generic, 4 each for search / booking / customer / payment / knowledge) are committed under
  `clips/` and loaded into memory at boot as 8 kHz μ-law; nothing calls TTS during a call. Per-call controller: first
  filler 800 ms after the caller's turn, contextual filler on tool start, another every 3 s (max 3 per gap, 1 on
  gemini-live), cut on reply unless under 400 ms left, stop on barge-in, never before the greeting; `suppressNextGap()`
  for opt-out/goodbye. Hooked into `calling/reception-live.ts` for openrouter, gemini-flash-lite and gemini-live;
  `reception-conversation` gains `onToolCall`, the AI engine gains `AiRunInput.onToolCallStart`. Timings in
  `silence-killer/config.ts` (no env). Per-call `[silence-killer] call_summary` log (gaps, fillers, gapMs, deadAirMs).
  Scripts: `backend/scripts/seed-silence-killer.ts`, `backend/scripts/simulate-silence-killer.ts`. Dev `/agents` card.
- **Guardrail Agent (`backend/modules/guardrail`).** Runs alongside every agent and applies the agentic safety
  filters. It blocks prompt injection, abuse or harassment through the platform, calls and messages to unknown
  numbers, mass dialing and repeated calls, sexual content, impersonation and scams, and personal or off-topic use
  (love calls, prank calls, dating, friends and family). Refusals are polite and point back to business tasks.
  Layer 1 is deterministic rules: injection phrases, English and Hindi/Hinglish abuse lists (Devanagari and
  romanized), known-recipient check (owner, verified member phones, business line, staff, customers, leads, inbound
  contacts), per-business and per-recipient rate limits, and quiet hours from 09:00 to 21:00 IST. Layer 2 is the
  `GUARDRAIL_SYSTEM_PROMPT` classifier on DeepSeek v4.1 Flash via OpenRouter (price-sorted, JSON, 4 s timeout).
  Hooks: AI engine input (runs in parallel with the model; a block aborts the model and returns the safe reply),
  agent side-effect tools and tool outputs, MCP `prepare_*`/`run_*` tools, `commit_operation` for outbound actions,
  REST outbound calls, automated WhatsApp/SMS sends, and live caller turns. Reads fail open; outbound calls and
  messages to unknown recipients fail closed. New `GuardrailEvent` model (migration
  `20261130100500_guardrail_events`), MCP tools `list_guardrail_events` and `get_guardrail_policy` (scope
  `biz:guardrail:read`), and a Guardrail card in `GET /api/dev/agents`. Config is hardcoded in
  `guardrail/config.ts`, with no new env vars. Other modules call `guardrail.check(...)`.
- **Aggressive Data Gatherer (onboarding agent).** New `backend/modules/data-gatherer`: a male, Hinglish, pushy-but-honest
  agent that keeps following up with the signed-up business owner until a 15-item onboarding checklist is complete.
  The checklist is computed from existing models, plus owner answers in `GathererState.answers`. The agent writes and
  regenerates `persona.md` in the business's knowledge-base vault. Outreach runs on its own BullMQ queue
  (`data-gatherer`, not counted in the Organiser's 5 jobs): AI follow-up calls through the calling service, and
  WhatsApp follow-ups through the messages module.
  - Calls: Plivo answer → `<GetInput dtmf speech>` turns at `/api/calls/ivr/gatherer/turn/:callId`, with ephemeral Gemini
    TTS audio at `/api/calls/gatherer-audio/:token`.
  - Guardrails enforced in code: kill switch in `config.ts` (on in development, off in staging and production); owner's
    verified phone only; 10:00–19:00 IST; at least 2h between calls; at most 3 calls and 2 WhatsApp messages a day; no
    outreach on a stop day; press 9 / spoken stop / WhatsApp STOP opts out permanently and cancels every job; checklist
    100% = done; credential-like answers dropped.
  - Every decision is logged as a `GathererAction` with its justification. MCP tools `get_gatherer_status`,
    `list_gatherer_actions`, `explain_gatherer_action`, `challenge_gatherer`, `prepare_gatherer_pause|resume|opt_out`
    (scopes `biz:gatherer:read|write`); Assistant tools `gatherer_*`; REST `/api/data-gatherer`; `/api/dev/agents` entry.
  - Calling changes: `startOutboundCall` accepts `playbackUrl` and `fromNumber`, `createPlivoCallRouter` accepts
    `answerOverride` and `onHangup`, and `createIvrRouter` accepts `gathererTurn`.
  - Migration `20261130090000_data_gatherer`. Docs: `backend/modules/data-gatherer/README.md`.

## 2026-11-29

- **Integration of all Chintu work (branch `chintu-integration-20261129`).** Brings together the production-local
  release branch (WhatsApp Flow management, phone intake + WhatsApp Flow handoff, Plivo numeric stream ids, voice
  signup, known-caller greeting) and its uncommitted work (OpenRouter text agents with plan-gated model levels,
  reception transcription and opening audio, D10 WhatsApp channel, local admin console, audit events, form
  localisation), plus the Organiser, the dev `/agents` API and the native Android app source from the main checkout.
  Migrations: `20261129200000_audit_events`, `20261129201000_restrict_business_owner_delete`,
  `20261129220000_organiser`. VPS compose gains a pinned Redis 7 service for the Organiser (see `docs/runbooks/deploy.md`).
  The React dev `/agents` page was not carried over because the React frontend was removed on main; `GET /api/dev/agents`
  remains (non-production only).

- **Agent LLM moved to DeepSeek v4.1 Flash via OpenRouter (cheapest provider).** Raman's decision overrides the old
  "Google only" AI rule. Text agents run on OpenRouter through `backend/modules/ai/adk.ts` (`runOpenRouterAgent`, bounded
  tool loop) and `openrouter-client.ts` (plain `fetch`, no SDK). Model `deepseek/deepseek-v4.1-flash`
  (`openRouterModels.text.fast` in `backend/config/ai-models.ts`), routing `provider: { sort: 'price' }`
  (+ `require_parameters` with tools); `ai-credits` meters OpenRouter's reported `usage.cost`. Env `OPENROUTER_API_KEY`;
  unset = offline mock. Assistant, Organiser, Audio Maker and Image Maker agent loops, the Business Profiler merge and
  web search, and call-recording summaries all use it. Gemini models stay for TTS and Nano Banana (through OpenRouter),
  the phone reception dialogue (`openRouterModels.voice`, Gemini Flash-Lite) and Gemini Live (`GEMINI_API_KEY`).
  Vertex (`VERTEX_PROJECT`) path removed.

- **Organiser agent (reminders + scheduled agent tasks).** New `backend/modules/organiser`: per-business scheduled jobs
  (max 5 active+paused, enforced server-side under a Postgres advisory lock). Schedules follow the Hermes agent's cron
  design: `30m`/`2h`/`1d` (once), `every 2h` (interval), 5-field cron in the business timezone, or a local timestamp.
  Each fire runs one assistant turn (DeepSeek via OpenRouter) on the stored prompt (AI credits via `runAssistantWithCredits`), writes a
  `ScheduledJobRun` row and delivers the output as an INTERNAL message to the creator (`[SILENT]` skips delivery).
  Trigger layer is BullMQ on `REDIS_URL` (delayed job for once, `upsertJobScheduler` for interval/cron); Postgres stays
  the source of truth and active jobs are re-synced on boot; no Redis = warning, backend still boots. REST
  `/api/organiser/jobs`, MCP tools `list_scheduled_jobs`, `get_scheduled_job`, `prepare_scheduled_job`,
  `prepare_scheduled_job_update`, `prepare_scheduled_job_deletion`, `run_scheduled_job_now` (scopes
  `biz:organiser:read|write`), Assistant tools `organiser_*` via `registerDefaultTools`, and an Organiser card on
  `/agents`. Migration `20261129220000_organiser` (applied by `prisma migrate deploy` on the next deploy).

- **Dev-only agents catalog (`/agents`).** `GET /api/dev/agents` (mounted only when `NODE_ENV !== 'production'`,
  `backend/routes/dev-agents.ts`) lists every AI agent (Assistant, Audio Maker, Image Maker, Business Profiler, MCP
  server instructions, AI call-answering stub) with model, step limit, internal tools and the exact system prompts,
  plus every MCP toolkit from the real `mountMcp` contributions (tool name, description, scope, read/prepare,
  owner-only, paid feature) and each module README's first paragraph. Prompts are rendered from exported builders
  (`buildAudioMakerPrompt`, `buildImageMakerPrompt`, `PROFILER_SYSTEM_PROMPT`, `buildListingSearchPrompt`, MCP
  `INSTRUCTIONS`); runtime behaviour unchanged. The React `DevAgents` page from the main checkout was not
  carried into the integration because main no longer has the React frontend.

## 2026-11-21

- **AI credit accounting (shadow mode).** New `modules/ai-credits`: per-business credit account, job, movement and
  supplier-cost ledger (migration `20261121120000_ai_credits`, applied by `prisma migrate deploy` on boot). Assistant,
  image maker, audio maker and business-linked profile builds record usage; `D10_LITE_AI_CREDIT_MODE=shadow` (default)
  deducts nothing. REST `GET /api/ai-credits/{balance,activity,estimate,receipts/:jobId}` + MCP tools
  (`get_ai_credit_balance`, `list_ai_credit_activity`, `estimate_ai_credit_job`, `get_ai_credit_receipt`,
  `get_my_ai_credit_receipt`). Operator script `backend/scripts/ai-credits.ts`. Docs: `backend/modules/ai-credits/README.md`,
  `docs/plans/2026-11-21-ai-credit-accounting.md`.
- **Calling setup: D10 company numbers.** D10-operated workspaces (`D10_LITE_PLIVO_COMPANY_BUSINESS_IDS`) pick and rent
  a number under GravaTech's Plivo compliance application; independent businesses keep the KYC request flow. Live
  rentals stay off until `D10_LITE_LIVE_NUMBER_PURCHASES=true` and the compliance id + `PLIVO_APP_ID` are set;
  releases stay disabled (`LIVE_NUMBER_RELEASES=false`). IVR answer only matches active numbers.

- **Fix: Razorpay netbanking / 3-D Secure popups failed in production.** Helmet's COOP `same-origin` cut the popup's
  `window.opener`; now `same-origin-allow-popups`.

- **Fix: Razorpay OTP went to the business's public phone.** Feature checkout no longer prefills `contact` with
  `Business.phone` (the Google listing number, not the payer); Razorpay sent its login OTP there. Email only.

- **Fix: Razorpay checkout blocked in production.** The CSP (`backend/config/security-headers.ts`) now allows
  `checkout.razorpay.com` (script, frame), `api.razorpay.com` (frame, connect) and `lumberjack.razorpay.com`
  (connect), as in D10. Local dev has no CSP, so the local end-to-end test did not catch it. Docs:
  `docs/PAID_FEATURES.md`.

- **Feature setup after checkout (onboarding step 4).** After payment the owner sets up each paid feature one by one
  (`?step=4&feature=`), replacing the phone-number step: Calling = carrier KYC (legal name, Udyam or incorporation
  certificate, GST certificate; stored privately in `backend/data/kyc/`) + pick a number from Plivo inventory (saved
  as a request; nothing is rented while `LIVE_NUMBER_PURCHASES` is off); WhatsApp = WhatsApp Web QR or Meta signup;
  Website = address + publish; Google Business = owner console sign-in; Social Content = brand kit; Accountant = GSTIN
  or "not GST registered". "Finish later" leaves a feature pending; the dashboard shows "Finish setting up …".
- `BusinessFeature.setupCompletedAt`, new `CallingSetupRequest` (migration `feature_setup`); `GET /api/billing/setup`,
  `POST /api/billing/setup/:feature/complete` (server checks the feature is really connected), `GET/POST
  /api/calls/setup` (multipart, owner only). New dependency: multer.

- **Feature checkout (onboarding step 3).** "Choose your features" replaces the website step: Calling ₹699, WhatsApp
  ₹599, Website ₹299, Instagram ₹599 (coming soon, not buyable), Google Business Listing ₹299, Social Content ₹299,
  Accountant ₹199, each per 30 days. Catalogue + tool mapping in `shared/features.ts`. "Create business & pay" creates
  the business, opens Razorpay Checkout (orders API) and activates on the verified callback (signature + payment
  fetched server-side) or the `payment.captured` / `order.paid` webhook; both paths are idempotent. "Continue free"
  skips payment. New tables `FeatureOrder`, `BusinessFeature` (migration `20261120200731_feature_checkout`).
- `/api/billing`: `GET /features`, `POST /checkout`, `POST /checkout/verify` (owner only for checkout).
- **MCP restrictions.** Tools of an unpaid feature are hidden from remote MCP and WebMCP; a direct WebMCP call returns
  `FEATURE_REQUIRED` with price and `manage_url`. `get_connection_context` returns `features.enabled/locked`. Free core:
  business, bookings, customers, staff, members, knowledge, assistant.
- Website publishes when the Website feature is paid (onboarding no longer publishes for free; REST publish returns 402
  without it). Phone-number purchase needs the Calling feature (or a legacy paid plan row).

- The live deployment is now officially **staging** at `https://34-47-254-169.sslip.io` (VM `d10-lite-vm`, static IP
  `d10-lite-ip`, both labelled `env=staging,app=d10-lite`). `d10.live` is not used by Chintu.
- Domain-agnostic: removed the hardcoded `d10.live` default. The site apex comes from `APP_DOMAIN` → `SITE_HOST` →
  `APP_URL` host (→ `lvh.me` in dev); the frontend falls back to its own host. A production domain is an env change.
- `APP_ENV` (development | staging | production), reported by `/api/health`; a quiet "Staging"/"Dev" badge shows in
  the app and landing headers on non-production deployments.
- Caddy on-demand TLS now asks `GET /api/internal/tls-ask?domain=`, which approves only the main host and published
  business sites (was `/api/health`, which approved any name). Caddy returns 404 for `/api/internal/*` publicly.
- Deploy workflow uses GitHub Environments: `staging` (push to main, environment-scoped variables) and `production`
  (manual `workflow_dispatch` only, not wired to a VM or domain yet). The health check also asserts `APP_ENV`.
- Deploy recreates the Caddy container when `deploy/Caddyfile` changes (the single-file bind mount kept serving the
  old file after `install` replaced it).

- Deploys now run through GitHub Actions (`.github/workflows/deploy.yml`): checks, Docker image in Artifact
  Registry, IAP SSH to the VM, `docker compose up -d` pinned to the image digest, health check. Auth is Workload
  Identity Federation (no key files). Removed `scripts/deploy-vm.sh`. Runbook: `docs/runbooks/deploy.md`.

## 2026-11-20

- Deploy: single GCE VM (project d10-live-514321, asia-south1-a) running Docker Compose — the app container
  (Bun, `prisma migrate deploy` on start, Express serves the built frontend + `/api` + `/mcp` on port 3000) behind
  Caddy with automatic HTTPS on `<ip>.sslip.io` (and on-demand certs for `<slug>.<host>` business sites).
  Added `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `deploy/Caddyfile`.
  All state (SQLite, call audio, images, knowledge base) lives on `/srv/d10-lite/data` on the VM.
- AI: the engine runs Gemini on Vertex AI when `VERTEX_PROJECT` is set (ADC via the VM's attached service account,
  no key files); `GEMINI_API_KEY` remains the fallback and is still used by TTS and image-maker.
- Production hardening: `trust proxy` = 1 behind Caddy; `index.html` is served no-cache (only hashed assets are
  immutable); CSP allows Google Maps JS / Places for onboarding search.
- Commits the in-progress modules (mcp-sales, mcp-communications, mcp-presence, mcp-owner, mcp-call-bridge, WhatsApp
  Meta + Web, audio-maker, image-maker, business-profiler, knowledge-base, phone numbers).
