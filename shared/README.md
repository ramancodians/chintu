# shared/

Plain TypeScript shared by `backend/` and `frontend/`: constants, wire types, and tiny pure helpers
that both sides must agree on.

Rules:

- **No runtime dependencies.** No imports from npm packages, Node built-ins, Prisma, React, or the DOM.
- **No I/O, no side effects at import time.** Only constants, types and pure functions.
- Not a workspace package — import it by relative path or a `paths`/alias entry set up by each app
  (e.g. `@shared/*` → `../shared/*`).

Platform-agnostic client code (HTTP, API clients) belongs in `packages/core` (`@chintu/core`), not here.
