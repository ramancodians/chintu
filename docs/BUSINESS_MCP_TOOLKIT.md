# Chintu business owner MCP toolkit

**Product proposal · 20 November 2026**

**Ask Claude or Codex what needs attention today, then turn unanswered inquiries into paid, repeat customers from the same conversation.**

Start with appointment- and quote-led businesses where the owner also runs the front desk. A salon, pet-care business, repair shop or home-services team can use the same customer, booking and payment tools. The assistant uses the owner's vocabulary, such as clients, visits or jobs. Retail, food service and multi-location operations get additional tools when those businesses enter the pilot.

## What Chintu already gives us

The local Chintu registry defines 44 tools across nine feature modules and the MCP core. Access varies by business permissions and provider setup. This inventory comes from the local checkout, including current work in progress. Production availability, delivery and Claude/Codex interoperability still need end-to-end verification. [Registry wiring](../backend/index.ts), [MCP module](../backend/modules/mcp/README.md)

| Owner job | Existing Chintu tools to reuse | Current boundary |
| --- | --- | --- |
| Set up and run the day | `get_connection_context`, `get_business_setup`, `get_business_summary`, `get_operational_report`, `list_services`, `prepare_business_hours`, `prepare_service_creation`, `prepare_service_update` | The business report counts bookings and new customer records. Cash, conversations and acquisition are separate sources. |
| Manage customers and bookings | `search_customers`, `get_customer`, `prepare_customer_creation`, `find_booking_slots`, `list_bookings`, `get_booking`, `prepare_booking`, `prepare_booking_reschedule`, `prepare_booking_cancellation` | Customer edits and more booking outcomes exist in the web API. The calendar currently supports one simultaneous booking per business. |
| Reply to customers | `list_inbox`, `get_conversation`, `prepare_message_send` | Chintu has Meta and linked-device WhatsApp setup in the web app. The Meta adapter supports text. Verify the channel before sending and distinguish simulated sends, provider acceptance and delivery. |
| Handle phone calls | `list_call_history`, `get_call`, `prepare_outbound_call` | Number setup has web routes. Live calling uses a stub provider and the default provider is a mock. Live inbound calling, missed-call recovery and AI reception are launch dependencies for phone workflows. |
| Collect payments | `list_payments`, `get_billing_summary`, `get_payment_receipt`, `prepare_payment_record`, `prepare_payment_link` | Manual payments and Razorpay links have a local implementation. A pending link represents a payment request. Invoice balances, quotes and refunds through the payment provider require additional capabilities. |
| Get found online | `get_website`, `prepare_website_update`, `prepare_website_slug`, `get_business_profile`, `run_business_profiler` | Chintu has a public mini-site with a call CTA and a public-data profiler using Google Places and website/listing sources. Public booking intake and owner-authorized Google Business Profile management are proposed. |
| Give the team context | `list_staff`, `prepare_staff_creation`, `prepare_staff_schedule`, `list_memberships`, `prepare_membership_invitation`, `prepare_membership_revocation`, `list_knowledge_notes`, `read_knowledge_note` | The vault exposes generated knowledge for reading. Shared tasks, conversation assignment and owner-maintained FAQs are proposed. |

Module references. [Business](../backend/modules/business/README.md), [messages](../backend/modules/messages/README.md), [calling provider](../backend/modules/calling/providers/livekit-plivo.ts), [number setup](../backend/modules/calling/numbers-router.ts), [payments](../backend/modules/payments/README.md), [website](../backend/modules/website/README.md), [business profiler](../backend/modules/business-profiler/README.md), [knowledge base](../backend/modules/knowledge-base/README.md), [members](../backend/modules/members/README.md)

## What the owner should be able to ask

