# Owner communications MCP tools

`createCommunicationsMcp` contributes channel readiness, inbox triage, booking messages, missed-call recovery, reception policies, waitlists, approved workflow rules, review requests, WhatsApp consent and campaign tools. `guardDirectMessageContribution` applies the same verified delivery path to the existing `prepare_message_send` tool.

## Direct messages

Preparing a send shows the exact recipient, route and copy. Committing it creates an outbox record and a queued inbox message. The worker checks the approved business, account, recipient and current access before attempting delivery. Booking and review messages also check the source record, consent where applicable and the saved review link. `get_message_delivery` reads the authoritative result by delivery or operation ID.

A provider receipt records acceptance. Inbox delivery events update the later message status. A timeout or loss of the response produces an uncertain result for the owner to verify directly with the provider. The worker never automatically retries an uncertain send. Identical direct messages stay blocked and return the existing uncertain receipt. Pending approvals created before provider route verification require a new preview.

The default direct worker handles approved live WhatsApp messages. Set `D10_LITE_MCP_MESSAGE_WORKER=false` to disable it. Linked-device sends require the approved session. Meta text requires the approved account and a recent inbound message in that account's service window. SMS and WhatsApp Status publishing are unavailable through the supplied Chintu adapters. The WhatsApp Status tool saves approved text for manual publication.

## Workflows and campaigns

`D10_LITE_MCP_WORKFLOW_WORKER=true` enables owner-approved rules that create internal review tasks for booking reminders, cancellation openings, payment confirmations and missed-call callbacks. The rules observe business-local quiet hours, daily caps and current assignee permissions. Task creation is deduplicated against the triggering event. The owner can pause a rule from the toolkit. External reminders stay in the separately approved send flow.

`D10_LITE_MCP_CAMPAIGN_WORKER=true` enables small Meta campaigns for an authorized service version and connected Business account. The selected template must be approved by Meta and contain a single static text body. The owner confirms the exact audience and text. A campaign accepts at most 20 exact customers with current explicit marketing opt-in and a valid phone number. The worker rechecks the template, business access and consent before sending. Pause stops pending sends. Already-started requests can still return a result. Provider rejection and uncertain responses remain visible in the results. [Meta template reference](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates/)

## Calling

Missed-call recovery uses real provider records and tracks one callback task per call. It reports what the connected feed covers. The optional Calling Service bridge supplies scoped history and consent-checked summaries. Saving a disabled reception policy works without a provider. Enabling it requires an inbound runtime that reads the policy and supports the configured human fallback.
