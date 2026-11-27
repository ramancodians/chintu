# payments

A business recording and collecting money from customers: manual entries (cash, UPI, card, ...) and Razorpay
payment links. Ported from labdash-app's payments/collections; lite has no invoices or customers tables yet, so
the payer is plain fields and an invoice is a free-form `reference`.

## Source map

| d10-lite                           | labdash-app                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `prisma/schema/payments.prisma`    | `prisma/schema.prisma`: `model Payments`, `enum PAYMENT_TYPES`, `model LabPayment` (`razorpay_payment_id @unique`)        |
| `service.ts` `recordPayment`       | `controllers/payments.ts` `POST /record` (receipt id `PAY-n`)                                                             |
| `service.ts` `updatePayment`       | `controllers/payments.ts` `PUT /:collectionId`                                                                            |
| `service.ts` `deletePayment`       | `controllers/payments.ts` `DELETE /:collectionId`                                                                         |
| `service.ts` `listPayments`        | `controllers/payments.ts` `GET /all-payments`, `/list`, `/list-by-invoice`, `/ledger/collections` (one filtered endpoint) |
| `service.ts` `getReceipt`          | `controllers/payments.ts` `GET /receipt/:paymentId`                                                                       |
| `service.ts` `createPaymentLink`   | `controllers/invoice.ts` online payment + `services/razorpay.ts` `createRazorpayOrder`                                    |
| `service.ts` `handleWebhook`       | `controllers/razorpay.ts` `POST /webhook` (`payment.captured`, order/payment id lookup)                                   |
| `razorpay.ts`                      | `services/razorpay.ts` (REST + Basic auth instead of the SDK; HMAC-SHA256 + `timingSafeEqual`)                            |
| `router.ts`                        | `controllers/payments.ts` router, zod instead of ad-hoc checks                                                            |
| `frontend/src/features/payments/*` | `client/src/UI/RecordPayment.tsx`, `client/src/clientAPI/paymentsAPI.ts`, `client/src/Pages/PublicInvoicePayment.tsx`     |

Dropped: invoice `amount_received` recalculation, lab audit log, WhatsApp "payment received" message, Labyx import
guards, subscriptions/plans/customers.

## Schema

- `Payment`: `businessId`, `amount` (Int, paise), `currency` (`INR`), `mode` (CASH | UPI | CARD | BANK_TRANSFER |
  CHEQUE | ONLINE | OTHER), `status` (PENDING | PAID | FAILED | REFUNDED), `payerName`, `payerPhone?`, `reference?`,
  `notes?`, `receiptNumber` (`PAY-n`, unique per business) + `receiptSeq`, `provider?` (`razorpay`),
  `providerOrderId?` (Razorpay payment link id `plink_...`, unique), `providerPaymentId?` (`pay_...`, unique),
  `paymentLinkUrl?`, `createdByUserId`, `paidAt?`.
- `PaymentReceiptCounter`: per-business sequence, incremented in the same transaction as the insert (labdash used
  `count + 1`, which repeats numbers after a delete).

## Mount

```ts
import { createPaymentsRouter, createPaymentsWebhookRouter, PaymentsService } from './modules/payments';

const payments = new PaymentsService(prisma);
// BEFORE app.use(express.json()): the signature covers the raw body bytes.
app.use('/api/payments/webhooks/razorpay', createPaymentsWebhookRouter(prisma, payments));
app.use(express.json({ limit: '5mb' }));
// ...
app.use('/api/payments', generalLimiter, createPaymentsRouter(prisma, jwtSecret, payments));
```

## API (user JWT; scoped to the caller's `User.businessId`, else their oldest owned business)

The payer is a customer of the business. Payment has no customer column: give `payerName` (+ `payerPhone`), or
`customerId` to fill them from that Customer (explicit fields win). `?customerId=` on the list matches payments by the
customer's phone (else exact name).

| Method | Path           | Body / query                                                                                                                                 |
| ------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/`            | `?mode=&status=&from=&to=&q=&customerId=&limit=&cursor=` → `{ payments, nextCursor, summary }`                                               |
| POST   | `/`            | `{ amount, mode, payerName or customerId, payerPhone?, reference?, notes?, paidAt?, currency? }` → `{ payment }` (PAID)                      |
| POST   | `/links`       | `{ amount, payerName or customerId, payerPhone?, reference?, notes?, description?, notifySms? }` → `{ payment }` (PENDING, `paymentLinkUrl`) |
| GET    | `/:id`         | → `{ payment }`                                                                                                                              |
| PUT    | `/:id`         | any of `amount, mode, status, payerName, payerPhone, reference, notes, paidAt` → `{ payment }`                                               |
| DELETE | `/:id`         | → `{ success: true }`                                                                                                                        |
| GET    | `/:id/receipt` | → `{ receipt }` (PAID/REFUNDED only; `business` header incl. `taxNumber`, payer, amount, mode, recorded by)                                  |

Amounts are integers in paise. `summary` covers the whole filtered set (not just the page): `paidAmount`,
`pendingAmount`, `refundedAmount`, counts and PAID amount `byMode`.

Online payments: amount, mode and paid date are owned by Razorpay; only `REFUNDED` can be set by hand, and a paid
online payment cannot be deleted. `POST /links` answers **503 "Online payments not configured"** when the keys are unset.

### Webhook — `POST /api/payments/webhooks/razorpay`

Verifies `X-Razorpay-Signature` (HMAC-SHA256 of the raw body with `RAZORPAY_WEBHOOK_SECRET`; 503 if unset, 400 if
wrong). Handles `payment_link.paid` and `payment.captured` → PAID (amount/currency checked, idempotent), and
`payment_link.expired` / `payment_link.cancelled` → FAILED. Unknown payments/events answer 200 so Razorpay stops
retrying. In the Razorpay dashboard subscribe to `payment_link.paid`, `payment_link.expired`,
`payment_link.cancelled` and `payment.captured`.

## Env

- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` — payment links (manual recording works without them).
- `RAZORPAY_WEBHOOK_SECRET` — webhook signature.

## Feature checkout (the business paying D10 Lite)

`features.ts` + `features-router.ts`, mounted at `/api/billing`. Catalogue, prices and the MCP tools each feature
unlocks live in `shared/features.ts`. `POST /checkout { features }` creates a Razorpay order and a `FeatureOrder`;
the browser pays with checkout.js; `POST /checkout/verify` checks the signature, fetches the payment and activates.
The shared webhook tries feature orders first (`payment.captured`, `order.paid`, `payment.failed`). Activation
extends each `BusinessFeature.paidThrough` by 30 days from max(now, paidThrough), once per order. MCP principals
carry `features`; `modules/mcp/registry.ts` hides tools whose feature is not active. In the Razorpay dashboard also
subscribe the webhook to `payment.captured` and `order.paid`.
