# Chintu

Chintu is a business automation platform with live phone reception, voice signup, WhatsApp intake, business knowledge, and agent tools over MCP.

## Business on-call agents

The [Hermes engineering plan](docs/plans/2026-11-30-chintu-business-hermes.md) defines one persistent agent per verified business, guest reception on the shared line, and a separate engineering on-call agent. The implementation branch includes the [role and skill policy](backend/config/business-agents.ts), [eight skills](ops/hermes/skills), and the [private dialogue adapter](backend/modules/business-agents/hermes-client.ts).

Verified onboarding queues one agent binding per business. A provisioning lease ties readiness to the verified owner and profile generation. The media bridge takes a V3-signed Plivo answer through the existing bidirectional audio stream, uses OpenRouter for speech, and sends the matching Hermes gateway a transcript and approved public facts. Each call has its own opaque session. Chintu rechecks the binding before sending a turn and before playing the reply. The assigned IVR follows the stream in the answer response.

The managed Linux supervisor starts one private gateway per active profile within its configured capacity. A verified inbound call to a rented business number or an authorized workspace turn can wake the runtime. A cold call follows the assigned IVR. An admitted call holds a reservation through media startup and playback, and the supervisor drains an idle runtime before freeing its slot. The gateway uses a private socket, a persistent volume and a loopback-only network. Its OpenRouter broker checks the running lease and the current subscription entitlements. See the [managed Linux runtime contract](ops/hermes/runtime/CONTRACT.md).

