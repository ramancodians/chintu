# data-gatherer

The **Aggressive Data Gatherer**: a persistent, upfront onboarding agent for business owners who signed up for Chintu. It works out every aspect of the business through follow-up calls and WhatsApp messages, fills a 15-item onboarding checklist, and keeps a Markdown business persona (`persona.md` in the business's knowledge-base vault) so the other Chintu agents can help the owner better. Persona: male, Hinglish, direct and pushy, and it always says why it needs each item. It never tricks anyone. Prompt: `DATA_GATHERER_SYSTEM_PROMPT` in `prompt.ts`.

## Checklist (`checklist.ts`)

Computed live from existing models. Each item has a status (missing / partial / done), a source and a "why we need it" line:
business name (`Business.name`), address + Google place (`address`, `placeId`), what the business does + industry
template (`industry`, `about` or the owner's answer), services/prices (`Service`), hours (`BusinessSettings`, `BusinessWeeklyHours`),
staff (`Staff`), customers (`Customer` ≥10, or the owner's top-customers answer), contact upload (≥25 customers with phone),
WhatsApp (`WhatsAppAccount` / `WhatsAppWebSession`), messages history (inbound WhatsApp `Conversation`), email (`Business.email`),
website (`BusinessWebsite.published` / `Business.website`), brand kit (image-maker `brand.json`), payments (paid `BusinessFeature` /
active `BusinessPlanSubscription`), permissions (active `McpGrant`). Owner answers from calls go into `GathererState.answers`.
They only fill items that have no structured home, and they usually count as `partial`. Grants and connections are never
done by voice. The owner gets the in-app link (`/onboarding?...`) instead.

## Outreach engine

- **Queue:** BullMQ queue `data-gatherer` on `REDIS_URL` (`scheduler.ts`). This is separate from the Organiser's queue, so it never counts toward the owner's 5 Organiser jobs. Postgres `GathererAction` rows with status `SCHEDULED` are the source of truth. Each one is a delayed job `action-<id>`. A repeatable `sweep` job runs every 30 minutes: it enrols onboarded businesses from the last 30 days whose owner has a verified phone, and it re-plans.
- **Calls:** `planNext` keeps exactly one CALL scheduled, at the next allowed slot (`time.ts nextCallSlot`). When the job fires, `fireAction` claims the row, re-checks every guardrail and dials through the calling service (`startOutboundCall` with an ephemeral opening audio and the Chintu reception number as caller ID). It then schedules a WhatsApp follow-up 15 minutes later and plans the next call.
- **Call conversation:** Plivo's answer callback (`/api/calls/plivo/answer/:callId`) asks the injected `answerOverride` hook first. For a Gatherer call that hook returns `<GetInput inputType="dtmf speech" language="en-IN">` with the opening line. Each result posts to `/api/calls/ivr/gatherer/turn/:callId` (`calling/ivr-router.ts`, Plivo-signed). `callTurn` handles it: digit 9 opts the owner out, and so does a spoken stop. Otherwise the LLM reads the turn (JSON `reply` / `saved` / `end_call`), the answers are saved, the persona is refreshed and the reply is spoken back. The call allows at most 14 turns and 2 silences. Answers are taken once (no read-back); details the owner volunteers for any other open voice item are saved too. The hangup callback marks the action COMPLETED or FAILED and plans the next call.
- **Voice:** Gemini TTS through OpenRouter (`synthesizePhonePcm` from audio-maker, male voice), injected from `backend/index.ts`. Clips are kept in memory for 10 minutes and served from `GET /api/calls/gatherer-audio/:token.wav` (`audio.ts`). They never go into the owner's audio-maker clip library.
- **WhatsApp:** messages go through the messages module from the platform WhatsApp business (`whatsApp.d10.businessId` or `CHINTU_WHATSAPP_BUSINESS_ID`) to the owner's phone. With no platform sender, for example in local dev, they go to the owner's in-app INTERNAL conversation `data-gatherer:<userId>`.
- **LLM:** the shared text agent model (DeepSeek v4.1 Flash on OpenRouter, provider sorted by price), used through `modules/ai/adk.ts generateText` (`llm.ts`). Without `OPENROUTER_API_KEY`, every LLM step uses a deterministic fallback.

## Guardrails (enforced in code)

| Guardrail                                                                                  | Where                                                                                                  |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Global kill switch per environment (`enabledIn`: dev on, staging/prod **off**)             | `config.ts`; checked in `guard`, `planNext`, `sweep`, `answerCall`, `callTurn`                         |
| Per-business pause (supervisor pause always wins, never self-resumes)                      | `pause` / `resume` in `service.ts`                                                                     |
| Owner only: the destination is always the owner's verified `User.phone`, never an argument | `ownerContact`, used by `fireAction`. No API accepts a phone number                                    |
| Calls only 10:00–19:00 Asia/Kolkata                                                        | `time.ts insideCallingWindow` / `nextCallSlot`, plus `guard` at fire time                              |
| ≥2h between calls, ≤3 calls/day, ≤2 WhatsApp/day                                           | `guard` (SQL counts of attempts per IST day) + `nextCallSlot`                                          |
| Never on a day the owner said stop                                                         | `GathererState.lastStopAt`, checked in `guard` + `nextCallSlot`                                        |
| Press-9 notice at the start of every call                                                  | `openingLine` (`OPT_OUT_NOTICE`)                                                                       |
| Press 9 (or a spoken stop) = permanent opt-out, all jobs cancelled, timestamp recorded     | `callTurn` → `optOut` → `cancelScheduled` (rows CANCELLED + Redis jobs removed)                        |
| WhatsApp STOP / रुको / band karo = opt-out                                                  | `config.ts isStopMessage` + `handleOwnerStop`, wired via `messages.setOnInbound` in `backend/index.ts` |
| Opt-out lasts until the owner turns it back on                                             | `resume` refuses non-owners when OPTED_OUT (REST + MCP)                                                |
| Done means done                                                                            | `planNext` / `fireAction` → `markDone` (DONE + cancel everything)                                      |
| No credentials: answers that look like OTPs, passwords, PINs or card numbers are dropped   | `saveAnswers` (`SECRET_LIKE`)                                                                          |
| No dark patterns, transcripts are data                                                     | `DATA_GATHERER_SYSTEM_PROMPT` + `<data>` wrapping in every prompt                                      |

## Accountability

Every decision writes a `GathererAction` row: type, scheduled/executed time, `reason` (the agent's justification), `targetItems`, `outcome`, `costUsd`, `actor`, `callId`/`messageId` and `details` (transcript, message body). The table covers CALL, WHATSAPP, CALL_TURN, CHALLENGE, PAUSE, RESUME, OPT_OUT, PERSONA and SKIP.

- MCP (`biz:gatherer:read` | `biz:gatherer:write`): `get_gatherer_status`, `list_gatherer_actions`, `explain_gatherer_action`, `challenge_gatherer`, `prepare_gatherer_pause`, `prepare_gatherer_resume`, `prepare_gatherer_opt_out` (writes go through `commit_operation`).
- In-app Assistant tools: `gatherer_status`, `gatherer_actions`, `gatherer_explain_action`, `gatherer_challenge`.
- REST `/api/data-gatherer` (JWT): `GET /status`, `GET /actions`, `GET /actions/:id`, `POST /pause`, `POST /resume`, `POST /opt-out`, `POST /persona`.

## Schema

`prisma/schema/data-gatherer.prisma`: `GathererState` (one row per business) and `GathererAction`. Migration `20261130090000_data_gatherer`.
