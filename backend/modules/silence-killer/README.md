# silence-killer

The Silence Killer is a loading agent for voice calls. A reply can take 3–5 s after the caller stops speaking while STT, the LLM, tools and TTS run. The Silence Killer fills that gap with short Hinglish fillers in Chintu's own voice, so the caller doesn't hear dead air. Examples: "अच्छा, एक second…", or "Calendar check कर रहा हूँ…" while a booking tool runs.

## How it works

- **Library (zero latency).** There are 40 pre-generated Gemini TTS clips: 14 opener and 6 hold generic lines, plus 4 lines each for `search`, `booking`, `customer`, `payment` and `knowledge`. They use the reception line's voice (Charon, a warm Indian man) and male first person ("raha hoon"). Clips are content-addressed (sha256 of model, voice, style and text, the same as audio-maker) and are committed under `clips/` with `manifest.json`, so they ship with the image. They load once into memory as 8 kHz μ-law (`getFillerLibrary()`). **Nothing calls TTS during a call.**
- **Controller (`controller.ts`).** There is one controller per call (`createSilenceKiller`). The pipeline reports events and the controller plays clips through the pipeline's own `play` (Plivo `playAudio`, 200 ms chunks, so they are recorded) and `clear` (Plivo `clearAudio`).
  - `onCallerTurnEnd()`: the gap starts. If no reply has started after 800 ms, a generic opener plays.
  - `onToolCallStart(name)`: the next filler is contextual. The category comes from the tool name (`toolCategoryRules`).
  - Every 3 s while processing continues, another filler plays. "Hold" lines are used after the first. There are at most 3 per gap (1 on `gemini-live`). The same clip never plays twice in a row, and least-used clips rotate across the call.
  - `onReplyAudioReady()`: the gap ends. If the current filler has more than 400 ms left, it is cut (`clearAudio`). Otherwise it finishes and Plivo queues the reply behind it.
  - `onCallerSpeechStart()`: barge-in stops the filler immediately.
  - `cancelGap()`: the turn produced nothing (an empty transcript or STT error).
  - `suppressNextGap()`: the next reply is fixed, such as the press-9 opt-out confirmation or the goodbye.
  - `onCallEnd()`: logs one line per call.
  - No filler plays before the first reply audio (the opening greeting). Fillers play only while the call language is `hi`, `en` or `ur`.
- **Config (`config.ts`).** All timings, limits, lines, voice/style and tool-category rules are hardcoded there. There are no env vars.

## Hook points

- `calling/reception-live.ts`:
  - **openrouter**: utterance `onStart` → `onCallerSpeechStart`; `onUtterance` → `onCallerTurnEnd`; an empty or failed transcription → `cancelGap`.
  - **gemini-flash-lite**: an interim transcript → `onCallerSpeechStart`; the final `inputTranscription` → `onCallerTurnEnd`.
  - **gemini-live**: a local VAD (`createReceptionUtteranceDetector`) gives turn end and speech start; `toolCall` → `onToolCallStart`; `interrupted` → `onCallerSpeechStart`; the first audio part → `onReplyAudioReady`.
  - Conversation `play()` → `onReplyAudioReady`; `finish()` → `onCallEnd`.
- `calling/reception-conversation.ts`: the `onToolCall` option fires before a tool runs.
- `ai` module: `AiRunInput.onToolCallStart` fires as each `BusinessTool` starts. Other voice agents, such as Data Gatherer outbound calls, pass `killer.onToolCallStart` there.

## Scripts

- `bun --env-file=backend/.env backend/scripts/seed-silence-killer.ts [--dry-run] [--prune]` generates missing clips and rewrites `manifest.json`. Existing clips are reused for free. It needs `OPENROUTER_API_KEY`. Commit the clips it writes.
- `bun backend/scripts/simulate-silence-killer.ts` drives the controller with fake events and prints the timeline.

## Logs

`[silence-killer] {"event":"call_summary","callUuid":…,"gaps":n,"fillers":n,"avgGapMs":…,"maxGapMs":…,"deadAirMs":…,"gapMs":[…]}`. `deadAirMs` is the gap time not covered by filler audio, so compare it to `gapMs` to see dead air shrinking. The dev catalog `GET /api/dev/agents` shows a "Silence Killer" card with the library, timings and hooks.

## Not done

There is no WhatsApp "typing" indicator for text channels yet, because the messages module has no typing or presence API.
