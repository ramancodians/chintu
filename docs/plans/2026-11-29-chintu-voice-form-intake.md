# Chintu form intake over WhatsApp and calls

Use `FormDefinition` and `validateFormAnswers` from `@chintu/core/form-definition` for both channels. The WhatsApp compiler maps a version of the definition to native controls and produces launch data for its named choice lists. A call asks the same questions in the same dependency order.

## Session and channel adapters

1. Add a backend forms service. Store tenant-scoped, immutable published definitions by form ID and version. Store each intake with its form version, intended respondent, channel, locale, time zone, normalized draft, revision, option snapshot and status. Resolve tenant from the receiving route or signed launch token. Bind the caller or WhatsApp sender to the specific intake using the product's identity checks before disclosing answers or resuming it.
2. Start a WhatsApp Flow with an opaque per-session `flow_token`. Handle its `interactive.nfm_reply` through the verified inbound webhook, associate it with the sender and session, and validate its field payload against that session's definition and option lists. Make the WhatsApp submission use the same revision check and persistence transaction as voice. [Meta complete action](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/flowjson#complete-action)
3. On the Chintu call, resolve the intake from a verified session or ask the caller to choose among their available forms. Inject the forms service into the call conversation. For each turn, send the next visible field's prompt, type and available choice labels to the conversation model. Use the field's optional `prompt` or phrase its label as a short question. The model proposes a candidate for the current field and can signal uncertainty or ask to edit, skip or switch channels. The forms service chooses what to ask, verifies candidates and controls state changes.

## Voice capture and review

| Field                      | Capture and confirmation                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Short or long text         | Preserve names and phrases as spoken. Offer spelling when a name is ambiguous. Repeat the important parts of long answers for review.                                                  |
| Email or phone             | Interpret spelled characters and spoken digits, then read back the full normalized value for confirmation. Ask again when a character or country code is unclear.                      |
| Number                     | Convert a spoken whole number to the schema's numeric value. Confirm ambiguous units and distinguish numbers from digit strings such as phone numbers.                                 |
| Date                       | Resolve relative dates using the session time zone, then confirm an absolute date. Validate dates and bounds from the definition.                                                      |
| Single or multiple choices | Present available labels and match spoken labels or aliases to stable option IDs. Ask the caller to choose when the match is ambiguous. Confirm the final set for multiple selections. |
| Opt-in                     | Read the consent wording and capture an explicit yes or no. A required opt-in needs an explicit yes to proceed.                                                                        |

After each accepted candidate, validate the working draft and discard answers that became hidden. Ask one visible question at a time. Let users skip optional fields, correct earlier answers and request a replay. Refresh context-dependent choices when an accepted edit changes the source inputs. If a selection is unavailable, explain the change and ask again. For runtime options, use a registered tenant-scoped resolver and freeze the options shown to the respondent with the draft revision. The initial WhatsApp library takes runtime lists at launch. When a future form needs options fetched after an answer, add Meta data exchange to fetch from the same resolver. [Meta data exchange](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)

When all required fields are valid, speak a concise review and ask the caller to confirm submission. An edit invalidates the confirmation and triggers a new review. Write the submission and receipt in one transaction with a unique intake ID. Check the confirmed revision, validate the definition and choices again, then return the same receipt on retries. Speak success after the service returns the receipt. A call disconnect saves the partial draft.

## Handoff and verification

- Offer WhatsApp continuation if the user prefers it, cannot confirm a value, or needs to provide media from a lower-level Flow. Use a fresh expiring resume token bound to the respondent and the same intake revision. Rehydrate accepted fields as screen data with native initial values once that adapter exists. Media upload requires a channel that can capture the file. Continue the spoken fields by phone when the user returns.
- Test the same compiled form by WhatsApp completion and mocked voice transcript. Assert identical normalized answers, including conditional fields, dates, choices, opt-ins and corrections.
- Test an ambiguous response, unavailable choice, missing required field, wrong respondent, stale draft, call hangup, duplicate WhatsApp webhook and both channels submitting together. Verify a single receipt for the confirmed draft. Keep recording consent independent of form consent.