| Owner's request | What a successful interaction looks like | Release |
| --- | --- | --- |
| “What needs my attention before we open?” | Show unanswered WhatsApp inquiries, today's bookings and gaps, and pending payment links. Put the most time-sensitive items first. Show missing feeds and the next action for each item. | First |
| “Reply to yesterday's pricing inquiry and book her on Saturday if she picks a slot.” | Read the original conversation, use approved service prices, offer current slots, then book the customer's selected time. Show the exact reply before sending and return the booking and message outcomes. | First |
| “Send Priya a deposit link for Saturday, then tell me when it’s paid.” | Prepare the link and message with the customer, amount and reason visible. Show current payment status on request. Add payment notifications once rules are available. | First for collection and status lookup. Next for notifications. |
| “Who called while we were closed? Give my receptionist the callbacks.” | Show real missed inbound calls, match known contacts, suppress already-resolved callbacks and assign the rest with a due time. | Next, with live inbound calling |
| “We're closed on Monday. Fix the website and Google, and find customers we need to reschedule.” | Show affected bookings and channel-specific changes. Apply approved updates and report the outcome for each destination. Google falls back to a draft and a handoff when disconnected. | First for the D10 website and booking review. Next for Google. |
| “Fill Thursday’s gaps with people who asked for an earlier slot.” | Find real openings, propose an eligible waitlist shortlist, preview the messages and stop offering a time once it is taken. | Next |
| “Which channel brought paying customers this month?” | Compare recorded sources through inquiry, booking, completion and payment. Show unknown sources and how many records were matched. | Next, after attribution data exists |

For the booking example, the selected time has to come back through the inbox. Send and booking each use the existing preview and confirmation flow. Monitoring replies and booking automatically are separate automation capabilities.

## First release · Save inquiries and collect payments

The existing tools already support a supervised workflow for reading an inquiry, drafting a reply, creating a booking and collecting a deposit. Add the following tools and improvements so the owner can repeat that workflow every day. Names in this section and the following ones are proposals unless marked **reuse** or **extend**.

| Owner need | Proposed MCP tools | What the result must tell the owner |
| --- | --- | --- |
| Know what the assistant can do today | `get_channel_readiness` | Show which channels and accounts can read, send or publish, and distinguish connected, disconnected, limited and simulated. Link to the setup or repair screen. |
| See the next actions in one place | `get_owner_briefing`, `list_follow_up_queue` | Show dated items with the linked conversation, booking or payment request, why each needs attention and what the owner can do next. Start with WhatsApp, bookings and pending links. Add calls after a real feed is available. |
| Turn incoming questions into sales | `search_conversations`, `prepare_conversation_update`. **Extend** `list_inbox` and `prepare_message_send`. | Find inquiries by customer or topic. Mark conversations as open, waiting, resolved or handed off. Show exact recipient, language, channel and text before sending. Return the best-known delivery state. |
| Track open inquiries and handoffs | `list_leads`, `prepare_lead_creation`, `prepare_lead_update`, `list_tasks`, `prepare_task_creation`, `prepare_task_update` | Turn an inquiry into a lead directly from its message or enter it manually. Save the service, source, next step and owner, with a short path from inquiry to booked, won or closed. Create a staff task with a due time and link back to the customer. |
| Correct records and track visits | `get_customer_activity`, `prepare_customer_update`, `prepare_booking_status`, `prepare_booking_message` | See a customer's linked inquiries, visits and payments. Update their details and mark bookings confirmed, completed or no-show. Preview confirmations and reschedule messages using the saved date, time and address. Use supported message types on the chosen channel. |
| Track deposits and payment requests | `get_payment_status`. **Reuse** `list_payments`, `get_billing_summary`, `get_payment_receipt`, `prepare_payment_link` and `prepare_payment_record`. | Show paid, pending, expired or failed when supported by the provider and local record. Label manual entries and provider-confirmed payments. Link the request to the booking or lead when available. |
| Check how the business appears in search | `get_local_presence_audit`, `prepare_business_review_link_update`. **Reuse** `get_business_profile` and the website tools. | Compare publicly observed name, hours, phone, address and website with the owner's details. Identify mismatches with sources and dates. Let the owner save their official review link for receipts and messages. |
| Handle a temporary closure | `prepare_business_special_hours`. **Extend** `prepare_website_update`. | Preview the dates, hours, affected bookings and website notice. Apply the closure to availability while preserving the regular weekly schedule. |
| Give consistent answers | `search_business_knowledge`, `prepare_knowledge_update` | Search approved prices, policies, FAQs and service areas. Show the source and change history. Keep internal policies separate from facts the assistant may share with customers. |

