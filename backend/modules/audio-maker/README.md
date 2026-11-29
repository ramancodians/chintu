# audio-maker

Audio-maker generates prerecorded call and IVR clips through the OpenRouter Speech API. Plivo plays the resulting WAV files through `<Play>`. [Speech API](https://openrouter.ai/docs/guides/overview/multimodal/tts)

- **Clips.** `makeClip` sends spoken text, one of the 30 familiar voice presets, and separate delivery instructions. It resamples the model's 24 kHz PCM to 8 kHz mono PCM16 WAV. Each clip holds up to 1,500 characters and each business can store 200 clips.
- **Reuse.** Clip IDs hash the model, voice, style, and text. Identical requests reuse existing WAVs, including clips from before the migration.
- **IVR menu.** A menu has a greeting, up to ten digit options, a fallback, and a goodbye. The owner activates the draft via REST `POST /ivr/activate` or MCP `set_ivr_menu` and `commit_operation`.
- **Agent.** `runAudioMakerAgent` writes prompts in the requested language and script, creates clips, and saves a draft. When the brief leaves the language unclear, the agent uses simple Hinglish.
- **Storage.** The persistent directory `backend/data/call-audio/<businessId>/` holds the WAV files, clip index, and IVR state.
- **Credits.** New clips count toward the existing credit approval. The binary provider response supplies duration for metering, with supplier cost recorded as unknown.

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

Uses `OPENROUTER_API_KEY` and the Gemini speech model in `backend/config/ai-models.ts` for synthesis. The agent loop's
reasoning LLM is the shared `modules/ai` model (DeepSeek v4.1 Flash via OpenRouter; offline mock without the key). Public URLs use the API origin from `modules/mcp/config.ts`
(`D10_MCP_BASE_URL` / `APP_URL`), which must be reachable by Plivo in production.
