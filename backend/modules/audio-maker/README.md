# audio-maker

Every line a caller hears is **pre-created audio** made with **Gemini TTS** (`gemini-3.8-flash-tts`, Interactions
API, Hindi supported). Plivo plays the clips with `<Play>`; no `<Speak>`/Polly. No D10 equivalent (D10 uses
ElevenLabs); built for chintu's Google-only stack.

- **Clips** (`service.ts` `makeClip`): text + voice + style → 8 kHz 16-bit mono WAV (Gemini returns 24 kHz WAV and
  rejects the documented `sample_rate` option, so `wav.ts` resamples). Content-addressed id (sha256 of model, voice,
  style, text): the same prompt is generated once and reused at no cost. Max 1,500 chars per clip, 200 clips per business.
- **IVR menu**: greeting + up to 10 digit options + fallback + goodbye, all clip ids. A saved **draft** is not live;
  only the owner activates it (REST `POST /ivr/activate`, or MCP `set_ivr_menu` → `commit_operation`). Clips used by
  the live menu cannot be deleted.
- **Agent** (`runAudioMakerAgent`): a Google ADK run (`modules/ai`) with tools `make_call_audio`, `list_call_audio`,
  `save_ivr_draft`. From a brief it writes the prompts (default simple Hinglish), creates the clips and saves a draft.
  It is told calls can only play clips (no transfer/hold), and not to invent prices, timings or numbers.
- **Storage**: `backend/data/call-audio/<businessId>/` (`clips/*.wav`, `clips.json`, `ivr.json`), gitignored. Production
  needs a persistent volume there.
- **Cost**: Gemini API paid tier $0.50 / 1M text-in and $9.00 / 1M audio-out tokens through 2026-12-31
  (≈ $0.00225 per 10 s), recorded per clip as `costUsd`.

## HTTP

- Public: `GET /api/audio/:businessId/:clipId.wav` (what Plivo fetches; ids are unguessable hashes, only indexed clips
  are served, `Cache-Control: immutable`).
- Signed-in (`/api/audio-maker`, caller's own business): `GET /voices`, `GET|POST /clips`, `DELETE /clips/:id`,
  `GET /ivr`, `PUT /ivr/draft`, `POST /ivr/activate` (owner), `DELETE /ivr` (owner), `POST /agent { brief }`.
- Calls: `modules/calling/ivr-router.ts` (`/api/calls/ivr/answer`, `/api/calls/ivr/digits/:businessId`) turns the live
  menu into Plivo XML via the injected `liveIvrForCall`.

## MCP (`mcp-tools.ts`)

`list_call_audio`, `get_ivr_menu` (`biz:communications:read`); `make_call_audio`, `run_audio_maker`
(`biz:communications:write` + `biz:ai:use`); `set_ivr_menu` (prepared write `IVR_MENU_ACTIVATE`, owner only).

## Env

None of its own: uses `GEMINI_API_KEY` for synthesis. The agent loop's reasoning LLM is the shared `modules/ai`
model (DeepSeek v4.1 Flash via OpenRouter, `OPENROUTER_API_KEY`; offline mock without it). Public URLs use the API origin from `modules/mcp/config.ts`
(`D10_MCP_BASE_URL` / `APP_URL`), which must be reachable by Plivo in production.
