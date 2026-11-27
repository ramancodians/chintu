# Paid features: checkout, MCP gating and post-checkout setup

Status as of 2026-11-21. Both parts are **deployed** to the staging VM (https://34-47-254-169.sslip.io):

| Part | Commit | Deploy |
|---|---|---|
| Checkout + Razorpay + MCP restrictions | `d19ad66` | succeeded |
| One-by-one setup of each paid feature | `9ef28a4` | succeeded on re-run (first attempt hit a transient SSH key error) |

## What the owner sees

Onboarding is URL-driven (`/onboarding?step=N`):

1. **Business basics** — find the business on Google.
2. **Business profile** — what we found online.
3. **Choose your features** — checkout. Ticking features and paying creates the business (if new), opens Razorpay, verifies, then moves to step 4. "Continue free" / "Skip" creates the business without paying.
4. **Set up your features** — one screen per paid feature (`?step=4&feature=<id>`), in catalogue order, with a progress bar and "Finish later".
5. **Connect your assistant** — Claude, ChatGPT, Codex or the browser.

If anything is left unset, the dashboard (`/home`) shows a "Finish setting up …" banner linking back to the first pending feature.

## Catalogue and prices

Defined once in `shared/features.ts` (used by backend and frontend). Each purchase covers **30 days** (`FEATURE_TERM_DAYS`); buying again extends from the later of now or the current end date.

| id | Name | Price / 30 days | Notes |
|---|---|---|---|
| `calling` | Calling | ₹699 | |
| `whatsapp` | WhatsApp | ₹599 | |
| `website` | Website | ₹299 | site is published when this activates |
| `instagram` | Instagram | ₹599 | **coming soon**, can't be bought |
| `google_business` | Google Business Listing | ₹299 | |
| `social_content` | Social Content | ₹299 | |
| `accountant` | Accountant | ₹199 | |

Free core (always available): business, bookings, customers, staff, members, knowledge, assistant.

## Payment flow (Razorpay)

- `POST /api/billing/checkout` (owner only) → creates a Razorpay order and a `FeatureOrder` row (status `CREATED`). 400 for coming-soon features, 503 if keys are missing.
- Frontend loads checkout.js (`frontend/src/features/onboarding/billingApi.ts`). Dismissing the modal leaves the business saved and shows "Payment not completed…".
- `POST /api/billing/checkout/verify` → HMAC of `order_id|payment_id`, then a server-side fetch of the payment (order id, amount, currency, status authorized/captured) before activating.
- Webhook `POST /api/payments/webhooks/razorpay` handles `payment.captured`, `order.paid` (activate) and `payment.failed` (mark FAILED). The feature handler runs first and falls through to the customer-payments handler when the order isn't a feature order.
- Activation is idempotent: only the `CREATED → PAID` transition extends terms, so verify + webhook together extend once.
- `GET /api/billing/features` → status of every feature (active, paidThrough).

- The production CSP must allow Razorpay (`backend/config/security-headers.ts`): `checkout.razorpay.com` (script, frame),
  `api.razorpay.com` (frame, connect), `lumberjack.razorpay.com` (connect). Local dev sends no CSP, so only the
  deployed site shows a block here.

Code: `backend/modules/payments/features.ts`, `features-router.ts`, `razorpay.ts`, `router.ts`.

## MCP restrictions

- `McpPrincipal.features` is filled from active `BusinessFeature` rows (`backend/modules/mcp/auth.ts`).
- `toolVisibleTo` hides tools whose feature is inactive (`registry.ts`); the feature → tool mapping lives in `shared/features.ts`.
- A direct call to a locked tool returns `FEATURE_REQUIRED` with the price and `manage_url` (`/onboarding?step=3`) (`executor.ts`).
- `get_connection_context` reports `features.enabled`, `features.locked`, `features.manage_url`.
- REST guards: website publish returns 402 without `website`; buying a phone number needs `calling` (or a legacy paid plan) — `plan-entitlement.ts`.

## Post-checkout setup (step 4)

Completion is checked on the server and stored as `BusinessFeature.setupCompletedAt`. `GET /api/billing/setup` → `[{ id, setupCompleted, ready }]`; `POST /api/billing/setup/:feature/complete` marks it done (409 if not ready).

| Feature | What the owner does | "Ready" when |
|---|---|---|
| Calling | D10-operated workspace: select and assign a local number. Independent business: submit its own registration and GST documents for review, with an optional number preference. | an active number for a D10-operated workspace, or a submitted KYC request for independent-business onboarding |
| WhatsApp | WhatsApp Web QR or Meta Business connect (reuses the WhatsApp page cards) | a CONNECTED web session or account |
| Website | choose the address (slug) and publish | slug set and site published |
| Google Business | Google sign-in via `/api/presence/google` | a `GooglePresenceBinding` exists |
| Social Content | brand kit | a brand kit exists |
| Accountant | GSTIN (validated) or "no GST" | tax number saved |

Independent-business KYC uses `POST /api/calls/setup` (multipart, owner only, active Calling feature). Its documents are stored in private `backend/data/kyc/<businessId>/`. The request starts as `SUBMITTED` and records the number preference for review. Plivo requires customer-specific approval for reseller lines. [Plivo India Number KYC](https://docs.plivo.com/docs/numbers/rent-india-numbers)

### D10 company numbers

D10-operated workspaces use the GravaTech Solutions Private Limited registration. The verified COI is archived at `backend/data/platform-kyc/gravatech-coi.pdf`. `backend/data/` is excluded from Git and the Docker context. Plivo uses its approved compliance application ID for subsequent number purchases.

Configure the private runtime with the following values after carrier setup.

- `D10_LITE_PLIVO_COMPANY_BUSINESS_IDS` lists the workspace IDs whose carrier end user is GravaTech Solutions Private Limited.
- `D10_LITE_PLIVO_COMPANY_COMPLIANCE_ID` identifies the accepted Plivo main-account India local-business application for GravaTech.
- `PLIVO_APP_ID` identifies the enabled main-account voice app whose answer URL is `POST <Chintu public origin>/api/calls/ivr/answer`.
- `D10_LITE_LIVE_NUMBER_PURCHASES=true` enables that path. The owner picks a number, and `POST /api/calls/number` rechecks paid access, inventory, the company application and inbound routing before renting it. An ambiguous result is held for operator review.

A read-only check of the configured Plivo account found one India local-business application for a different legal entity and no voice app configured for the staging IVR URL. Company-number purchase activation is pending. [Plivo Compliance API](https://www.plivo.com/docs/numbers/compliance), [Plivo Numbers API](https://docs.plivo.com/docs/numbers/phone-numbers)

Frontend: `frontend/src/features/onboarding/steps/CheckoutStep.tsx`, `SetupStep.tsx`, `setupApi.ts`, `OnboardingPage.tsx`; banner in `frontend/src/pages/Home.tsx`.

## Data model

`backend/prisma/schema/payments.prisma`; migrations `20261120200731_feature_checkout`, `20261120203631_feature_setup` (applied by `prisma migrate deploy` on container start).

- `FeatureOrder` — businessId, userId, features (JSON), amountMinor, currency, status `CREATED|PAID|FAILED`, razorpayOrderId (unique), razorpayPaymentId, paidAt.
- `BusinessFeature` — businessId + featureId (unique), paidThrough, lastOrderId, setupCompletedAt.
- `CallingSetupRequest` — one per business: legal name, document type, file paths/names, requestedNumber, status, submittedAt.

## Testing done

Local end-to-end in the browser with the Razorpay **test** keys (same `rzp_test` keys as D10, no env change needed), test card + OTP:

- Order PAID (₹2,095), five features active for 30 days.
- Calling KYC submitted with both files on disk and a requested number; zero numbers rented.
- Accountant GSTIN saved; website published at the chosen slug; social content brand kit saved.
- WhatsApp left pending (needs a phone to scan the QR) → dashboard banner appeared.

After deploy: health ok, `/api/billing/setup` and `/api/calls/setup` return 401 (route present), live bundle contains the setup step. **No payment has been made on the deployed site yet.**

Not tested: Google Business setup (no `GOOGLE_BUSINESS_*` locally), completing WhatsApp, the webhook path (localhost can't receive it).

## Open items

1. **Razorpay webhook** — configure `payment.captured` and `order.paid` at `/api/payments/webhooks/razorpay` on the active deployment origin. Use `https://chintu.co` after the VPS cutover. Until the webhook is configured, features activate through the browser verify call. [VPS deployment runbook](runbooks/deploy.md)
2. **Google Business** — set `GOOGLE_BUSINESS_CLIENT_ID` / `GOOGLE_BUSINESS_CLIENT_SECRET` on the VM; until then that screen only offers "Finish later".
3. **Number activation** — obtain an approved GravaTech application and a staging voice app for company-operated workspaces. Self-serve reseller purchase after customer-specific approval still needs its own integration.
4. **Renewals** — terms just expire after 30 days; no reminder, auto-renew or subscription.
5. **Manage features after onboarding** — buying more goes through `/onboarding?step=3`; there's no dedicated billing page.
6. Known pre-existing bug: picking a Google listing on step 1 and then pressing "Change" keeps that listing's phone and address.
