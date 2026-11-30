# Chintu

A generic business-automation platform derived from D10 (`../d10`), built as a Bun-workspaces monorepo.

## Golden rule

- `../d10` is **read-only reference**. Never modify, install into, or run git commands that write in `../d10`.
- When building a feature, first find the equivalent in `../d10` and copy/adapt it, keeping the same
  path layout (`backend/`, `frontend/`, `packages/core/`, `shared/`) so files map 1:1.
- Strip anything not needed for the lite scope (Electron desktop, mobile, calling/Plivo, WhatsApp platform,
  AI agent, MCP, billing) unless explicitly asked for.

## Product

Chintu is a **generic business-automation platform**: "Business MCP ready in 5 minutes". Google sign-in → pick an
industry template (clinic, salon, gym, consultancy, home services, …) → confirm hours & services → website
auto-published → connect Claude / ChatGPT / Codex to `/mcp` (or use WebMCP in the browser).

- Binding rename spec: `docs/GENERIC_PLATFORM.md` (Clinic → Business, Doctor → Staff, Patient → Customer,
  Appointment → Booking, + Service; API paths, `biz:*` scopes, tool names, onboarding contract).
- Industry templates: `shared/industries.ts` (`getIndustry`, `resolveLabels`). Code, API paths, tool names and scopes
  always use the generic words; user-facing words come from the template labels (a salon shows "Clients", "Stylists").
- Business capabilities are exposed as MCP tools over remote MCP (`/mcp`, Streamable HTTP + OAuth 2.1/PKCE, ported
  from D10's `backend/modules/mcp`) and WebMCP (`document.modelContext` in the signed-in web app, via
  `/api/mcp/session/tools`). Both share one registry. New features ship their MCP tools alongside REST/UI.
- D10 (`../d10`) remains the reference repo for porting code, even though it is dental-specific.

## Layout

- `backend/` — Bun + Express 5 + Prisma 7 with PostgreSQL. Entry: `backend/index.ts`. Port 3000.
- `frontend/` — Vite + React 19 + Tailwind v4 + shadcn/ui + React Query + React Router. Port 6173, proxies `/api`.
- `packages/core/` (`@chintu/core`) — platform-agnostic API client, types, utils (consumed as TS source).
- `shared/` — plain TS shared by backend and frontend.
- `backend/modules/<name>/` — feature modules (router + service + README). Current: `ai` (DeepSeek via OpenRouter on Google ADK `@google/adk`; loop design from github ramancodians/ai.dentnode.com),
  `messages` (ref: D10 conversations/WhatsApp), `calling` (ref: github ramancodians/calling-service). One shared instance of each
  is created in `backend/index.ts`; modules talk in-process, never import each other's internals.
- MCP contract: `backend/modules/mcp/contracts.ts`. Each module exports `mcpTools` / `mcpOperations` from
  `modules/<name>/mcp-tools.ts`; register it in the `contributions` list passed to `mountMcp` in `backend/index.ts`.
  Writes are prepare → `commit_operation` (durable, idempotent, audited). Tenancy comes only from the principal
  (`principal.businessId`, `principal.businessOwnerUserId`). Scopes are `biz:*`; `get_connection_context` returns the
  business's `industry`, `labels` and `modules`.
- Modules: `business` (profile, onboarding, hours, services, staff, customers, bookings; `/api/business`), `messages`,
  `calling`, `payments` (ref: labdash-app), `website` (business sites on `<slug>.<APP_DOMAIN>`, no custom domains),
  `members` (invitations; roles MANAGER | STAFF | FRONT_DESK), `ai`, `mcp`, `business-profiler` (public profile from a
  Google place id), `knowledge-base` (per-business Obsidian vault of Markdown notes + Bases, at `KNOWLEDGE_BASE_ROOT`).
- Media agents (reasoning on the shared agent LLM; synthesis on Gemini models via OpenRouter): `audio-maker` — all call audio is pre-created Gemini TTS clips + the IVR
  menu (Plivo `<Play>` via `calling/ivr-router.ts`, never `<Speak>`); `image-maker` — on-brand Nano Banana images from a
  brand kit that MCP clients must collect first (`save_brand_kit`). Both are ADK agents and expose MCP tools.
- Paid features (onboarding checkout → Razorpay → MCP tool gating → per-feature setup): `docs/PAID_FEATURES.md`;
  catalogue in `shared/features.ts`.
- Auth middleware: `backend/middleware/user-auth.ts` (`requireUserAuth`); `doctor-auth.ts` is a deprecated re-export.
- Prisma schema is multi-file: `backend/prisma/schema/base.prisma` (generator, datasource, auth/user/business/membership) + one `<module>.prisma`
  per module. Cross-module ids are plain strings (no @relation) so modules don't need back-relations in base.
- AI (Raman, 2026-11-29): every text agent LLM (assistant, audio-maker/image-maker reasoning, business profiler,
  web search, organiser runs, call summaries) = DeepSeek v4.1 Flash (`deepseek/deepseek-v4.1-flash`) via OpenRouter,
  always the cheapest tool-capable provider (`provider: { sort: 'price' }`). Models live in `backend/config/ai-models.ts`;
  runtime in `backend/modules/ai/adk.ts` + `openrouter-client.ts` (env `OPENROUTER_API_KEY`, plain fetch, no SDK).
  Gemini stays for audio and images: TTS clips and Nano Banana (Gemini models through OpenRouter), the phone reception
  conversation (`openRouterModels.voice`, Gemini Flash-Lite) and Gemini Live realtime voice (`GEMINI_API_KEY`).
  Offline `mock` model when the OpenRouter key is unset. See `docs/runbooks/deploy.md`.
- Single exception (Raman, 2026-11-30): the **Self-Improving Agent** (`backend/modules/self-improve`) runs on Claude
  Opus 5.5 (`anthropic/claude-opus-5.5`, `selfImproveAgentModel` in `ai-models.ts`). No other agent may use Opus;
  ESLint `no-restricted-imports` blocks importing it outside that module. Nightly 04:00 IST, capped per business and
  per day (`self-improve/config.ts`).
- Auth: Google sign-in only, shares D10's `JWT_SECRET` and Google OAuth client (same token payload/expiry, same `dn_token` key).

## Tooling

- Bun lives at `~/.bun/bin/bun` (not on PATH by default). No Node install.
- Run ESLint from the repo root (config globs are root-relative).
- `bun install` at root; `bun run dev` runs api + web; `bun run typecheck`; `bun run lint`.
- Formatting: Prettier (single quotes, semi, width 110). Design refs: `../d10/DESIGN_SPEC.md`, `../d10/STYLE_GUIDE.md`.
