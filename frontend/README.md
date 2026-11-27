# frontend

Chintu web app: Vite + React 19 + Tailwind v4 + shadcn/ui (base-nova on `@base-ui/react`) + React Query + React Router.

```sh
bun run dev        # http://localhost:6173, proxies /api -> http://127.0.0.1:3000
bun run build      # tsc -b && vite build
bun run typecheck
```

- `@/*` -> `src/*`; `@chintu/core` -> `../packages/core/src` (consumed as TS source).
- Design tokens live in `src/index.css` (copied from D10). See `../../d10/DESIGN_SPEC.md` and `STYLE_GUIDE.md`.
- shadcn primitives are in `src/components/ui/`; `src/styles/shadcn.css` is vendored from the `shadcn` package.
