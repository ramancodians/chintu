# Chintu Cloud Run deployment plan

**Status** · Historical proposal from 20 November 2026. Chintu's target hosting is the shared DentNode VPS. [VPS deployment runbook](../runbooks/deploy.md)

**Goal** · Launch the smallest durable Chintu pilot on GCP. Owners can connect Claude and Codex, capture inquiries, book customers and record payments. Enable live channels as the pilot needs them.

**Scope** · One Chintu project in `asia-south1` (Mumbai). Existing D10 and DentNode production services continue on the VPS. The Chintu project, billing account and data import choice still need approval before deployment.

## Minimum launch footprint

| Resource                                           | Pilot configuration                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Cloud Run service                              | `chintu` serves the React app, Express API, OAuth, MCP and public sites. Use the service’s `run.app` HTTPS URL and `/s/<slug>` for business sites. Start at 1 vCPU, 512 MiB, concurrency 8, minimum 0 and maximum 1, with request-based billing. Verify memory and adjust only if testing warrants it.                                                                              |
| One Cloud SQL instance                             | Zonal PostgreSQL Enterprise with one Chintu database. Use `db-f1-micro` for a disposable sandbox if available in Mumbai. Use the smallest load-tested dedicated-core tier before storing live business records. Start with a three-connection app pool, accounting for rollout overlap. Use Cloud Run’s Cloud SQL socket integration and separate runtime and migration database users. |
| One Artifact Registry repository and basic secrets | Build a single image by digest from the existing GitHub repo. Keep the database, signing and enabled provider credentials in Secret Manager. Use Workload Identity Federation for CI and turn on a project budget alert.                                                                                                                                                              |
| Release-time migration                             | Run the approved migration from the same image as a one-task Cloud Run Job. The job only runs when the release has a schema change.                                                                                                                                                                                                                                                   |

