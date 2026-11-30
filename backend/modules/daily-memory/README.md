# daily-memory

Nightly conversation memory for each business, in the style of Hermes memory: a short `MEMORY.md` index plus
organised notes. When someone asks the Assistant about past conversations, it reads the memory instead of going
through every message. No D10 equivalent.

## Schedule

- System job, **not** an Organiser job. It does not count toward the owner's 5 Organiser jobs.
- Runs on BullMQ queue `daily-memory` on `REDIS_URL`, with one job scheduler `daily-memory-nightly`: `0 3 * * *`,
  tz `Asia/Kolkata`. `upsertJobScheduler` is idempotent, so each boot re-registers the same single schedule.
- Each run takes **yesterday** (India calendar day, 00:00 to 24:00 IST). It finds the businesses that had any
  customer-facing message or call that day and processes them `businessConcurrency` (3) at a time.
- Each business logs one line (`[daily-memory] <id> <date> ok|empty|failed …`). A failure in one business never
  stops the others.
- All knobs live in `config.ts`: cron, timezone, caps and chunk size. There are no env vars.
- If Redis is down, the backend keeps running and the job doesn't fire. The script still works.

## Sources (`collect.ts`)

| Source | What is read |
| --- | --- |
| `messages`: `Conversation` / `Message` | WHATSAPP, SMS and WEB, inbound and outbound, with author (customer / staff / AI) and failed sends. INTERNAL threads (Organiser / Data Gatherer notes) are skipped. |
| `calling`: `Call` | Direction, number, display name or purpose, status, duration and disconnect reason. |
| Calling Service read bridge (`mcp-call-bridge`) | The stored call summary, when the business is bound with `read_transcript`. This is wired in the server only. |
| In-app Assistant chat | **Not a source.** It isn't persisted server-side: the client sends the history on each `/api/ai/run`. |

## Summariser (`summarise.ts`)

- Uses the shared agent LLM (DeepSeek v4.1 Flash via OpenRouter, `modules/ai/adk.ts` `generateText`).
- The transcript is split into chunks of about 24k characters on thread boundaries (at most 8 chunks). Each chunk
  returns JSON: summary, topics, people, requests, follow_ups, complaints and decisions. The chunk results are then
  merged locally.
- With no `OPENROUTER_API_KEY`, or if every chunk fails, a deterministic activity list is written instead
  (`fallback: true`).

## Vault layout (`vault.ts`)

The notes live in the business's knowledge-base vault (`KNOWLEDGE_BASE_ROOT/<businessId>/`), through `KnowledgeStore`:

```
memory/
  MEMORY.md                 What to know now (open follow-ups from the last 7 days, recurring customers) + index
  daily/2026-11-29.md       Overview, follow-ups, requests, complaints, decisions, people, topics (frontmatter: counts, open_items, model)
  people/Ravi Kumar.md      Frontmatter name/phone/first_seen/last_seen/days + one <!-- day:YYYY-MM-DD --> block per day
  topics/Delivery delay.md  Same day blocks
```

- **Idempotent per (business, date).** A re-run overwrites the daily note and replaces that date's blocks. It also
  removes the date's block from any person or topic that no longer appears, and deletes a note once it has no blocks
  left.
- `MEMORY.md` is rebuilt from the notes on every run.
- People are matched by phone first, so a renamed contact keeps one note.

## Reading it back

- Assistant tool `memory_recall {query?, date?}` (`assistant-tools.ts`, registered before `createAiEngine`) returns
  the `MEMORY.md` body plus up to 6 relevant notes: the given date's daily note, then keyword matches, falling back
  to the last 2 days.
- In-app Assistant: `/api/ai/run` prepends a system message holding a MEMORY.md excerpt of at most 1,500 characters
  (the `systemContext` option on `createAiRouter`).
- MCP: `recall_conversation_memory` (`biz:communications:read`, read-only).
- Calls: the live phone reception path doesn't use the shared engine yet. To give it memory, add one line calling
  `getMemoryExcerpt(businessId)` in its prompt.
- Tenancy: `businessId` comes only from `ToolContext`, the MCP principal or the scheduler, never from arguments.

## Manual run

```
bun run backend/scripts/daily-memory.ts --business <id> --date 2026-11-29
bun run backend/scripts/daily-memory.ts --date 2026-11-29     # every business active that day
```

## Storage note

There is no migration: everything is vault Markdown, with metadata in frontmatter. The vault must sit on a
persistent volume (see `knowledge-base/README.md`). Unlike `Business Profile.md`, memory notes cannot be regenerated
from other rows once old messages are gone.
