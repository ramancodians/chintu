# Chintu calling architecture

The dedicated Chintu number runs live voice signup on the production VPS. Workspace numbers use the business calling module. Both use Plivo, with separate routes, state, and sources for call summaries.

## System map

```mermaid
flowchart LR
    Phone["Caller"] --> Plivo["Plivo"]
    Plivo --> Answer["Signed inbound IVR<br/>POST /api/calls/ivr/answer"]
    Answer -->|"Dedicated Chintu number"| Reception["Reception control and media bridge"]
    Answer -->|"Assigned business number"| Menu["Business IVR<br/>Recorded prompts and keypad menu"]
    Reception <-->|"Bidirectional 8 kHz audio"| Plivo
    Reception --> STT["Gemini 3.5 Live Transcribe"]
    STT --> Text["Gemini 3.1 Flash-Lite<br/>Dialogue and signup extraction"]
    Text --> TTS["Gemini 3.8 Flash TTS"]
    TTS --> Reception
    Reception --> Disk[("Private volume<br/>Profiles, history, stereo WAVs")]
    Reception -.->|"Explicit opt-in and configured sender"| WA["Meta Cloud API<br/>WhatsApp Flow"]
    Agent["Agent via OAuth MCP"] --> Tools["Shared tools and permissions"]
    Cap["Local /capability"] --> Tools
    Tools --> Dial["Business calling service"]
    Dial -->|"Outbound REST calls"| Plivo
    Dial --> DB[("PostgreSQL<br/>Call, CallEvent, Message")]
    Bridge["Optional Calling Service bridge"] --> DB
    Tools -.->|"Owner-bound finalized recording"| Summary["Recording transcription tool"]
    Disk -.-> Summary
    Admin["Local /admin"] -->|"Metadata"| Disk
    Admin --> DB
    Admin --> Vault[("Business vault<br/>Markdown links and Obsidian Bases")]
```

Solid arrows show the current data paths or the configured business integrations. Dotted arrows show paths that need additional configuration. The VPS runs the public app behind Cloudflare and Caddy, with a private PostgreSQL service and persistent file volume. [Deployment runbook](../runbooks/deploy.md)

## Dedicated reception call

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Plivo
    participant A as Chintu backend
    participant D as Private storage
    participant G as Gemini
    C->>P: Dial the Chintu number
    P->>A: Signed answer callback with call UUID and caller ID
    A->>D: Track the call and look up the normalized number
    opt Saved caller name
        A-->>P: Add named greeting using Polly Aditi
    end
    A-->>P: Return recording notice and continuation
    P-->>C: Play the greeting, then the notice
    C-->>P: Continue or press 2 to opt out
    P->>A: Signed continuation with keypad choice
    A-->>P: Return a single-use stream ticket
    P->>A: Open authenticated WebSocket and start media
    loop Spoken turn
        C->>P: Speak
        P->>A: Stream 8 kHz mu-law audio
        A->>G: Transcribe caller speech
        G-->>A: Interim and final transcript events
        A->>G: Interpret signup answer or generate a reply
        G-->>A: Structured answer or conversation text
        A->>G: Synthesize reply
        A-->>P: Send playback audio and any confirmation checkpoint
        P-->>C: Play reply
        P-->>A: Acknowledge completed checkpoint
    end
    P->>A: Close stream
    A->>D: Finalize recording and disposition when eligible