Cloud Run’s local filesystem is ephemeral. PostgreSQL holds bookings, contacts, payment records, OAuth approvals, delivery receipts and Markdown notes. Use Cloud Run’s default startup check and verify the existing health endpoints as part of deployments. Shared-core Cloud SQL tiers are intended for testing and have no SLA. [Cloud Run runtime contract](https://docs.cloud.google.com/run/docs/container-contract), [Cloud Run billing](https://docs.cloud.google.com/run/docs/configuring/billing-settings), [Cloud SQL instance settings](https://docs.cloud.google.com/sql/docs/postgres/instance-settings), [Cloud SQL connections](https://docs.cloud.google.com/sql/docs/postgres/connect-run)

## Add resources only when there is a use for them

| Trigger                                                                            | Smallest addition                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enable live WhatsApp via Meta or another function that needs background processing | Add **one Cloud Scheduler job** calling the same Cloud Run service. It drains bounded batches from the PostgreSQL outbox and runs only due work. Begin at one-minute intervals for live messaging and choose a slower interval if only periodic reconciliation is enabled. A just-approved message may wait for the next tick or a retry. |
| A provider requires an owned domain, or customers need custom site URLs            | Add a verified hostname after testing OAuth and webhooks on `run.app`. Price a load balancer and wildcard TLS only if custom routing is required.                                                                                                                                                                                         |
| Regular testing needs separate provider keys or test data                          | Use disposable PostgreSQL in CI and a test business in the pilot. Create a temporary isolated cloud environment for tests that require different global credentials.                                                                                                                                                                      |
| Queue time or availability becomes a measured problem                              | Increase the existing service or database size first. Consider a dedicated worker, a push queue, high availability or a storage bucket when workload measurements justify them.                                                                                                                                                           |

QR-linked WhatsApp sessions need a continuous socket owner. The pilot uses Meta Cloud API when messaging is enabled. Keep live outbound calling, AI reception and marketing spend tools outside the first pilot until their provider runtime or setup is verified. [Cloud Scheduler delivery semantics](https://docs.cloud.google.com/scheduler/docs/overview), [Cloud Run domain options](https://docs.cloud.google.com/run/docs/mapping-custom-domains)

AI credits use the same database and app. Port the credit migration with its balance, settlement and retry constraints in step 1. Start in shadow mode and keep paid media unavailable on Cloud Run until generated images and phone prompts have verified durable storage. The existing Chintu VM staging workflow is a separate reference for current behavior. [AI credit pilot](../../backend/modules/ai-credits/README.md), [Chintu VM deploy runbook](../runbooks/deploy.md)

## Release order

### 1. Make PostgreSQL the durable store

**Files** · `backend/prisma/schema/base.prisma`, `backend/prisma.config.ts`, `backend/prisma/migrations/`, `backend/lib/prisma.ts`, `backend/package.json`, `bun.lock`, `backend/modules/knowledge-base/storage.ts`, and the MCP integration tests.

1. Reconcile the reviewed release candidate with Claude using the [toolkit change ledger](../MCP_TOOLKIT_CHANGE_LEDGER.md). Start with an empty sandbox. Import a named Chintu dataset only if preserving those records is approved.
2. Preserve the SQLite history and create a separate PostgreSQL migration chain from the reviewed Prisma schema. Use the Prisma 7 PostgreSQL adapter and run local development and CI against disposable PostgreSQL. Carry over handcrafted constraints and verify receipt numbering, invoice aggregates, booking locks, class capacity, operation replay and queue claims under contention.
3. Implement the existing `KnowledgeStore` interface with a PostgreSQL table keyed by business and normalized note path. Store the Markdown text with a revision and timestamps. Preserve user-authored sections using conditional updates and retain existing list and size limits. Knowledge notes share the database backup.
4. Run `bun run db:generate`, `bun run typecheck`, `bun test backend`, `bun run build` and a PostgreSQL migration drift check. Run the approve/replay and last-slot contention tests on separate connections.

**Exit check** · Fresh PostgreSQL migrates cleanly and the workflow survives restarting the app. [Provider-specific Prisma migration history](https://www.prisma.io/docs/orm/v6/prisma-migrate/understanding-prisma-migrate/limitations-and-known-issues), [Prisma 7 adapters](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/database-drivers)

### 2. Package and deploy the one service

**Files** · New `Dockerfile`, `.dockerignore`, `.github/workflows/deploy-cloud-run.yml` and `docs/runbooks/cloud-run-release.md`. Update `backend/index.ts`, `backend/.env.example`, `backend/modules/website/tenant.ts` and `frontend/src/features/website/tenant.ts` for the path-based pilot.

1. Build one pinned Linux image with `bun install --frozen-lockfile`, `bun run db:generate` and `bun run build`. Serve the frontend from Express on Cloud Run’s `PORT`. Include the pinned migration CLI runtime. Exclude local databases and secrets from the image.
2. Enable the initial workflow with an invite-only Chintu pilot. Use `APP_URL` and `D10_MCP_BASE_URL` set to the canonical HTTPS origin, `D10_MCP_ENABLED=true`, a Chintu-specific Google OAuth client, and absolute public links under `/s/<slug>`. Verify Google accepts the pilot redirect and consent settings before sharing the address.
3. Remove API boot-time worker loops in the cloud profile. Disable asynchronous enrichment and outbound provider features until their execution path is enabled. Keep `/api/health` and `/api/health/ready` callable for startup and deployment checks.
4. Use GitHub Actions with a repository- and branch-restricted federation binding to publish the digest, run the reviewed migration using a separate service account, and deploy the same digest. Verify the exact target database and migration set before publishing a migration PR, per the workspace approval rule. [GitHub federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)

**Exit check** · Chintu starts on its Cloud Run HTTPS address. The dashboard, one public inquiry form and MCP OAuth work, and the API can return to zero instances.

### 3. Add the single Scheduler job when needed

**Files** · `backend/index.ts`, a new `backend/routes/scheduled-jobs.ts`, `backend/modules/mcp-communications/index.ts`, and `backend/modules/business-profiler/service.ts` if enrichment is enabled.

1. Add a bounded `POST /api/internal/jobs/tick` handler to the existing service. Use Cloud Scheduler’s OIDC token and verify its Google signature, issuer, expiry, configured audience and exact scheduler service-account identity in Express. The service also serves public pages, so the route must enforce its own authorization. Browser JWTs and MCP tokens cannot invoke it. [Cloud Scheduler HTTP target authentication](https://docs.cloud.google.com/scheduler/docs/http-target-auth)
2. Run enabled jobs while the request is active. Store work before returning from the originating API call, claim records atomically and finish within the tick budget. A timeout or overlapping revision must never duplicate a customer message. An ambiguous provider send keeps its existing uncertain receipt for reconciliation.
3. Enable signed Meta webhooks and test the outbound flow with an authorized test recipient. Use the same tick for other jobs only when their provider is connected and the work is due. Verify the profile worker can resume a durable job after restart before enabling enrichment.

**Exit check** · An approved test send goes from queued to a provider receipt, duplicate ticks do not send twice, and pending work survives a restart.

### 4. Verify the pilot and retain a rollback path

1. Connect actual Claude and Codex clients over HTTPS. For each, capture a website inquiry, convert it to a lead, confirm a booking, record a payment or reconcile a Razorpay sandbox deposit, and replay the approval without creating another booking or charge. Verify a second business cannot access the first business’s data.
2. Keep managed Google Business Profile, the Calling Service read bridge and campaigns behind their own opt-ins and provider checks. Managed Google actions use the owner browser flow. Enable live payments or WhatsApp for an approved account only after its sandbox checks pass. [Google Business Profile API policy](https://developers.google.com/my-business/content/policies)
3. Enable Cloud SQL backups and point-in-time recovery before importing or storing live records. If importing, reconcile row counts, timestamps, balances, foreign keys and unresolved delivery receipts in a rehearsal. For later releases, use a no-traffic revision for health checks and the canonical hostname for MCP OAuth tests. [Cloud SQL recovery settings](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/configure-pitr)
4. Monitor request latency, errors, database connections and queue age using GCP metrics and structured logs. Record the known-good revision and schema history. If a release fails, pause the scheduler as needed and route traffic to the previous schema-compatible revision. A database restore uses a separate recovery instance and requires verification before cutover. [Cloud Run traffic rollback](https://docs.cloud.google.com/sdk/gcloud/reference/run/services/update-traffic)

Price Cloud SQL first. The API and scheduled processing use request-based billing with zero reserved warm instances. If an existing PostgreSQL instance is explicitly approved for Chintu and has verified capacity and isolation, a dedicated Chintu database there can avoid a new instance. Confirm the cost and capacity before provisioning in Mumbai. [Cloud Run pricing](https://cloud.google.com/run/pricing), [Cloud SQL pricing](https://cloud.google.com/sql/pricing)
