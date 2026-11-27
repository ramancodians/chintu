# Deploy

> The GitHub repository is now `ramancodians/chintu`. Before the next deploy, update the GCP Workload Identity
> Federation repository restriction and service-account binding shown below. The existing resource names
> and VM paths are still in use.

## Environments

| Environment  | URL                              | VM / IP                                     | Deploys on                 |
| ------------ | -------------------------------- | ------------------------------------------- | -------------------------- |
| `staging`    | `https://34-47-254-169.sslip.io` | `d10-lite-vm` / `d10-lite-ip` 34.47.254.169 | every push to `main`       |
| `production` | _not set yet_                    | _not set yet_                               | manual _Run workflow_ only |

**Staging** is the only live deployment: one GCE VM `d10-lite-vm` (e2-small, `asia-south1-a`, project
`d10-live-514321`) on the reserved static IP `d10-lite-ip` (34.47.254.169). Both carry labels
`env=staging,app=d10-lite`. The sslip.io host is derived from the IP, so keeping `d10-lite-ip` reserved is what
reserves the hostname; never release it. Caddy terminates HTTPS (Let's Encrypt) and proxies to the app container on
port 3000. Business sites get on-demand certificates at `<slug>.34-47-254-169.sslip.io`. The app shows a small
"Staging" badge (`APP_ENV=staging`). `d10.live` belongs to D10 and is not used by Chintu.

No host is hardcoded. Everything public derives from the VM env: `APP_URL` (CORS origin, CSP, sign-in return URLs,
MCP issuer via `D10_MCP_BASE_URL` → `APP_URL`), `APP_DOMAIN` → `SITE_HOST` → `APP_URL` host (business-site apex),
`SITE_HOST` (Caddy), `GOOGLE_SIGN_IN_REDIRECT_URI`, `WHATSAPP_EMBEDDED_SIGNUP_REDIRECT_URI`. The build gets
`VITE_APP_DOMAIN` from the environment's `SITE_HOST` variable.

## How code reaches the VM

Every push to `main` runs `.github/workflows/deploy.yml` against the **`staging`** GitHub Environment; a manual
_Run workflow_ can pick `staging` or `production`. The job first fails fast if any environment variable is missing
or `APP_ENV` does not match the target, then:

1. checkout → `bun install --frozen-lockfile` → `prisma generate` → typecheck → lint → build;
2. `docker build` and push to `asia-south1-docker.pkg.dev/d10-live-514321/d10-lite/app:<sha>`;
3. `gcloud compute ssh --tunnel-through-iap` into the VM, copy `docker-compose.yml` + `deploy/Caddyfile` to
   `/srv/d10-lite`, then `docker compose up -d` with `APP_IMAGE` pinned to the pushed **digest**;
4. the container runs `prisma migrate deploy` on start, then `bun index.ts`;
5. the job fails unless `https://<SITE_HOST>/api/health` returns 200 with `"env":"<APP_ENV>"`.

One deploy at a time per environment (`concurrency: deploy-<env>`). The deployed digest is recorded in `/srv/d10-lite/APP_IMAGE`.

## Auth (no key files anywhere)

- GitHub → GCP via Workload Identity Federation: pool `github`, OIDC provider `d10-lite`, condition
  `assertion.repository=='ramancodians/d10-lite' && assertion.ref=='refs/heads/main'`, impersonating
  `d10-lite-deployer` (binding on `attribute.repository/ramancodians/d10-lite`). GitHub Environments change the OIDC
  `sub` to `repo:…:environment:<env>` but not `repository`/`ref`, so no WIF change was needed.
- `d10-lite-deployer`: `artifactregistry.writer` on the `d10-lite` repo, `iap.tunnelResourceAccessor` (project),
  `compute.osAdminLogin` on the VM only, custom role `d10LiteSshLookup` (compute.instances.get +
  compute.projects.get, which `gcloud compute ssh` needs), `iam.serviceAccountUser` on `d10-lite-vm` only.
- `d10-lite-vm` (the VM's attached SA): `aiplatform.user` (Vertex Gemini via ADC) and `artifactregistry.reader` on
  the repo. The VM uses OS Login.
- Firewall (tag `d10-lite-web`): 80/443 public; 22 only from IAP `35.235.240.0/20` (a priority-950 deny overrides
  the project's default public SSH rule for this VM only).

## Config

- Environment-scoped variables (Settings → Environments → `staging` / `production`): `GCP_PROJECT`, `GCP_REGION`,
  `GCP_ZONE`, `GCE_VM`, `GCP_WIF_PROVIDER`, `GCP_DEPLOYER_SA`, `SITE_HOST`, `APP_ENV`. Repo secret:
  `VITE_GOOGLE_MAPS_API_KEY` (build-time only; an environment secret of the same name overrides it).
- `APP_ENV` is passed to `docker compose` by the workflow and is also set in the VM `.env` (manual restarts).
- Runtime secrets live only in `/srv/d10-lite/.env` on the VM (root, chmod 600), never in GitHub. Edit it over
  `gcloud compute ssh d10-lite-vm --zone asia-south1-a --project d10-live-514321 --tunnel-through-iap`, then
  `cd /srv/d10-lite && sudo APP_IMAGE=$(cat APP_IMAGE) docker compose --env-file .env up -d` (or re-run the workflow).
- State: `/srv/d10-lite/data` → `/app/backend/data` (SQLite `d10-lite.db`, `call-audio/`, `images/`, `knowledge/`;
  WhatsApp Web credentials are encrypted inside SQLite). Caddy certificates in `/srv/d10-lite/caddy`. All on the
  20 GB persistent boot disk.

## One-time VM bootstrap (done 2026-11-21)

Docker via get.docker.com (startup script), 2 GB swap, `/srv/d10-lite/{data,caddy}`, `/srv/d10-lite/.env`,
`gcloud auth configure-docker asia-south1-docker.pkg.dev` as root.

## Rollback

Re-run the workflow on an older commit, or on the VM:
`sudo APP_IMAGE=<older digest> docker compose --env-file .env up -d`. Migrations are forward-only, so check schema
compatibility first.

## Promote to a production domain later

`production` exists as a GitHub Environment (deployments limited to `main`, `APP_ENV=production`) but has no VM or
host. A manual run against it fails at "Check environment configuration" until this is done:

1. **VM + IP.** Create (or choose) a VM and reserve a static IP in the target project; label both
   `env=production,app=d10-lite`. Same bootstrap as staging (Docker, `/srv/d10-lite/{data,caddy}`, root-owned
   `/srv/d10-lite/.env` chmod 600, firewall tag `d10-lite-web`, IAP-only SSH).
2. **DNS.** `A <domain> → <ip>` and `A *.<domain> → <ip>` (the wildcard serves business sites). If behind Cloudflare,
   keep the records DNS-only so Caddy can complete ACME challenges.
3. **VM env** (`/srv/d10-lite/.env`): `APP_ENV=production`, `APP_URL=https://<domain>`, `APP_DOMAIN=<domain>`,
   `SITE_HOST=<domain>`, `D10_MCP_BASE_URL=https://<domain>`,
   `GOOGLE_SIGN_IN_REDIRECT_URI=https://<domain>/api/auth/google/callback`,
   `WHATSAPP_EMBEDDED_SIGNUP_REDIRECT_URI=https://<domain>/api/messages/whatsapp/meta/callback`, plus production
   secrets (do not reuse staging data).
4. **GitHub `production` environment variables:** `GCP_PROJECT`, `GCP_REGION`, `GCP_ZONE`, `GCE_VM`,
   `GCP_WIF_PROVIDER`, `GCP_DEPLOYER_SA`, `SITE_HOST=<domain>` (`APP_ENV=production` is already set). Consider
   required reviewers on the environment.
5. **WIF.** Prefer a separate deployer SA scoped to the production VM. Bind it to environment-scoped subjects, e.g.
   `principal://iam.googleapis.com/projects/<n>/locations/global/workloadIdentityPools/github/subject/repo:ramancodians/d10-lite:environment:production`,
   and keep the provider condition restricted to `ramancodians/chintu`.
6. **OAuth.** Add `https://<domain>/api/auth/google/callback` (and the JS origin `https://<domain>`) to the Google
   OAuth client by hand.
7. **Webhooks.** Meta WhatsApp webhook `https://<domain>/api/messages/whatsapp/webhook` + Embedded Signup redirect;
   Plivo answer/hangup URLs `https://<domain>/api/calls/webhooks/...`; Razorpay webhook
   `https://<domain>/api/payments/webhooks/razorpay`.
8. **Caddy.** Nothing to edit: `deploy/Caddyfile` serves `{$SITE_HOST}` and `*.{$SITE_HOST}` from the VM env.
9. Run the workflow with `environment: production` and confirm `https://<domain>/api/health` returns
   `"env":"production"` (no badge).