```

- **Call entry and fallback.** The inbound router verifies Plivo callbacks and dispatches by the called number. The reception bridge checks the ticket, call UUID, stream ID, and media format. The continuation and hangup callbacks verify Plivo V3 signatures. Without a usable live stream the answer plays the prerecorded Hindi fallback. [Inbound router](../../backend/modules/calling/ivr-router.ts) · [Media bridge](../../backend/modules/calling/reception-live.ts) · [Recording runbook](../runbooks/chintu-recordings.md)
- **AI providers.** Production uses `gemini-flash-lite`, with Gemini 3.5 Live Transcribe for speech recognition, Gemini 3.1 Flash-Lite for replies and intake, and Gemini 3.8 Flash TTS with Charon for audio. `deepseek-flash` switches the dialogue stage to DeepSeek while retaining Gemini for audio. `gemini-live` uses native Gemini Live audio dialogue. [Conversation module](../../backend/modules/calling/reception-conversation.ts) · [Speech module](../../backend/modules/audio-maker/tts.ts) · [Provider setup](../runbooks/deploy.md)
- **Signup and returning calls.** Chintu reads back the caller’s name and city or area, waits for playback to complete, and saves confirmed answers. The caller’s normalized number identifies a pending signup and supplies the opening name on later calls. A withheld number can still have a conversation. Caller ID supports personalization and signup resumption. Identity verification follows through a separate step. [Intake](../../backend/modules/calling/reception-intake.ts) · [Profile store](../../backend/modules/calling/reception-profile.ts)
- **Recording.** The Hindi and Kannada notice runs before capture. Pressing 2 before or during the stream allows conversation and marks the recording declined. Eligible calls save private PCM16 stereo WAVs with caller and assistant tracks at 8 kHz for up to ten minutes. The recording disposition is stored by call UUID. [Recorder](../../backend/modules/calling/reception-recording.ts) · [Recording runbook](../runbooks/chintu-recordings.md)
- **WhatsApp handoff.** With the sender and Flow configured, the intake asks permission, claims one send, and queues an approved template through Meta Cloud API. A signed response is matched to the sender, recipient, and opaque Flow token. Production voice signup works up to the pending profile. The last setup check found the published Flow, template, and connected Meta sender still needed. [Handoff worker](../../backend/modules/messages/chintu-whatsapp-handoff.ts) · [WhatsApp Flows](../whatsapp-flows.md)

## OpenRouter reception in development

```mermaid
flowchart LR
    Plivo["Plivo 8 kHz audio"] --> Buffer["Chintu utterance detection"]
    Buffer --> STT["OpenRouter transcription<br/>ElevenLabs Scribe v2"]
    STT --> Intake["Chintu intake state and permissions"]
    Intake --> Chat["OpenRouter chat<br/>Dialogue and structured extraction"]
    Chat --> TTS["OpenRouter speech<br/>Gemini 3.1 Flash TTS"]
    TTS --> Playback["Plivo audio and playback acknowledgement"]
    Playback --> Intake
```

OpenRouter hosts the candidate speech, dialogue, and transcription requests. The Plivo bridge retains the caller profile, playback acknowledgements and recording state. The returning name uses a short-lived, signed WAV. Explicitly choosing a language supplies a speech recognition hint. The spoken WhatsApp permission copy is tied to the route selected after consent. The production number still runs the released Gemini build. [Model policy](../../backend/config/ai-models.ts) · [Speech transport](../../backend/modules/calling/reception-openrouter.ts) · [Reception copy](../../backend/config/reception-copy.ts)

## Business calling

Assigned business numbers play their configured IVR prompts and route by keypad digit. For outbound calls, `prepare_outbound_call` previews the destination and spoken message. `commit_operation` saves the call before dispatching. Direct Plivo uses the business caller ID, plays a pre-generated Gemini TTS clip, and reports lifecycle events to signed answer and hangup callbacks. The local preview uses the mock provider. The in-process LiveKit provider is a placeholder. [Calling tools](../../backend/modules/calling/mcp-tools.ts) · [Provider selection](../../backend/modules/calling/providers/index.ts) · [Direct Plivo](../../backend/modules/calling/providers/plivo.ts)

The optional Calling Service bridge verifies a configured tenant and active number, then reconciles inbound call metadata into PostgreSQL. `get_call_summary` can read existing upstream content when transcript access is enabled, the call is terminal, and recording consent is `ACCEPTED` or `NOT_REQUIRED`. The public Chintu line keys its file-based state by Plivo UUID. Workspace tools use Chintu `Call` IDs. [Calling Service bridge](../../backend/modules/mcp-call-bridge/README.md) · [Call schema](../../backend/prisma/schema/calling.prisma)

## Engineering checks

| Surface | Check |
| --- | --- |
| Public reception | Check `/api/health/ready`. Correlate the Plivo UUID across `[chintu:reception]` and `[chintu:live]` events. `stream_started`, `gemini_connected`, and `first_assistant_audio` mark the media and AI milestones. |
| Sign-up and recording | Look up a number under **Reception** in [local admin](http://localhost:6173/admin). The local preview reads the selected workspace’s local data. Use recording disposition to distinguish a saved WAV from an opt-out or an incomplete call. |
| Obsidian view | The business vault uses `backend/data/knowledge` or `KNOWLEDGE_BASE_ROOT` and contains Markdown notes and `Knowledge.base`. The graph view in this local worktree reads file references and helps locate unresolved links. PostgreSQL structured knowledge has its own view. |
| Capability and agent access | [Local capabilities](http://localhost:6173/capability) uses the authenticated session API. Agents use `/mcp` with OAuth. Both reach the same tool registry, scope checks, and owner authorization. |
| Recorded-call AI | `transcribe_call_recording` is the new local tool for finalized reception WAVs. It requires the authorized workspace owner and an explicit workspace binding. OpenRouter transcribes the audio, then summarizes the transcript using a permitted model level. Production enablement requires its own configuration and validation. |

[Local admin module](../../backend/routes/local-admin.ts) · [Knowledge base service](../../backend/modules/knowledge-base/service.ts) · [MCP tooling](../BUSINESS_MCP_TOOLKIT.md)
