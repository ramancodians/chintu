# ivr-agent

The IVR Agent builds keypad (DTMF) forms on the fly during a phone call, so any voice agent gets a reliable answer instead of depending on speech recognition (Plivo `GetInput` cannot recognise `hi-IN`; phone keys always work). Voice agents call the `ask_keypad` tool for a yes/no, choice, number, date, amount or rating they still need (not said, or unclear by voice), never to re-confirm an answer the caller already gave; the IVR Agent plays the prompt, collects and validates the keys, retries, and returns a structured answer. It only collects input and never acts.

## Forms (`forms.ts`)

| type | keys | value |
| --- | --- | --- |
| `confirm` | 1 = Haan, 2 = Na (labels overridable) | `true` / `false` |
| `choice` | up to 8 options on keys 1-8 | the option text |
| `number` | digits + `#` (`purpose`: quantity, pincode 6, phone 10-12, amount, time HHMM, other) | digit string (`quantity`/`amount` → number, `time` → `"HH:MM"`) |
| `date` | 1 aaj, 2 kal, 3 parson, 4 other date → DDMM + `#` (or `quick_picks: false` for DDMM only) | `YYYY-MM-DD` (IST, next occurrence) |
| `rating` | 1-5 | number |

Every form has a Hinglish question, `retries` (default 1), `timeout_seconds` and a fallback (re-prompt, then `no_input`).

**Reserved keys, the same on every form, never assigned to an option:** `9` = opt out (`{status:'reserved', reserved:'opt_out'}`, the calling agent must honour it, matching the Data Gatherer's "press 9 to stop calls"), `0` = repeat the question, `*` = "baat karni hai" (`reserved:'voice'`). In number/DDMM sequences, `9` or `0` count as reserved only when pressed alone and the form needs 2+ digits, so pincodes containing 0 or 9 still work.

The spoken prompt is the question plus auto-generated lines: "Kya main kal 11 baje ki booking pakki kar doon? Haan ke liye 1 dabayen. Na ke liye 2 dabayen. Dobara sunne ke liye 0 dabayen."

## Audio (`audio.ts`)

Each prompt segment is one content-addressed 8 kHz WAV in audio-maker's store, namespace `ivr-agent` (served at `/api/audio/ivr-agent/<id>.wav`). Voice and model are the live reception line's (`openRouterModels.speech`, Charon). Fixed fragments ("N dabayen.", "Dobara sunne ke liye 0 dabayen.", "Galat button, dobara try karein.", "Dhanyavaad.", "Haan/Na/Aaj/Kal/Parson ke liye", ...) are pre-generated once by `bun scripts/seed-ivr-agent-audio.ts` (`--dry-run` lists them). Dynamic question text is synthesized on first use and reused afterwards, so a repeated question costs nothing.

## Runtime

- **Streamed calls** (`runtime.ts`, production default `CHINTU_LIVE_PROVIDER=gemini-flash-lite`): `reception-live.ts` creates one `createStreamKeypad` per call. When the reception conversation model calls `ask_keypad`, the AI turn pauses, the prompt plays over the Plivo stream, `dtmf` frames go to the keypad (not to the recording opt-out), caller speech is not transcribed, and the result is injected as the tool result. Up to 4 forms can chain in one reply.
- **XML/IVR calls** (`xml.ts`, `router.ts`): `createXmlKeypad().open({ callId, form, continueUrl })` returns `<GetDigits>` + `<Play>` XML whose action is `POST /api/ivr-agent/xml/<formId>.<hmac>/digits` (Plivo-signed). Each callback re-prompts or ends with `<Redirect>{continueUrl}?ivr_form=..&ivr_status=..</Redirect>`. `POST /api/ivr-agent/xml/:token/start` re-serves the current prompt.
- Form state is in memory (one backend process answers each call); Redis is not needed yet.
- **Coordination:** `isKeypadActive(callId)` and `onKeypadActivity(listener)` report `prompting | waiting | done`. The Silence Killer must not play fillers while a form is active.

## Tool, MCP, logging

- `ask_keypad` (`tool.ts`) is registered in the shared ai tool registry and offered only to runs with `AiRunInput.callId` (`call_id`/`callId` are reserved model arguments). It returns `{status: answered | no_input | reserved, value, label, digits, attempts, reserved?, reason?, form_id}`.
- `IVR_USAGE_RULES` (`prompt.ts`) is appended to the reception voice agent's system prompt; `IVR_AGENT_SYSTEM_PROMPT` describes the agent.
- MCP `get_ivr_form_result` (`biz:communications:read`): look up by `form_id` or `call_id`, scoped to the principal's business.
- Every finished form is written to `IvrFormLog` (question, status, value, digits, attempts, duration). Migration `20261130100000_ivr_agent`.
- All timeouts, retries and limits live in `config.ts` (no env vars).

## Try it

`cd backend && bun scripts/simulate-ivr-agent.ts` runs the forms offline (silent audio, fake LLM, simulated DTMF) and prints the prompts, results and Plivo XML.
