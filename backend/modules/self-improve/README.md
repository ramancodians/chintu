# self-improve

The **Self-Improving Agent** works every night without being asked. For each business that had activity in the last 24h, it reads what happened and makes a few small, evidence-backed edits so Chintu works better for that business. It edits the business's skills file, FAQ answers, memory notes and business description. Sensitive edits wait for the owner to approve them. It is the only agent on **Claude Opus 5.5** (`anthropic/claude-opus-5.5` via OpenRouter, Raman 2026-11-30). Every other agent stays on DeepSeek v4.1 Flash.

## What it edits

| Target | Where | Notes |
| --- | --- | --- |
| `SKILL` | vault `skills/SKILLS.md` | Chintu's per-business skills and instructions. The Assistant reads it on every run (`registerSystemPromptAddendum` in `backend/index.ts`). |
| `FAQ` | `BusinessKnowledgeEntry` (kind `FAQ`) + `BusinessKnowledgeRevision` (actor `agent:self-improve`) | The existing owner-approved answers that MCP `search_business_knowledge` serves. It never touches PRICE / POLICY / SERVICE_AREA entries. |
| `MEMORY` | vault `memory/MEMORY.md`, `memory/people/*.md`, `memory/topics/*.md` | Written by daily-memory (03:00 IST). Daily files are history, so it only reads them. Everything works when no memory files exist yet. |
| `BUSINESS_DESCRIPTION` | `Business.about` | Tightens the text and never embellishes it. |

It never edits the call agent instructions (`calling/agent.md`), because they are global and not per business. It also never edits `persona.md`, which the data-gatherer regenerates.

## Run

- **Schedule:** BullMQ queue `self-improve` on `REDIS_URL`. A repeatable `sweep` runs at `0 4 * * *` Asia/Kolkata, one hour after daily-memory. The sweep queues one `run-<businessId>-<IST date>` job per business with messages, calls or assistant runs in the last 24h. Its own INTERNAL notes are excluded, so a note never triggers another run. Worker concurrency is 2, and a sweep covers at most 50 businesses.
- **Manual:** `bun scripts/self-improve.ts <businessId> [--dry-run]`, or `POST /api/self-improve/run` (owner only, the caller's business). A business can be run manually at most once every 6h.
- **Inputs (bounded):**
  - messages from the window (customer / team / AI), flagged UNANSWERED / COMPLAINT / ESCALATED_TO_TEAM
  - guardrail warn and block events
  - call metadata (transcripts are not stored, so call content arrives through daily memory)
  - assistant run errors
  - the business profile and services
  - FAQ entries
  - the current skills file
  - memory notes and the latest 2 daily memory files
  - `self-improve/LEARNINGS.md`
- **One Opus call per business:**
  - Input is trimmed to 30k estimated tokens, and `max_tokens` is 6k.
  - The worst case is about $0.24 per business.
  - Daily budget: once today's IST spend passes $10, the sweep and runs stop.
  - Each run's tokens and cost go on `SelfImprovementRun` and the `[self-improve]` log line. Supplier cost also goes through `recordAiSupplierCost` (payer `d10`). Businesses are not charged credits.
- **Offline:** without `OPENROUTER_API_KEY` the run is SKIPPED. Opus is not called and nothing changes.

## Policy (`policy.ts`, enforced in code)

1. **Evidence or drop:** every change must cite a `source_id` from the inputs plus a quote of at least 3 words that really occurs in that source. Changes without one are dropped.
2. **Proposal, not auto-apply, when:**
   - the model labels the change as price / hours / phone / address / legal / medical / payment, or
   - the added or removed lines match those patterns (₹, times, weekdays, phone numbers, emails, pincodes, UPI / IFSC / bank, refund / guarantee / licence, diagnosis / cure / treatment), or
   - an FAQ / description change has no business-side evidence (team message, memory, business profile).
3. **Safety:** a change that removes or rewrites a safety, privacy, consent, escalation or guardrail line, or that the model labels `safety`, is dropped.
4. **No repeats:** a change identical to one the owner rejected or reverted in the last 90 days is dropped.
5. **Size limits:** at most 8 changes per run. The description is capped at 1,200 chars and FAQ answers at 2,000.
6. **Tenancy:** `businessId` comes only from the job, the script argument or the authenticated owner. Nothing in the model output selects a business.

## Versioning and owner surface

- Every change is a `SelfImprovementChange` row holding the full before and after, the summary, the reason, the verified evidence, the category and why it is sensitive.
- Its status is APPLIED, PROPOSED, APPROVED, REJECTED, REVERTED or CONFLICT.
- A revert restores `before` only if the target still equals `after`. Approving a change applies it only if the target still equals `before`. When the target has changed in either case, nothing is overwritten.
- MCP (owner only):
  - `list_self_improvements`
  - `prepare_self_improvement_revert`
  - `prepare_self_improvement_approve` (`decision: approve | reject`)
  - Writes go through `commit_operation`.
- REST: `GET /api/self-improve/changes`, `POST /api/self-improve/run`.
- After each run that changed or proposed something, a note goes to the owner's INTERNAL thread `self-improve:<ownerUserId>`: "Chintu learned 3 things today".

## Learning loop

`self-improve/LEARNINGS.md` (vault, per business) is read first on every run. Each run appends what it applied, proposed and dropped, plus its own observations. Owner approvals, rejections and reverts are appended as well, so the agent stops repeating changes the owner did not want. The file is capped at 20k chars, and the oldest sections are dropped first.

## Schema

`prisma/schema/self-improve.prisma`: `SelfImprovementRun`, `SelfImprovementChange`. Migration `20261130150000_self_improvement` is additive (2 tables plus indexes).
