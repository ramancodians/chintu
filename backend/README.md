# backend

Bun + Express 5 + Prisma 7 with PostgreSQL for Chintu — the generic business-automation platform
("Business MCP ready in 5 minutes"). Adapted from `../d10/backend` (read-only reference). Vocabulary, API paths,
scopes and tool names: `../docs/GENERIC_PLATFORM.md`; industry templates: `../shared/industries.ts`.

## Setup

```sh
cp .env.example .env          # set PostgreSQL DATABASE_URL and JWT_SECRET
~/.bun/bin/bun install        # run from the repo root (workspaces)
~/.bun/bin/bun run db:generate
~/.bun/bin/bun run db:migrate
~/.bun/bin/bun run dev        # http://localhost:3000
```

## Layout

- `index.ts` — app entry: security middleware, rate limits, feature routers, `mountMcp` (all module `mcp-tools`
  contributions, `resolveTimezone: resolveBusinessTimezone`), SPA fallback in production.
- `lib/prisma.ts` — PrismaClient with the PostgreSQL driver adapter. Client is generated into `generated/prisma`.
- `routes/` — `health.ts` (`GET /api/health`, `/ready`) and `auth.ts` (Google sign-in, `GET /api/auth/me` →
  `user.business` / `user.businesses` with `industry`, `publicSlug`, `onboardedAt`).
- `middleware/` — `user-auth.ts` (`requireUserAuth` / `UserAuthedRequest`: full user-session JWT only;
  `doctor-auth.ts` is a deprecated re-export), `cloudflare-safe-status.ts`.
- `modules/<name>/` — feature modules: `business` (profile, onboarding, hours, services, staff, customers, bookings at
  `/api/business`), `members` (`/api/members`), `website` (`/api/website`, `/api/sites`), `payments`, `messages`,
  `calling`, `ai`, and `mcp` (remote MCP at `/mcp` + WebMCP at `/api/mcp/session`).
- `prisma/schema/*.prisma` — multi-file schema: `base.prisma` (User, Business, BusinessMembership, tokens) + one file
  per module. It is the source of truth for model names.

In production (`NODE_ENV=production`) the server also serves `../frontend/dist` with an SPA fallback.

Database-backed tests use `CHINTU_TEST_DATABASE_URL` and create a fresh schema per suite in a disposable
PostgreSQL database named `chintu_test`.

The prior SQLite migration files are preserved under `prisma/sqlite-migrations`. Use the
[VPS runbook](../docs/runbooks/deploy.md) for the one-time data import and deployment procedure.
