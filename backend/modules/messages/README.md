# messages

A bare-minimum conversations and messages module that works the same on every channel. It is adapted from D10's
`Conversation` / `Message` models (`../d10/backend/prisma/schema.prisma`) without the WhatsApp/Meta platform
machinery: no accounts, no contact table, no sequencing leases, no webhook ledger.

## Schema (`prisma/schema/messages.prisma`)

- `Conversation`: `businessId`, `channel` (WHATSAPP | SMS | WEB | INTERNAL), `contactPhone` (the contact's address
  on the channel: E.164 for phone channels), `contactName?`, `customerId?`, `status` (OPEN | CLOSED),
  `lastMessageAt`. Unique on `(businessId, channel, contactPhone)`.
- `Message`: `conversationId`, `direction` (INBOUND | OUTBOUND), `author` (CONTACT | STAFF | AI | SYSTEM),
  `authorUserId?`, `body`, `status` (RECEIVED | QUEUED | SENT | DELIVERED | READ | FAILED),
  `providerMessageId?` (unique), plus sent/delivered/read/failed timestamps.

Cross-module ids (`businessId`, `customerId`, `authorUserId`) are plain strings, not relations.

## Mount

```ts
import { createMessagesRouter } from './modules/messages';
app.use('/api/messages', generalLimiter, createMessagesRouter(prisma, jwtSecret));
```

To share one service with other modules (for example so `ai` can register an auto-reply), build it once and pass it in:

```ts
const messages = new MessagesService(prisma, {
  onInbound: async ({ conversation, message }, svc) => {
    /* ... */
  },
});
app.use('/api/messages', generalLimiter, createMessagesRouter(prisma, jwtSecret, messages));
```

## API (user JWT; scoped to the caller's `User.businessId`)

| Method | Path                          | Body / query                                                 |
| ------ | ----------------------------- | ------------------------------------------------------------ |
| GET    | `/conversations`              | `?channel=&limit=&cursor=` → `{ conversations, nextCursor }` |
| GET    | `/conversations/:id`          | `?limit=&before=` → `{ conversation, messages, nextCursor }` |
| POST   | `/conversations/:id/messages` | `{ body }` → `{ message }`                                   |
| POST   | `/conversations`              | `{ channel, contactPhone, contactName?, customerId?, body }` |

Messages come back in chronological order. Pass `nextCursor` as `before` to load older messages.

## Channels

`channels/types.ts` defines `ChannelAdapter.send(message) → { providerMessageId }`. If you configure no adapter,
`LogChannelAdapter` is used: it logs the message and returns a fake id. An outbound message is saved as `QUEUED`,
handed to the adapter, then marked `SENT` (or `FAILED` with `failureMessage`). `channels/whatsapp.ts` is the WHATSAPP channel (see below).

## WhatsApp (two providers per business)

Wired in `backend/index.ts` via `createWhatsAppProviders(prisma)`; the adapter replies on the provider the contact
last wrote in on, otherwise prefers Meta over WhatsApp Web.

- **WhatsApp Web** (`channels/whatsapp-web.ts`, `whatsapp-web-auth-store.ts`): Baileys linked device, QR pairing.
  Ported from D10 `services/whatsapp-web.service.ts` + the inbox/send parts of `whatsapp-web-operations.ts`. Creds and
  Signal keys are encrypted in `WhatsAppWebSession` / `WhatsAppWebAuthKey`; connected sessions are restored on boot.
  No cross-process lease (D10 used a Postgres advisory lock): run one API process per database.
- **Meta WhatsApp Business** (`whatsapp-meta-onboarding.ts`, `whatsapp-meta-accounts.ts`, `whatsapp-meta.ts`):
  Embedded Signup → long-lived token (encrypted in `WhatsAppAccount`) → subscribe + register the number. Inbound
  webhook is routed by `phone_number_id`. Ported from D10 `services/whatsapp-onboarding/*`,
  `services/whatsapp-platform/{meta-client,normalize-webhook,types}.ts`, `routes/whatsapp{,-accounts}.ts`.

Routes (`whatsapp-router.ts`, owner of the business only):

| Method | Path                                     | Notes                                                   |
| ------ | ---------------------------------------- | ------------------------------------------------------- |
| GET    | `/api/messages/whatsapp/web/status`      | `{ status, qrDataUrl, connectedAt, error }`             |
| POST   | `/api/messages/whatsapp/web/start`       | starts pairing; poll status for the QR                  |
| POST   | `/api/messages/whatsapp/web/disconnect`  | logs the device out, erases creds                       |
| GET    | `/api/messages/whatsapp/meta/signup-url` | `?timezone=` → Meta OAuth URL + signed 15-min state     |
| POST   | `/api/messages/whatsapp/meta/connect`    | `{ code, state, timezone, wabaId?, phoneNumberId? }`    |
| GET    | `/api/messages/whatsapp/meta/callback`   | Meta redirect target (no JWT; state is the auth)        |
| GET    | `/api/messages/whatsapp/meta/status`     | sanitized account                                       |
| POST   | `/api/messages/whatsapp/meta/disconnect` |                                                         |
| GET    | `/api/messages/whatsapp/webhook`         | Meta verify handshake (`WHATSAPP_WEBHOOK_VERIFY_TOKEN`) |
| POST   | `/api/messages/whatsapp/webhook`         | raw body, `X-Hub-Signature-256` with the app secret     |

Env: see the WhatsApp block in `backend/.env.example`. Frontend: `frontend/src/features/whatsapp` (`/whatsapp`).

## Service

`MessagesService`: `listConversations`, `getConversation`, `sendOutbound`, `startConversation`, `recordInbound`
(finds or creates the conversation by business + channel + contact, skips duplicates by `providerMessageId`, then runs
`onInbound`), `updateStatusByProviderId` (for provider status callbacks), and `setOnInbound`.
