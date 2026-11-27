# @chintu/core

Platform-agnostic Chintu logic shared by the web app (`frontend/`). One copy of
every API client, its types, and pure utils. Consumed as TypeScript source.

## What belongs here

- **API clients** (`src/api/<domain>.ts`) — one per backend domain, plus their request/response types.
  Exported through `src/api/index.ts`. Ships with `health.ts` (`getHealth()` → `GET /api/health`) as the example.
- **Pure utils** (`src/utils/`) — formatting, date math. No I/O.
- **Shared data types** (`src/types/`) — shapes sent over the wire (`ApiErrorBody`, `ApiResponse`, `PaginatedResponse`, ...).

## The rule: no DOM

Nothing in `src/` may reference `window`, `document`, `localStorage`,
`sessionStorage`, `navigator`, `import.meta` or `react-dom`. Host concerns come in
through the adapter. Enforced by the root ESLint config (`packages/core/**`).

Cross-platform globals (`fetch`, `FormData`, `Blob`, `URL`, `URLSearchParams`, `Intl`) are fine.

## Platform adapter

The app calls `configureCore()` once, before any client runs:

```ts
import { configureCore } from '@chintu/core';

configureCore({
  getBaseUrl: () => import.meta.env.VITE_BACKEND_URL ?? '', // backend origin, read per request ('' = same origin / Vite proxy)
  getToken: () => localStorage.getItem('dn_token'), // sync or async; the session JWT
  getAppOrigin: () => window.location.origin, // optional
  onUnauthorized: () => signOut(), // optional; fires on any HTTP 401
});
```

(That snippet lives in the host, e.g. `frontend/src/lib/chintu-core.ts` — never in core.)

## Adding an API client

1. Create `src/api/<domain>.ts`. Use the helpers, never raw `axios.get`:
   - clients that read the session token themselves → `createHttpClient({ basePath: '/api/<domain>', auth: true })`;
   - functions that take `token` explicitly → `http` + `` `${apiBase()}/api/...` `` + `{ headers: { Authorization: `Bearer ${token}` } }`
     (or `await bearerHeaders()`).
2. Export it from `src/api/index.ts`.

## How it is consumed

As TypeScript source — no build step. It is a Bun workspace package, so `import { getHealth } from '@chintu/core'`
resolves to `src/index.ts`; deep imports like `@chintu/core/api/health` map to `src/api/health.ts`.

`axios` and `@tanstack/react-query` are **peer dependencies**: the consuming app installs its own,
and there must be exactly one React Query per app.

`bun run --cwd packages/core typecheck` type-checks the package on its own.
