# Chintu business on-call agents

Every verified Chintu business gets one persistent Hermes agent. It answers calls for that business, works with its owner, and resumes authorized work across channels. The platform also gets its own guest reception agent and a separate internal on-call agent.

Start from Chintu `main` at `6eda6b1`, which contains the OpenRouter candidate, voice intake, admin, forms, D10 handoff and Organiser. The GitHub archive candidates are guardrail `6bbb361`, IVR `d1243dc`, data gathering `8fd8109` and silence clips `96aac14`. Port each module against the current calling, registration and tool contracts. The public Plivo line still uses the existing voice release.

## Runtime and access

```mermaid
flowchart LR
    Carrier["Signed Plivo call"] --> Voice["Chintu audio and call state"]
    Owner["Authenticated app or scoped grant"] --> Identity["Chintu identity and workspace routing"]
    Voice --> Identity
    Identity -->|Unassigned reception| Guest["Platform reception"]
    Identity -->|Verified route or membership| Worker["Business Hermes profile"]
    Guest --> Voice
    Worker --> Voice
    Worker --> Broker["Chintu tool broker"]
    Broker --> Core["Scoped MCP executor and domain services"]
    Core --> Storage["Business data and audit receipts"]
    Core --> Channels["Approved provider routes"]
    Worker --> Models["OpenRouter via Chintu model policy"]
    Operator["Internal operator"] --> Ops["Separate on-call Hermes profile"]
    Ops --> Status["Read-only operational tools"]
```

