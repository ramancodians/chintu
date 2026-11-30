# on-behalf

Chintu phones or WhatsApps people **for** the business user.

| Tool (in-app Assistant + Organiser runs)               | Does                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `call_contact` `{ contact_id, message, confirmed }`    | Outbound call from the business number; `message` is spoken (Gemini TTS) |
| `message_contact` `{ contact_id, message, confirmed }` | WhatsApp from the business's WhatsApp (Meta or WhatsApp Web)             |

Rules:

- Recipients come only from the business's contact book (`modules/contacts`, `getBusinessContact`). The model passes a
  contact id, never a phone number.
- `confirmed: true` is required. In chat the Assistant reads back recipient + exact words and waits for a yes; an
  Organiser run counts the scheduling conversation as the approval.
- Calls go through `CallingService.startOutboundCall` and messages through `MessagesService` (author `AI`), so the
  Guardrail Agent still checks recipient, rate limits and quiet hours.
- Same contact + same words within 10 minutes reuse one idempotency key, so a model retry never dials twice.

Reminders to the user themselves don't use these tools: an Organiser job with `deliver: call | whatsapp` phones or
WhatsApps the creator's **verified** `User.phone` when it fires (wired in `backend/index.ts`). The in-app message is
always kept as the record and the fallback.
