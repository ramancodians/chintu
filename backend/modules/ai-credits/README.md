# AI credits

Each business has one credit account in the Chintu database. The ledger records credit grants, reservations, settlements and releases. One job groups supplier attempts with the owner's receipt. Supplier amounts in the pilot are provider evidence or estimates. Unknown amounts stay blank. The [business requirements](../../../docs/plans/2026-11-21-ai-credit-accounting.md) describe the product rules.

## Use from Claude, Codex or browser MCP

| Tool                       | What it returns                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `get_ai_credit_balance`    | Available, held, granted and spent credits for the business.                             |
| `list_ai_credit_activity`  | Paginated grants, holds, charges and releases.                                           |
| `estimate_ai_credit_job`   | Price and maximum credits for a feature and quantity. Estimates do not hold credits.     |
| `get_ai_credit_receipt`    | Status, units and charge for a specific job. Pending charges are unknown until resolved. |
| `get_my_ai_credit_receipt` | The originating operator's receipt on a connection with AI access.                       |

Owners and authorized managers need `biz:billing:read` for the balance and activity. Staff with billing scope can look up their own receipts. Operators with `biz:ai:use` can estimate within their feature permissions. The corresponding signed-in REST reads are `GET /api/ai-credits/{balance,activity,estimate,receipts/:jobId}`.

For a paid request, estimate first, ask the owner or authorized operator to approve the maximum, then pass `idempotency_key` and `max_credits` to the generation tool. Direct REST clients use `Idempotency-Key` and `X-D10-Max-Credits` headers. Use the same actor, key and inputs to check a retry. A completed retry returns a receipt and any saved references. Existing media can be opened through `list_images` or `list_call_audio`. The ledger does not store the generated assistant reply. Ordinary MCP actions such as reading bookings do not use D10 AI credits.

The service enforces the limit submitted by the authenticated connection. The pilot relies on the connected assistant to obtain the human's confirmation. A server-side human approval step is a separate release decision for general paid use.

## Rollout

1. Apply `20261121120000_ai_credits` to the approved Chintu database with the existing deployment migration flow. The present VM staging image runs `prisma migrate deploy` before startup. A future Cloud Run release needs the same constraints in its PostgreSQL migration chain.
2. Keep `D10_LITE_AI_CREDIT_MODE=shadow` while checking coverage. The assistant, generated brand images, generated IVR audio, and business-linked profile builds record usage without deductions. Image and audio agent planning is recorded inside the same job as asset generation. Profile builds before a business exists cannot belong to a business statement.
3. Before pilot deductions, approve a feature rate card and business cohort. Set `D10_LITE_AI_CREDIT_MODE=pilot`, `D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS` to their comma-separated IDs, and `D10_LITE_AI_CREDIT_RATE_CARD` to JSON with a `version` and a `rates` map of feature names to approved whole-credit amounts. Use a stable `D10_LITE_AI_CREDIT_FINGERPRINT_SECRET` or keep `JWT_SECRET` stable across retries. Give the cohort a bounded grant. A pilot rate applies to `assistant_text`, `image_1k`, `image_2k` and `ivr_audio` once configured. Unpriced pilot features are unavailable for paid execution. `profile_refresh` stays in shadow. Live AI calls and transcription report unavailable in the price tool.
4. Enable paid media only with verified persistent storage and a single active writer for each business. The current VM mounts the existing data volume. The Cloud Run plan needs durable media storage before paid media is enabled there. No dedicated billing service or scheduled job is needed for these credit tools.

## Operator commands

Run from `backend` with `DATABASE_URL` pointing to the approved Chintu database. These are administrative commands and are outside customer MCP. Use an internal operator ID, a unique grant reference, and a short reason without customer details.

```sh
bun scripts/ai-credits.ts grant --business BUSINESS_ID --credits 100 --operator OPERATOR_ID --reference PILOT_BATCH_ID --reason "Pilot allowance"
bun scripts/ai-credits.ts export --business BUSINESS_ID --from 2026-11-01 --to 2026-12-01
bun scripts/ai-credits.ts resolve-failed --business BUSINESS_ID --job JOB_ID --operator OPERATOR_ID --reason "Verified no deliverable"
bun scripts/ai-credits.ts resolve-delivered --business BUSINESS_ID --job JOB_ID --units 2 --operator OPERATOR_ID --reason "Verified two saved images"
```

The grant amount above is an example. Reusing its reference with identical details returns the original grant. Export dates are UTC and the end is exclusive. The export is for finance and includes supplier evidence by currency and payer. Verify provider bills and any exchange rate used when closing the month. The operator can resolve a pending job after 30 minutes once its outcome is verified. `resolve-failed` releases the hold. `resolve-delivered` uses the original price and releases the unused credits. Both record an audited settlement. Customer purchases, recurring allowances, expiry and automatic top-ups are future work.