For independently prepared synthetic pilot gateways, set `CHINTU_HERMES_RUNTIME_FILE` to a private JSON manifest with the `runtimes` array. Each HTTP entry has `profileName`, `generation`, `url` and `apiKey`. Use distinct origins and bearer keys with empty Hermes toolsets and MCP config. The application verifies the effective built-in toolsets before marking the HTTP entries ready. The pilot branch supports approved public facts, call-bound forms and booking, and consented recording. Hermes v0.18 persists caller turns even when a request omits the session header and sets `store: false`. Temporary storage for caller sessions and an opted-in handset check remain release requirements. [Hermes v0.18 gateway source](https://github.com/NousResearch/hermes-agent/blob/86a0c555/gateway/platforms/api_server.py)

Use `bun --no-env-file ops/hermes/check-profiles.ts --hermes` for skill discovery and `bun --no-env-file ops/hermes/check-gateway.ts` for the two-profile gateway smoke. The smoke uses synthetic inference over loopback and checks independent session state and an empty built-in tool inventory.

### Authenticated Hermes tools

The signed-in owner or staff member can send a turn to `POST /api/business-agents/:businessId/turn`. Send a UUID `conversation_id`, a UUID `request_id`, the request `text`, and optionally `language` and `model_level`. While a runtime warms, the API returns HTTP 202 with `BUSINESS_AGENT_WAKING`. Use the same request ID when retrying an identical turn. Hermes uses the selected business's scopes, paid features and model entitlement. The current catalogue covers business summaries, services, customers, bookings, inbox, calls, knowledge and reminders.

When a turn returns `confirmation_required`, show the stored operation preview to the user. After their explicit approval, submit `{ "confirmed": true, "operation_token": "…" }` to `POST /api/business-agents/:businessId/operations/:operationId/confirm` using the same authenticated workspace. Chintu can accept the confirmation while the runtime is cold if the profile generation and permissions still match. The app keeps the confirmation credential outside the model conversation. Repeating a completed confirmation returns the stored receipt.

Run `bun --no-env-file ops/hermes/operator-report.ts --json` with the operator's read-only `DATABASE_URL` for aggregate runtime diagnostics. To phrase a report with Hermes, pass a private operator manifest path and a question in place of `--json`. That manifest holds the separately prepared `chintu-internal-on-call` runtime at generation 1. Reports contain lifecycle counts and timestamps. The operator profile has no change credentials.

### Business reception forms

A verified workspace owner can publish an immutable revision with `POST /api/business/reception-forms/:businessId/publish`. Send `variants` keyed by all 13 Chintu languages, with one shared form ID, version and field schema. Supply localized `choiceLists` for named option sources. Select the revision separately with `PUT /api/business/reception-forms/:businessId/selection` and `{ "formRevisionId": "…" }`. Set the ID to `null` to disable new offers.

On a verified business call, Chintu asks for permission to open the selected form. It reads back each answer and asks for explicit submission after reviewing the answers. Carrier playback acknowledgements gate confirmation. The business owner can read submitted receipts with `GET /api/business/reception-forms/:businessId/receipts`. Each receipt names its form revision, and the recorded text preserves the caller's script.

To offer WhatsApp continuation, the workspace owner can export a locale's resume-enabled Flow from `GET /api/business/reception-forms/:businessId/whatsapp/:formRevisionId/:language/flow`. Upload and publish that exact JSON in the connected Meta account, then obtain approval for a utility template with a Flow button. Link it using `PUT /api/business/reception-forms/:businessId/whatsapp/:formRevisionId/:language` with `{ "asset": { "flowId": "…", "templateName": "…", "templateLanguage": "…" } }`. Pass `{ "asset": null }` to revoke the route. Chintu checks the account, Flow document and template before accepting the binding and before sending. [Meta Flow templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/sendingaflow)

During the call, a WhatsApp handoff asks whether to send the form and confirmed answers to the signed caller number. A played prompt and explicit yes queue one send. The Flow prefills eligible draft answers. Its signed reply must match the pending grant, sender account, caller and accepted message ID to return a receipt. A stale handoff cannot overwrite newer voice edits. Voice remains available for all 13 languages. Meta's template list currently omits Odia and Assamese, so calls in those languages continue by voice when no approved route exists. [Meta template languages](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/supported-languages)

The D10 WhatsApp signer and approved Chintu Details template belong to the shared signup route. Business form continuation uses a separately approved asset from the workspace's connected Meta account. Native handset and production delivery verification are pending.

### Business call recordings and summaries

Verified tenant media sessions create inbound records in the existing call history. Recording is off for each workspace until its verified owner enables it with `PUT /api/business/reception-calls/:businessId/policy` and `{ "enabled": true, "modelLevel": "fast" }`. The existing `CHINTU_RECORDING_ENABLED` runtime setting also controls capture. Paid summary model levels require an active entitlement when configured and when the worker uses them.

Chintu asks to record and share a transcript and summary in the caller's language. A matching Plivo playback acknowledgement and an explicit spoken yes or keypad 1 start capture. Keypad 2 stops capture and discards audio for that call. The recording lives in the private `businesses` subdirectory of the reception recording volume. [Plivo playback and keypad events](https://www.plivo.com/docs/voice-agents/audio-streaming/concepts/audio-streaming-reference)

An eligible recording queues automatic transcription and summarization through OpenRouter after hangup. The local admin call detail can play the recording and display its saved transcript and summary. A verified owner can read call media with `GET /api/business/reception-calls/:businessId/:callId/media` or stream the WAV from the corresponding `/recording` endpoint. The owner-scoped `get_business_reception_call_summary` tool returns the summary and explicit follow-ups with the receipt ID. It keeps the transcript out of Hermes conversation history.

The owner can use `prepare_business_reception_follow_up` to select a numbered item from that exact receipt and approve a future reminder time. The tool takes a zero-based item index and an ISO timestamp with an offset. It previews the time using the workspace timezone and a 12-hour clock. An approved item creates one internal Organiser reminder under the existing job limit. At delivery, Chintu rechecks access and consent and shows only the call reference and item number in the inbox. The original request stays in the call summary.

### Book appointments by phone

Voice booking is off by default. A verified workspace owner can opt in using `PUT /api/business/reception-booking/:businessId/policy` with `{ "enabled": true, "serviceIds": ["…"] }`. Choose active services in the workspace and configure business hours. The existing reception rule also controls whether business calls reach Chintu.

A caller can ask to book, choose a service and available time, and give their name. Chintu reads back the exact service, local time, name, and permission to use the number they are calling from. The caller's explicit yes after the carrier acknowledges playback confirms one booking. Chintu checks availability again at commit and offers fresh times if the slot was taken. The booking appears in the existing calendar. Appointment times use the workspace timezone and a 12-hour clock, with IST as the default.

## Manage production from the local admin

Open [Chintu admin](http://localhost:6173/admin). The **Production data** badge identifies the preview connected to live PostgreSQL over SSH. The admin reads reception history, eligible recordings, saved transcripts and Markdown knowledge from the VPS. It requires no local database.

Admins can edit names, confirm deletion of users with no owned businesses, and create or edit Markdown notes in a business vault. Each business has a required owner in PostgreSQL. Generated Obsidian profile, Bases and template files are managed by Chintu. The note editor checks the saved version to prevent stale edits.

The business view offers **Delete business** and shows active billing, integrations and other linked records. **Force delete business** lets an admin override those blockers. It requires typing the exact business ID and acknowledging the override. The owner account stays in place. Memberships and primary-business links clear, while the vault, billing, provider, call and audit history retain their original business ID. Chintu checks that the business still exists before serving public assets or starting new provider work.

The **Audit log** records admin reads and writes, MCP calls and assistant tool calls as they occur. The async collector stores action, result, timing and internal IDs. It excludes tool payloads, note contents and credentials.

Run `pwsh -File .tmp/start-prod-admin.ps1` in the current Windows checkout to reconnect using the configured `dn-prod` SSH alias. The `chintu-admin-inspector` container stays on Chintu’s private database network without published ports. Its [standalone admin API](backend/scripts/run-local-prod-admin.ts) uses separate scoped reader and manager roles. Only the knowledge directory is mounted writable. The production preview serves saved transcripts and reserves capability actions and new transcription for the development stack.

## Local engineering setup

1. Install Bun and start a local PostgreSQL instance with a development database.
2. Copy `backend/.env.example` to `backend/.env`. Set `DATABASE_URL` and a random `JWT_SECRET`. If you use an API port other than `3000`, export its value as `CHINTU_CAPABILITY_API_PORT` for the preview.
3. Run these commands from the repository root.

   ```sh
   bun install --frozen-lockfile
   bun run db:generate
   bun run --cwd backend db:deploy
   bun run dev
   ```

The browser preview is at [localhost:6173](http://localhost:6173). The API readiness endpoint is `/api/health/ready` on the API port. To enable the admin in this development stack, export the same random `CHINTU_LOCAL_ADMIN_TOKEN` to both processes before starting. The development stack requires a loopback PostgreSQL connection for admin. See [backend environment options](backend/.env.example).

In the current Windows engineering checkout, `.tmp/start-capability-local.ps1` starts the seeded local stack. The script and its fixtures are checkout-local.

## Debugging tools

| Surface                                        | How to use it                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Admin](http://localhost:6173/admin)           | Inspect users, businesses, call logs, eligible recordings, saved transcripts and knowledge. The seeded local stack also includes a [sample user](http://localhost:6173/admin#user=cmx1m41qt0000ogewb0d3wq8w) and a [sample vault graph](http://localhost:6173/admin#business=chintu-local-capability&view=graph). |
| [Capability](http://localhost:6173/capability) | Choose **Use local test workspace**, then **Transcribe a recording**. In the seeded workspace, use finalized recording UUID `f5af52ec-5e69-4edb-94cb-5f7909971841`.                                                                                                                                     |
| [Form gallery](http://localhost:6173/ui)       | Try 11 shared form examples and 7 Flow-only controls with a linked WhatsApp Flow simulator and the real compiled JSON.                                                                                                                                                                                  |
| Agent MCP                                      | The OAuth `/mcp` endpoint and Capability session use the same tool registry. Agents can invoke `transcribe_call_recording` with a finalized reception call UUID when authorized.                                                                                                                        |

Configure `OPENROUTER_API_KEY` and bind transcription to one operator-owned workspace in [AI model settings](backend/config/ai-models.ts). The owner needs both communications-read and AI-use scopes. The tool sends eligible audio to OpenRouter’s speech-to-text endpoint and summarizes the returned transcript through OpenRouter. It returns the transcript, summary, outcome and explicit follow-ups. It skips missing, unfinished and declined recordings.

In the admin, expand a call to load its recording and view its saved transcript. **Transcribe recording** generates a private transcript for eligible local audio when OpenRouter is configured. A consent-checked Calling Service binding can supply an existing workspace transcript. Provider-only recordings need a playback source. The local demo includes a synthetic recording and saved transcript.

Chintu displays times in IST with AM/PM by default. An explicitly configured workspace timezone still applies to its scheduling. API timestamps retain their ISO formats.

## D10 WhatsApp sender

Chintu can use the D10 Dental platform sender for its configured operator workspace. The D10 service holds the Meta credential and authenticates Chintu with `CHINTU_D10_WHATSAPP_KEY`. Businesses can still link their own WhatsApp Web or WhatsApp Business number.

For voice intake, Chintu sends the approved Details Flow only after the caller agrees. D10 checks the published Flow, the exact approved template and the signed Chintu receipt endpoint before dispatch. Chintu matches replies against the saved caller number, provider message ID and Flow token before recording the submission. A free-text follow-up requires a verified Chintu conversation in the D10 service window.

The sender is **D10 Dental (+91 81230 61347)**. The English template `chintu_details_v1` was submitted to Meta with the published Details Flow. Dispatch stays unavailable while approval or bridge configuration is pending. Each additional language needs its own published Flow and approved template.

## AI model access

The assistant, business profile, reception, and recording summary use task-specific model settings in [the AI config](backend/config/ai-models.ts). The OpenRouter client uses a single runtime key. The assistant and recording summary accept an optional `model_level`. The authenticated `GET /api/ai/model-levels` endpoint and the MCP tool `list_ai_model_levels` show the choices permitted by the current workspace's paid term. The local synthetic workspace has an AI Pro term for testing.

| Plan                | Available levels            |
| ------------------- | --------------------------- |
| Base and AI Starter | Fast                        |
| AI Plus             | Fast and Balanced           |
| AI Pro              | Fast, Balanced and Advanced |

Separate checkout pricing for these AI plans remains to be set. The current public phone line is pinned to the deployed Gemini release. The new OpenRouter reception path uses an utterance transcription request, a dialogue request, and a speech request.

## Indian languages

The [engineering instructions](AGENTS.md) require Indian-language coverage for product work. The [shared locale registry](shared/locales.ts) lists Hindi, Kannada, Tamil, Telugu, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia, Assamese, Urdu, and Indian English. The localized landing and Chintu Details form include all 13 choices. Urdu switches the landing to right-to-left. Translated form copy keeps field and option IDs stable.

The [localized Details preview](http://localhost:6173/ui?example=details&lang=ur) shows the form and the exact compiled Flow JSON. The OpenRouter call path supports explicit language selection for the current call and an explicit request to save it for future calls. The recording transcription tool accepts a known `language` hint.

Production still needs approved WhatsApp Flow and template assets for each routable language. Meta's current template locale list omits Assamese and Odia. Those form translations are available in code and cannot yet be selected for an automatic template send. Full localization also requires translation of the engineering screens and verification of recording disclosures and real phone playback. [Meta template languages](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/supported-languages)

## D10 WhatsApp sender

D10’s platform number ending in 1347 is the designated shared sender once a user-owned Chintu workspace is assigned. The server bridge uses the private VPS Docker network. D10 holds the Meta token and verifies the approved Flow, recipient consent and send receipt. Chintu verifies the signed reply and matches it to the original send and caller’s intake before saving the answers. Businesses can still connect their own WhatsApp account.

The English Chintu Details Flow `2565594507286489` is published on D10’s WhatsApp account. Meta approved English utility template `chintu_details_v1` with ID `27170816325948980`. The Chintu reply endpoint is live. Automatic starts require both bridge services and an approved template for the selected language. [Meta template publishing](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates/)

After the test reset, the configured sender workspace was gone. Its binding was cleared in both services. A signed request scoped to the deleted workspace returned HTTP 422. Both bridge services are deployed and healthy. The D10 gateway confirmed sending is disabled until a user-owned workspace is assigned. [D10 VPS deployment](https://github.com/ramancodians/d10/actions/runs/46287144150)

## Current findings

The final local suite passed 149 tests. Backend type checking and the production frontend build passed.

- Production reception uses Gemini speech recognition, dialogue and speech synthesis. Voice signup confirms the caller’s name and location, and a returning caller can be greeted before the recording notice. Signed callback and saved-profile checks passed.
- A test WhatsApp message through the linked sender was received. Automatic signup Flow delivery requires a connected Meta Cloud sender, published Flow and an approved template.
- The local admin is connected to production. The check returned 4 users and 2 businesses, and the test caller’s reception history had 16 calls and 5 available recordings. WAV playback passed. The inspected calls had no saved transcripts.
- Production applied `20261129200000_audit_events` and `20261129201000_restrict_business_owner_delete`. Both migrations are recorded as successful. PostgreSQL requires a valid owner for every business and blocks owner deletion. Production admin reads and denied requests appeared in the audit table. Name editing, non-owner deletion, and both owner guards passed with isolated fixtures.
- The force-delete control is live in the local production-backed admin. Exact-ID confirmation, billing override and async audit passed. The production audit recorded successful force deletion of the test business and a separate successful deletion of its former owner.
- The Chintu WhatsApp Web test sender is disconnected and its stored keys and credentials were cleared. The existing conversation history and optional WhatsApp linking are available.
- The local admin API and UI checks passed with synthetic records. The sample vault shows four notes, six link references, and one unresolved target. The gallery checks covered linked inputs, dynamic options, visibility, validation, and submission.
- OpenRouter returned a transcript and summary from a synthetic recording, and the speech endpoint returned phone-pipeline audio. The live checks used synthetic calls. Production callers and recordings were outside the tests.
- A signed simulated Plivo stream using the real OpenRouter models confirmed spoken name and location, saved the test profile, and greeted the caller by name on its second connection.
- The Fast, Balanced, and Advanced models each returned an OpenRouter response. Synthesized samples in all 13 locales yielded 24 kHz speech, resampled to 8 kHz for transcription tests. Scribe v2 preserved the expected script on 11 automatic checks. Explicit Punjabi and Urdu hints returned the expected scripts, and an Assamese hint corrected the name spelling. Native-speaker playback and first-call language detection still need verification.

[Calling architecture](docs/architecture/chintu-calling.md) · [Backend setup](backend/README.md) · [Deployment runbook](docs/runbooks/deploy.md)
