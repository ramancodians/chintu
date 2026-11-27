# calling module

A bare-minimum, in-process port of the standalone calling service (`calling-service`, which D10
reaches over HTTP through `backend/services/calling-service-client.ts`). It does an outbound call
log and lifecycle, takes provider events in idempotently, and has a pluggable provider. The real
provider is a stub.

## File map

| chintu file                        | Reference (calling-service)                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `../../prisma/schema/calling.prisma` | `prisma/schema.prisma`: `Call`, `CallEvent`, `CallStatus`, `CallDirection`, `CallEndedBy`, `CallDisconnectReason` |
| `call-types.ts`                      | status enums from `prisma/schema.prisma` (the call-_type_ ids in `src/call-types.ts` are out of scope)            |
| `lifecycle.ts`                       | `src/lifecycle.ts`, copied (plus `canTransition` and `durationSecondsOf`)                                         |
| `providers/types.ts`                 | `src/providers/types.ts` (provisioning removed, `tenantId` renamed to `businessId`)                               |
| `providers/mock.ts`                  | `src/providers/mock.ts`                                                                                           |
| `providers/livekit-plivo.ts`         | stub for `src/providers/livekit-plivo.ts`: every method throws "not configured" (see TODO)                        |
| `providers/index.ts`                 | `src/providers/index.ts`                                                                                          |
| `service.ts`                         | `src/calling-service.ts`: `transition`, `prepareCall` + `dial`, `listCalls`, `getCall`; view from `src/events.ts` |
| `router.ts`                          | `src/app.ts` call routes + `src/auth.ts` bearer-secret auth; business scoping like D10 `routes/calls.ts`          |
| `ai-answering.ts`                    | interface only for `src/ai-answering.ts` (`AiAnsweringService`)                                                   |

Not ported: platform clients and tenants, number provisioning and KYC compliance, forwarding, IVR,
voice sessions, recording egress and playback, cost accounting, and outbound event delivery
(`EventDelivery`).

## Lifecycle

`PREPARED → DIALING → RINGING → ANSWERED → COMPLETED | FAILED`. Transitions are monotonic: a call
never moves backwards, and a terminal call only gets missing details filled in. Every transition
writes one `CallEvent` keyed by a unique `providerEventId`, so a replayed webhook or a retried
command is a no-op. `durationSeconds` is stored when the call reaches a terminal status.

## HTTP

User JWT routes. The business is the user's `businessId`, or else the oldest business they own.

- `GET /api/calls` takes `?cursor&limit&direction&status` and returns `{ calls, nextCursor }`.
- `GET /api/calls/:id` returns `{ call }`.
- `POST /api/calls` takes `{ to, displayName? }` and an optional `Idempotency-Key` header (8 or more characters). It returns `201 { call }`.

Provider webhook, authenticated with `Authorization: Bearer $CALLING_WEBHOOK_SECRET`. It returns
503 when the secret is unset.

- `POST /api/calls/webhooks` takes `{ eventId, type, callId | providerCallId, status?, disconnectCode?, disconnectReason?, endedBy?, providerStatus?, failureReason?, occurredAt?, recordingObjectKey? }`.
  It returns `202` when the event is new and `200` when it is a duplicate.
  If `disconnectCode` is sent without a reason, it is mapped with `mapProviderDisconnect`.

## Env

| Var                      | Meaning                                                       |
| ------------------------ | ------------------------------------------------------------- |
| `CALLING_PROVIDER`       | `plivo` (default when Plivo keys + HTTPS base exist), `mock`, or `livekit-plivo` (stub) |
| `CALLING_WEBHOOK_SECRET` | shared secret for `/api/calls/webhooks`; unset means disabled |
| `CALLING_CALLER_ID`      | optional E.164 caller ID for outbound calls                   |

## Mounting (backend/index.ts)

```ts
import { createCallingRouter, createCallingService, createCallingWebhookRouter } from './modules/calling';

const calling = createCallingService(prisma);
app.use('/api/calls/webhooks', createCallingWebhookRouter(prisma, { service: calling }));
app.use('/api/calls', generalLimiter, createCallingRouter(prisma, jwtSecret, { service: calling }));
```

## Business phone number (`numbers.ts`, `numbers-router.ts`, `providers/plivo-numbers.ts`)

Ported from D10 `backend/routes/clinics.ts` (`/calling-settings/number`, `/number/activate`) and
`backend/services/livekit-plivo-provisioner.ts` (Plivo REST helpers, KYC lookup, inventory + rent). LiveKit
SIP wiring is not ported. One `BusinessPhoneNumber` row per business (`calling.prisma`).

Mounted at `/api/calls/number` (before `/api/calls`), user JWT, business owner only:

- `GET /` → `{ number, entitlement, provisioningMode, purchasesEnabled }`
- `GET /available?country=IN&type=fixed&pattern=&region=&limit=` → `{ numbers }` (read-only Plivo search; `pattern` is a prefix of the national number)
- `POST /` `{ phoneNumber }` → `201 { number }`
- `DELETE /` → `{ released: true }`

Search and purchase require an active Calling feature or a qualifying paid plan. Company purchases require
an enabled workspace, GravaTech's approved Plivo application, and the Chintu IVR app. See the
[Calling setup and provider configuration](../../../docs/PAID_FEATURES.md#d10-company-numbers).

## IVR from pre-created audio (`ivr-router.ts`)

Every prompt on a call is a Gemini TTS clip made by `modules/audio-maker` (no `<Speak>`). Mounted at `/api/calls/ivr`
(before `/api/calls`), no JWT; requests must carry Plivo's `X-Plivo-Signature-V2` (HMAC-SHA256 of URL + nonce with
`PLIVO_AUTH_TOKEN`; unsigned requests are allowed only outside production when the token is unset).

- `POST /answer` — set as the number's Plivo answer URL. Looks up an active `BusinessPhoneNumber` by `To`, then returns
  `<GetDigits numDigits=1><Play greeting/></GetDigits><Play fallback/><Hangup/>`; no live menu → `<Hangup/>`.
- `POST /digits/:businessId` — `<Play option/><Play goodbye/><Hangup/>`, or fallback for an unknown key.

The live menu comes from the injected `liveIvr` (audio-maker's `liveIvrForCall`). Calls are not transferred yet.