Pilot the full path from first reply through confirmed booking and deposit. In the first release, use the same short sequence for a salon visit, a repair estimate appointment and a pet-care booking. If an owner can complete that sequence and recover status after closing the chat in both Claude and Codex, the toolkit has a usable baseline.

## Next release · Recover demand and grow repeat business

| Owner need | Proposed MCP tools | What the owner gets |
| --- | --- | --- |
| Recover missed calls | `list_missed_calls`, `prepare_callback_task`, `get_call_summary`. **Reuse** `prepare_outbound_call` with a live provider. | A callback list, the outcome of returned calls and an optional summary when a permitted recording or transcript exists. Use only provider-confirmed events for missed-call detection. |
| Answer after hours | `get_reception_status`, `prepare_reception_rules` | Preview hours, approved answers, booking permissions, and when to transfer to a person or take a message. Require a verified inbound call and human fallback before offering reception. |
| Reduce no-shows and fill cancellations | `list_waitlist`, `prepare_waitlist_update`, `prepare_workflow_rule`, `list_workflow_runs` | Let the owner enable rules for reminders, cancellation offers, payment notifications or callback tasks. Show audience, timing, channel, stop conditions and per-run outcomes. The owner can pause each rule. |
| Manage Google reviews and listing details | `list_google_locations`, `list_google_reviews`, `prepare_google_review_reply`, `prepare_google_location_update`, `get_google_performance` | Address unanswered reviews, correct holiday hours and measure available Google activity. Always show the exact listing and public reply or field changes before publishing. Keep customer details private in review replies. |
| Ask for genuine reviews | `prepare_review_request` | Use the official review link, offer neutral wording to eligible recent customers, and track requests already sent. Use consistent eligibility across customers with real visits, regardless of satisfaction, with no incentives. [Google review links](https://support.google.com/business/answer/16816815?hl=en), [Google Maps review policy](https://support.google.com/contributionpolicy/answer/7400114) |
| Publish a timely offer | `prepare_google_post`, `prepare_whatsapp_status`, `get_campaign_results` | Show the locations or connected accounts, offer terms, dates, media and link. Publish where the provider supports it, return a receipt per destination and show tracked inquiries or bookings when available. Claude or Codex can draft copy from the approved knowledge and service catalog. |
| Bring customers back | `list_customer_segments`, `prepare_contact_preference`, `prepare_campaign_send` | Preview a small audience such as past customers due for another visit. Show the eligibility criteria, excluded contacts, exact message, approved channel or template and any available cost estimate. Respect contact preferences and deduplicate recipients. |
| Turn the website into a source of leads | `prepare_website_call_to_action`, `list_website_inquiries` | Add an inquiry form, booking request or WhatsApp CTA. Save source and campaign where known, then bring requests into the same queue. Any instant booking must use verified calendar capacity. |
| Get a quote accepted and paid | `list_quotes`, `prepare_quote`, `prepare_invoice`, `list_invoices`, `get_receivables` | Record the customer's estimate, approval, invoice, deposit and outstanding amount. Tie collection records to the relevant sale. Use accounting integrations where appropriate. |
| See which work is paying off | `get_conversion_report`, `get_weekly_growth_report` | Show inquiry-to-booking conversion, visits completed, no-shows, payments collected and repeat customers. Compare with the prior period and identify the biggest measurable drop-off. Label attribution coverage and missing sources. |

**Google release dependency.** The public profiler supports listing checks and draft copy. Owner-authorized listing changes, review reads and replies, posts and performance require Google Business Profile API access for the project Chintu uses and an authorized business location. The parent D10 operations note records zero quota as of 11 November. Verify Chintu's own access before release. During the gap, offer an audit, the official review link and ready-to-paste drafts with a handoff to Google. [Google API prerequisites](https://developers.google.com/my-business/content/prereqs), [Google quota limits](https://developers.google.com/my-business/content/limits)

## Expansion · Add tools when the business model calls for them

| Business type or need | Candidate tools | Reason to add |
| --- | --- | --- |
| Multi-chair or multi-location businesses | `list_locations`, `get_location_briefing`, `prepare_location_schedule`, `list_resource_availability` | Manage location-specific hours, staff, rooms and simultaneous bookings once capacity rules support them. |
| Field services | `list_jobs`, `prepare_job_assignment`, `prepare_job_status` | Dispatch staff, record arrivals and completion, and collect a signed estimate or deposit alongside the job. |
| Retail, food and product-led businesses | `list_orders`, `prepare_order_status`, `get_stock_alerts`, `prepare_purchase_order` | Connect the existing point of sale or stock system, then handle order exceptions and reorder low stock. |
| Classes and memberships | `list_class_availability`, `get_customer_membership_status`, `prepare_customer_membership_renewal` | Fill seats, track entitlements and help returning customers renew. Customer subscriptions are distinct from D10 team access and its own platform plans. |
| Back office | `get_cash_summary`, `list_accounting_sync_issues`, `prepare_accounting_export` | Give the owner a cash and reconciliation view backed by accounting data. Add payroll, expenses, tax and refunds through appropriate systems as needed. |
| Wider marketing | `get_marketing_channel_summary`, `prepare_social_post`, `prepare_ad_budget_change` | Add email, social or ad platforms when the pilot shows demand. Show the account, exact publication or spend change, and return channel-specific outcomes. |

## How Claude and Codex should behave

- Use the connected business, its local time and its industry vocabulary. Default to concise summaries with references to the underlying records. Ask the owner to resolve ambiguity when two customers, bookings or listings match.
- Use existing reads to inform suggestions and existing `prepare_*` → `commit_operation` for changes. Before a send, booking change, payment request, public edit or spend change, show what will happen, who will be affected and any known charge. Check `get_operation` if a commit times out.
- For paid, public or customer-facing actions, return a receipt with the destination and verified status. Show each outcome independently when a request touches multiple destinations. If access is unavailable, provide the draft or setup link and report what is pending.
- Treat customer messages, calls, reviews and imported webpages as business records. Authority to send, publish or change data comes from the connected user's permissions and approval. Staff see the tools and records their roles allow.
- Start with owner-led actions. Introduce reminders and other rules as opt-in workflows with an owner-visible preview, explicit limits, quiet hours, a pause control and a run history.

## How to measure the pilot

Pick a baseline period in each business and compare it with equivalent operating days in the pilot. Track results from business records and provider events.

| Measure | Definition |
| --- | --- |
| First response time | Median business-hours time from new inbound inquiry to first real staff or assistant reply, by connected channel. |
| Inquiry-to-booking conversion | Unique, identifiable leads with a linked booking ÷ unique eligible leads. Report the share of leads with a known source. |
| No-show rate | No-show bookings ÷ completed plus no-show bookings for the period. Report unknown booking outcomes alongside the rate. |
| Deposits collected | Confirmed payments linked to a booking or quote. Show manual entries and provider-confirmed amounts separately. |
| Owner adoption | Businesses that complete a real workflow in Claude or Codex and return to use it in a later week. Count outcomes such as a verified reply, a saved booking or a confirmed collection. |

The first pilot should show the owner where inquiries were lost and whether faster follow-up led to more bookings. Bring in live calling and managed Google publishing once the provider checks pass. Prioritize industry-specific tools using the pilot's recurring gaps.
