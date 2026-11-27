# D10 Lite MCP toolkit change ledger

This ledger tracks Codex implementation edits in the shared checkout, where Claude is also working. The starting point was `2908c90` on `main`, with in-progress changes in onboarding, WhatsApp, number provisioning, Google Places profiling and the knowledge base. The Codex product catalog, `docs/BUSINESS_MCP_TOOLKIT.md`, was already present from the product planning pass.

## Assigned areas

| Owner                     | Files reserved for this implementation                                                                                                      | Area                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Codex integration         | `backend/index.ts`, `backend/modules/mcp-owner/`, the booking engine and the public site                                                    | Owner briefing, customer and booking operations, reporting, industry expansion and shared registry wiring |
| Sales agent               | `backend/modules/mcp-sales/`, `backend/prisma/schema/mcp-sales.prisma`, and migration `20261120190000_mcp_sales`                            | Leads, tasks, quotes, invoices, payments and accounting export                                            |
| Communications agent      | `backend/modules/mcp-communications/`, `backend/prisma/schema/mcp-communications.prisma`, and migration `20261120190100_mcp_communications` | Inbox, missed calls, reception, booking messages, workflows, waitlist, review requests and campaigns      |
| Presence agent            | `backend/modules/mcp-presence/`, `backend/prisma/schema/mcp-presence.prisma`, and migration `20261120190200_mcp_presence`                   | Local presence, Google, website inquiries and approved business knowledge                                 |
| Presence agent, follow-up | `backend/modules/mcp-call-bridge/`, `backend/prisma/schema/mcp-call-bridge.prisma`, and migration `20261120190400_mcp_call_bridge`          | Optional read bridge for verified inbound calling history and permitted transcripts                       |

## Files modified

- `backend/index.ts` — added registry contributions, provider-worker lifecycle and website/Google routes. This file also contains Claude’s pre-existing and concurrent edits.
- `backend/modules/business/availability.ts` — date-specific slot windows.
- `backend/modules/business/bookings.ts` — check linked dispatch assignments before moving or closing a booking.
- `backend/modules/business/hours.ts` — reconcile changes to regular hours with active temporary hours.
- `backend/modules/business/slots.ts` — use temporary hours and staff dispatch occupancy in slot discovery and booking validation.
- `backend/modules/website/router.ts` — include upcoming temporary hours in the public site payload.
- `frontend/src/features/website/PublicSitePage.tsx` — show the configured action, request form and temporary hours.
- `frontend/src/features/website/api.ts` — call the public action and inquiry endpoints.
- `../../knowledge/plans/D10 Lite Business Owner MCP Toolkit — 2026-11-20.md` — record the implementation and pilot boundaries in the shared vault.

## Files created

Each row lists paths relative to its directory.