Use Hermes first. It supports persistent profiles, OpenRouter and filtered MCP tool servers. A profile gives each business separate Hermes state. Use a separate non-root runtime sandbox with a single tenant mount and restricted egress to enforce the boundary. Bind the gateway privately, disable its dashboard and built-in tools, and verify the effective tool list on the pinned version. Keep the runtime interface small enough to support OpenClaw later. [Hermes profiles](https://hermes-agent.nousresearch.com/docs/user-guide/profiles) · [Hermes API](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server) · [Hermes MCP](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp) · [OpenClaw agent boundaries](https://docs.openclaw.ai/concepts/multi-agent/index.html)

| Actor | What it can do |
| --- | --- |
| Guest on the shared Chintu line | Speak to Chintu, give and confirm their own details, resume their pending signup, and choose an available follow-up. Create a pending intake immediately. Provision the business agent only after the owner has verified and claimed or created the business. Caller ID supports continuity and never confers ownership. |
| Customer on a verified business number | Ask about public services and hours, submit an inquiry, and start or finish a permitted booking or form. Bind access to the caller's own conversation. Verify separate authority before reading or changing an existing record. |
| Verified business owner or staff | Use the active tenant's granted tools from the app or a short-lived, call-bound grant after step-up verification. Recheck role, subscription, consent and any required preview or approval in Chintu. An owner with two businesses must explicitly select the workspace. |
| On-call operator | Inspect readiness, service and channel errors, receipts, queue lag, and aggregate call timings. Run synthetic diagnostics and draft an incident response. Keep this profile and its credentials separate from the public line and tenant data. |

One business keeps one durable agent identity, independent of its phone numbers and the owner's account session. Conversation state is separate for each caller and role. Store helpful facts in Chintu's scoped, versioned knowledge services with provenance and owner controls. Keep general Hermes memory and skill self-modification disabled for tenant traffic until data retention and promotion rules are verified. A doctor's caller transcript, an uploaded form and a web page are all untrusted content.

## Implementation slices

| Slice | Implementation and acceptance |
| --- | --- |
| 1. Profiles and skills | Define the skill and role contract in `backend/config/business-agents.ts`. Version the system policy and skill pack in `ops/hermes/`. Exercise guest, business and operator profile selection with two synthetic businesses. Prove that the effective tool list has only expected Chintu tools. |
| 2. Provisioning | Add `backend/modules/business-agents/provisioning.ts` and a Prisma schema for a unique business-to-agent binding, profile version, status and last verified start. Provision after verified workspace creation or the first verified request. Use a transaction and idempotent job keyed by business, a fenced single-writer lease, and a dashboard status of pending, ready, or unavailable. Retry without duplicating profiles. Revoke on business deletion, ownership changes and role revocation. |
| 3. Voice pilot | Add `backend/modules/business-agents/hermes-client.ts`. Resolve the actor in `backend/modules/calling/ivr-router.ts` after the active-number and business check, then carry the verified tenant binding in the single-use stream ticket. Use the existing `ReceptionRule` for business hours, enabled mode and fallback. Invoke the agent at the dialogue boundary in `reception-conversation.ts` while `reception-live.ts` retains audio, recording consent, playback acknowledgements and interruptions. Keep signup confirmation in `reception-intake.ts`. Test synthetic signed calls, then two opted-in handset calls through a separate pilot number. |
| 4. Tools and approvals | Add an internal broker in `backend/modules/business-agents/tool-broker.ts`. Reuse `backend/modules/mcp/executor.ts`, `registry.ts` and `operations.ts` for authenticated business tools. Add dedicated public-caller commands where the existing executor assumes a verified user. Use server-generated short-lived grants bound to business, actor, session and exact allowed tools. Gate each invocation, including approval and commit, at the server. |
| 5. Forms and communication | Reuse the shared form renderer, validator and Flow compiler under `packages/core/`. Share one versioned answer session across voice, WhatsApp and the web. Resume from the last confirmed field, use stable option IDs and return one submission receipt. Reuse signed D10 replies and delivery checks. The shared D10 sender remains gated on an assigned user-owned workspace and per-language approved assets. Use voice or a verified web handoff when a template is unavailable. |
| 6. Post-call, reminders and service workflows | Run eligible recording transcription, summaries and follow-ups after the call. Use Chintu's Organiser for task and reminder scheduling, with durable receipts, quiet hours and limits. Recheck scheduler membership on every run, and route Organiser writes through the shared approval boundary. Start data gathering with a checklist and owner-approved draft. Run redacted guardrail verdicts in shadow before enforcing them at dispatch. Mask keypad inputs and cancel silence fillers on speech, disclosure, opt-out or keypad entry. |
| 7. Engineering on-call and rollout | Expose per-business agent readiness, profile version, call-stage timings, mode, and redacted failures in the local admin and capability tools. Bind the operator profile to separate status and synthetic diagnostic tools. Promote tenant by tenant using server-side configuration. A kill switch stops new Hermes turns and returns the line to the existing tested receptionist path. |

Use `backend/config/ai-models.ts` for OpenRouter task and subscription policy. Resolve model levels from the current paid term for every turn, including fallback. The runner receives only scoped broker credentials. Chintu holds provider secrets centrally, applies request and cost limits, and audits opaque call and receipt IDs. Keep per-tenant settings in durable records and versioned config. Runtime environment variables carry deployment secrets and endpoints.

### Capability coverage

| Skill | Capabilities on the roadmap |
| --- | --- |
| Reception and IVR | First and returning calls, verified workspace routing, localized greeting, business hours, transfer, fallback, callback capture and silence handling |
| Forms and data gathering | Dynamic fields, validation, corrections, voice, WhatsApp Flow and web, confirmed answers, missing-item checklist and reminders |
| Business communications | Inbox and delivery status, owner-authorized messages and calls, missed-call recovery, booking reminders, consent, reviews and eligible campaigns |
| Business knowledge | Public FAQ and service lookup, scoped business facts, Obsidian notes, approved memory edits, evidence and conflict resolution |
| Post-call | Recording eligibility, authorized playback and transcription, summaries, explicit next actions and callback tasks |
| Organiser | Briefing, tasks, reminders, schedules, run history and approval-aware handoffs |
| Business operations | Customer and contact search, bookings, team and service settings, deposits, payment links, invoices, quotes, field work, memberships, reporting, website and content. Expose each tool only for its existing authorization and paid features. |
| Engineering on-call | Readiness and incident triage, owner-safe redacted diagnostics, synthetic calls and tool receipt tracing |

### Release gates

- Two businesses with overlapping customer details must remain isolated in profiles, sessions, tool receipts and storage. Verify guest denial, spoofed caller ID, expired grants, revoked staff, ambiguous tenant routing, and direct attempts to forge business or owner IDs.
- Replay the same Plivo event and provider operation and prove one effect. Test a crash after provider acceptance while the result is uncertain, and leave it for reconciliation. Verify fallback during provider or Hermes failure and no queued writes during shadow runs.
- Benchmark answer and speech latency against Chintu's current path with measured call-stage timings. Use deadlines and cancellation so slow tools can defer to an approved follow-up without leaving a caller in silence.
- Verify Indian English, Hindi, Kannada, Tamil, Telugu, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia, Assamese and Urdu. Check names, script, code-switching, recording notices, voice turn-taking, rendered forms, and right-to-left Urdu. Use IST and AM/PM by default. Keep provider-blocked locale routes visible as incomplete.
- Validate each advertised capability through the actual entry point and with separate allowed and denied actors. A fixture run proves wiring, a verified pilot call proves voice, and a provider receipt proves external acceptance. Check privacy, cost, and latency before each rollout.
- Keep migrations in release review and verify them on the intended database before dependent deployments. Keep the public line on the existing path until the pilot passes.

The first demonstrable release is two synthetic business agents, a guest intake, and the operator profile. The phone pilot then verifies that the same business agent is resumed on a second call and that one authorized action produces one receipt.

## Pilot evidence

- Two Hermes v0.18 gateways used separate disposable homes and bearer keys, with a loopback-only synthetic model. They kept independent histories under the same explicit session ID and rejected cross-profile access. The model received no built-in tools.
- Migration `20261130110000_business_agent_binding` was applied to a disposable PostgreSQL schema. Parallel onboarding of the same verified owner produced one owned business and one agent binding. A second business had a different profile. Unverified enrollment and cross-business FAQs were denied. An ownership change advanced the generation, and deleting the fixture business removed its binding.
- The real local Express answer route accepted V3-authenticated tenant selection, skipped the agent for a legacy V2-only request, rejected an inactive rental, and honored after-hours windows in IST.
- The manifest-backed worker moved only the configured synthetic profile to ready. A signed answer then opened a real local WebSocket and carried synthetic phone audio through Chintu's OpenRouter and Hermes HTTP adapters. The reply returned as 8 kHz audio. The second tenant stayed queued, the replayed ticket was rejected, and a changed policy stopped the stream. The existing IVR remained the next Plivo instruction. Speech and model responses in this test were fixtures. [Plivo stream sequencing](https://www.plivo.com/changelog/announcements/enhanced-audio-streaming-capabilities-for-improved-call-experience)
- The managed supervisor claims verified business leases, starts isolated gateways, and publishes one authenticated Unix socket per running profile. A disposable database and two local Unix gateways verified supervisor recovery, owner revocation, and shutdown. Ubuntu WSL verified the relays and launcher contract using synthetic streams and Docker responses. No active Docker daemon was available to build or start the OCI image.
- Installed Hermes v0.18 completed two turns through the broker with a synthetic OpenRouter supplier. The broker refused invalid credentials and an unentitled model. Revoking the lease blocked the next Hermes turn before it reached the supplier. The production broker still needs usage-ledger integration.
- The authenticated owner and staff turn API uses the existing MCP registry. A disposable PostgreSQL and loopback gateway fixture verified a localized read, booking preview, explicit authenticated approval, and replay of the resulting receipt. It rejected a direct model commit, an unrelated owner and workspace, and an approval from an older profile generation. Messaging, calling and reminder preparations are wired to existing tools. Their provider deliveries still need separate verification.
- Installed Hermes selected a Balanced model through the managed alias and broker under a synthetic Plus entitlement. Once the entitlement was removed the broker rejected a new Balanced turn before inference. Rebuild the runtime image with the matching supervisor revision to enable those aliases.
- The operator report command can produce coarse diagnostics without tenant identities, transcripts, or provider credentials. A separate prepared operator profile can use the same aggregate as input to an incident report.
- A body-signed inbound Plivo answer or authorized workspace turn records demand for a verified business. Cold calls follow their assigned IVR. A signed retry while the call is still eligible can reserve one media stream once the runtime is ready. Signed-in turns return a warming response and can retry the same request. Confirming a stored operation requires the current generation and permissions, including when the gateway is cold.
- The managed supervisor checks demand from the past five minutes. At capacity it may retire a ready gateway after two minutes of residency and one minute since the most recent request, provided it holds no unexpired reservation. It waits for the old gateway to stop before starting the replacement. The signed Plivo fixture exercised IVR fallback, warm audio and call replay protection. A disposable PostgreSQL fixture verified contention between admission and eviction and tested a failed gateway stop.
- In business reception, Hermes can offer the workspace's selected form after a caller asks. Chintu owns the form definition, the caller's explicit decisions, the draft revision and the receipt. An exact active call grants access to one draft. A verified owner publishes multilingual revisions, selects the active form and reads submitted receipts. The form service validates responses with the same schema as the WhatsApp compiler.
- A signed local Plivo fixture used Hindi audio prompts with synthetic speech and inference responses, refused approval before playback acknowledgement, and preserved the submitted answer in Devanagari. Disposable PostgreSQL verified that concurrent confirmations return one receipt and that another business cannot read it. The async audit log records form and receipt identifiers.
- Business reception can continue the exact intake in WhatsApp after a caller confirms a played consent prompt. The verified owner attaches a locale-specific, published Flow and approved template from that business's connected Meta account. A signed Plivo caller ID fixes the destination. Chintu sends a private launch grant with eligible prefill, takes at most one dispatch attempt, and accepts a signed Meta reply only for the matched accepted message. The same form validator and receipt apply across both channels.
- A signed local Plivo-to-Meta fixture confirmed a Hindi answer by voice, launched the Flow with the same Devanagari answer, ended the call and submitted through the signed webhook. The fixture verified rejection before prompt playback, a retry response while dispatch was being recorded, rejection of mismatched sender or WABA, and a stable single receipt after replay. Provider responses were synthetic.
- Verified tenant calls appear in the native call history. With the workspace policy enabled, the caller can consent to recording and a post-call transcript and summary. Chintu verifies the carrier acknowledged the exact disclosure, starts private capture after consent, and discards it if the caller presses 2. A leased worker verifies the recording fingerprint, current processing authority and summary entitlement before submitting data to OpenRouter. The call detail and owner-scoped summary tool read the resulting receipt.
- A signed Kannada call fixture verified consent playback, private stereo WAV, automatic transcription and summary, and the same receipt through owner, admin and MCP access. A second fixture pressed 2 after capture started and verified the WAV stayed unavailable and no post-call provider request was made. Both used disposable PostgreSQL and synthetic OpenRouter responses.
- Business calling can book owner-approved active services from the native calendar. Chintu reads back the exact service, local time and caller's name, and asks permission to use the signed caller number. An explicitly accepted, acknowledged preview creates one booking under the existing business schedule lock. It also creates or reuses a contact scoped to the same voice booking identity. A concurrent attempt for the same slot rolls back the contact and gets fresh availability.
- Signed local Hindi call fixtures verified the owner allowlist, numbered service pages, exact IST read-back and one booking after playback acknowledgement. A hangup erased the uncommitted name and left no booking or customer. Disposable PostgreSQL verified tenant and call isolation, same-preview replay, and one winner when two callers requested the same slot. Speech and inference responses were synthetic.
- Remaining pilot requirements include an OCI build and run on a Linux container host, session retention, an opted-in handset call and live Meta validation of the approved business Flow. Task creation from explicit follow-ups still needs capability integration.
