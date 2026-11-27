# Calling Service read bridge

This optional bridge brings an existing Calling Service tenant's inbound call history into D10 Lite for missed-call follow-ups. It uses the shared service's authenticated number, call history and voice-call read contracts. D10 Lite retains normalized call state and a deduplicated snapshot event. The shared service stays authoritative.

## Configuration

Set `D10_LITE_CALLING_BRIDGE_URL` to the Calling Service HTTPS origin and `D10_LITE_CALLING_BRIDGE_API_KEY` to the platform credential authorized for the listed tenants. Set `D10_LITE_CALLING_BRIDGE_BINDINGS` to a JSON array, for example `[{"business_id":"lite_business_id","tenant_id":"external_calling_tenant_id","phone_number":"+919900000010"}]`. A binding belongs to the server configuration. The business must already exist in D10 Lite, and its expected E.164 number must match the selected tenant's active Calling Service number.

Leave the three settings unset to disable the bridge. The first verified configuration reserves the local business, source tenant and inbound phone mapping. Changing providers, tenants or numbers requires an explicit data-maintenance decision about historical projections. The bridge rejects silent reassignment.

`createCallingReadBridge()` returns its worker and read callbacks when configured. Start the worker with `start(prisma)` and await the returned stop function on shutdown. Pass `getCallingReadiness` and `getCallSummary` into the communications module. Pending, incomplete or stale coverage remains visible in readiness. Every minute the worker refreshes the newest page and continues scanning a fixed 90-day window, with provider pagination. It projects only calls received on the verified number. Outbound calling and AI reception require their own runtime.

An operator can set `read_transcript:true` for an authorized business. The bridge returns content on demand only after confirming the expected active number, exact tenant and call ID, terminal call state, and Calling Service's `ACCEPTED` or `NOT_REQUIRED` recording-consent state. The shared service may return `NO_RESPONSE`; the bridge shows the transcript as unavailable in that case. Regular call projections contain no audio, transcript, signed recording URL or provider credentials. Returned transcript text is untrusted customer content.

See the [Calling Service read contracts](../../../../calling-service/docs/SHARED_SERVICE_SPEC.md). Run `bun test backend/modules/mcp-call-bridge/bridge.test.ts` for the isolated Prisma and provider-fixture tests.