| Directory                             | Exact filenames                                                                                                                                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend/modules/mcp-call-bridge/`    | `README.md`, `bridge.test.ts`, `client.ts`, `index.ts`, `reconcile.ts`                                                                                                                                                             |
| `backend/modules/mcp-communications/` | `README.md`, `calling.ts`, `campaign-meta.ts`, `campaign.ts`, `communications.test.ts`, `context.ts`, `delivery.ts`, `direct-message.ts`, `inbox.ts`, `index.ts`, `retention.ts`, `workflows.ts`                                   |
| `backend/modules/mcp-owner/`          | `README.md`, `briefing.ts`, `commerce.ts`, `customer-bookings.ts`, `field-operations.ts`, `index.ts`, `marketing.ts`, `memberships.ts`, `reports.ts`, `toolkit.test.ts`, `tools.ts`                                                |
| `backend/modules/mcp-presence/`       | `README.md`, `google-client.ts`, `google-page.ts`, `google-session.ts`, `google.ts`, `index.ts`, `local.ts`, `presence.test.ts`, `router.ts`, `shared.ts`, `website.ts`                                                            |
| `backend/modules/mcp-sales/`          | `README.md`, `billing-calculations.ts`, `billing.ts`, `index.ts`, `invoicing.ts`, `payment-context.ts`, `sales.test.ts`, `shared.ts`, `work.ts`                                                                                    |
| `backend/prisma/schema/`              | `mcp-call-bridge.prisma`, `mcp-communications.prisma`, `mcp-owner.prisma`, `mcp-presence.prisma`, `mcp-sales.prisma`                                                                                                               |
| `backend/prisma/migrations/`          | `20261120190000_mcp_sales/migration.sql`, `20261120190100_mcp_communications/migration.sql`, `20261120190200_mcp_presence/migration.sql`, `20261120190300_mcp_owner/migration.sql`, `20261120190400_mcp_call_bridge/migration.sql` |
| `frontend/src/features/website/`      | `WebsiteInquiryForm.tsx`                                                                                                                                                                                                           |
| `docs/`                               | `MCP_TOOLKIT_CHANGE_LEDGER.md`                                                                                                                                                                                                     |

Prisma client generation wrote the ignored `backend/generated/prisma/` directory. Test databases and build artifacts are outside this source manifest.

The [owner toolkit guide](../backend/modules/mcp-owner/README.md) records workflows and provider setup. Migration verification targets a disposable SQLite database. The existing shared development database and production need their own rollout decision.

## Deployment planning follow-up

- Created `docs/plans/2026-11-20-gcp-cloud-run.md` for the proposed D10 Lite Cloud Run release, then revised it to the minimum launch footprint.
- Updated `../../knowledge/plans/D10 Lite Business Owner MCP Toolkit — 2026-11-20.md` with the plan link and infrastructure scope.

## AI credit accounting follow-up

- Created `docs/plans/2026-11-21-ai-credit-accounting.md` with the product requirements for usage, credit balances, customer charges, supplier expense and pilot acceptance.
- Updated `../../knowledge/plans/D10 Lite Business Owner MCP Toolkit — 2026-11-20.md` with the accounting policy proposal and handoff link.

### Pilot implementation in the shared checkout

| Area                        | Files changed by Codex and subagents                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credit ledger and tests     | Added `backend/modules/ai-credits/service.ts`, `service.test.ts`, `integration.test.ts`, `backend/prisma/schema/ai-credits.prisma` and `backend/prisma/migrations/20261121120000_ai_credits/migration.sql`.                                                                                                                               |
| Pricing and usage           | Added `backend/modules/ai-credits/pricing.ts`, `metering.ts`, `metering.test.ts` and `integration.ts`.                                                                                                                                                                                                                                    |
| MCP and signed-in reads     | Added `backend/modules/ai-credits/mcp-tools.ts`, `router.ts` and `read-api.test.ts`. Updated `backend/index.ts` for the shared registry and read routes.                                                                                                                                                                                  |
| Assistant                   | Added `backend/modules/ai/credit-run.ts`. Updated `backend/modules/ai/adk.ts`, `engine.ts`, `mcp-tools.ts`, `router.ts` and `types.ts`.                                                                                                                                                                                                   |
| Audio, images and profiling | Added `backend/modules/audio-maker/credit-run.ts` and `backend/modules/image-maker/accounting.test.ts`. Updated `backend/modules/audio-maker/{mcp-tools,router,service}.ts`, `backend/modules/image-maker/{mcp-tools,router,service,store}.ts`, and `backend/modules/business-profiler/{mcp-tools,router,service,sources/web-search}.ts`. |
| Operations and verification | Added `backend/scripts/ai-credits.ts` and `backend/modules/ai-credits/README.md`. Updated `backend/.env.example` and the paid-feature fixtures in `backend/modules/mcp-owner/toolkit.test.ts`.                                                                                                                                            |
| Plans and shared record     | Updated `docs/plans/2026-11-20-gcp-cloud-run.md`, `docs/plans/2026-11-21-ai-credit-accounting.md`, this ledger and `../../knowledge/plans/D10 Lite Business Owner MCP Toolkit — 2026-11-20.md`.                                                                                                                                           |

The credit migration was run against a disposable database. Claude's separate work in `CLAUDE.md` and `docs/PAID_FEATURES.md` is outside this change list. No worktree was created.

## Calling setup feedback

- Updated `frontend/src/features/onboarding/steps/SetupStep.tsx` to explain which required input blocks KYC submission on onboarding step 4. The staging form was loading and showed a registration file selected with the GST field empty.

## Company phone numbers

- Updated `backend/modules/calling/{numbers.config.ts,numbers.ts,numbers-router.ts,providers/plivo-numbers.ts,setup-router.ts,ivr-router.ts}`, `backend/modules/payments/features-setup.ts`, `backend/.env.example`, and `frontend/src/features/onboarding/{steps/SetupStep.tsx,phoneNumberApi.ts}`.
- Added `backend/modules/calling/numbers.test.ts` for the approved company rental path and rejection cases.
- Archived the verified company COI in ignored runtime data at `backend/data/platform-kyc/gravatech-coi.pdf`. Its bytes match the Downloads copy.
- Updated `backend/modules/calling/README.md`, `docs/PAID_FEATURES.md` and `../../knowledge/plans/D10 Lite Business Owner MCP Toolkit — 2026-11-20.md` with the provider requirements and local implementation state.
