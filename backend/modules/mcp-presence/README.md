# Local presence and website engagement

This module registers public listing checks, an owner-approved knowledge base, a public website CTA and inquiry form, and an interactive Google Business Profile console.

## Public presence and knowledge

- `get_local_presence_audit` compares D10 profile details and regular booking hours with the saved Google Places snapshot for the business's linked place. It shows observation time, source and missing or uncomparable data. Use `run_business_profiler` to request a refresh.
- The owner uses `prepare_business_review_link_update` to save a review-specific `g.page` or `search.google.com` URL. Recording it does not verify that Google linked it to the intended business. Communications can read the saved URL via `getBusinessReviewLink(db, businessId)`.
- `prepare_knowledge_update` saves a keyed FAQ, price, policy or service-area entry after approval. Each save records an immutable revision. `search_business_knowledge` shows only active shareable entries by default. An owner can request internal entries or version history.

## Website

Mount `createWebsiteInquiryRouter(prisma)` at `/api/website-engagement`. The business's publish flag controls the availability of both public routes.

- `GET /:slug/cta` returns the saved CTA or null. The existing site can retain its standard Call button when the result is null.
- `POST /:slug/inquiries` accepts a name, email or international phone, and a message. It can also take a business-owned service ID, campaign identifier, and preferred date for booking requests. A 202 receipt confirms receipt of the inquiry. It does not reserve a time.
- `prepare_website_call_to_action` is an owner-only prepared change. `list_website_inquiries` gives the connected business's authorized staff an approval-free read of inquiries.

## Google Business Profile owner console

Mount `createGooglePresenceRouter(prisma, jwtSecret)` at `/api/presence/google`. To enable the console, configure `GOOGLE_BUSINESS_CLIENT_ID`, `GOOGLE_BUSINESS_CLIENT_SECRET`, and `APP_URL`. Register the exact OAuth callback `${APP_URL}/api/presence/google/callback`. Use a Google Cloud project with approved Business Profile API access and enable the Account Management, Business Information, My Business v4, and Business Profile Performance APIs. [Google API prerequisites](https://developers.google.com/my-business/content/prereqs), [Google reference overview](https://developers.google.com/my-business/ref_overview)

The owner opens the D10 browser console, opens an owner session using their app login, then manually signs in with their Google account. They pair a location returned by Google under an authorized account. When the D10 business has a Places ID, the chosen listing must match it. The browser session expires after at most 30 minutes. It uses an encrypted access token and leaves no refresh token. The owner can end the session or disconnect the paired listing.

The Google read tools return browser links. Review and performance data are rendered live in the owner console. The mutation tools preview Google replies, location changes, and posts. MCP commit saves a draft in D10. A separate browser review and explicit submission send the approved change to Google. The receipt records Google acceptance and the reference, and leaves public visibility to Google. If a submission times out without a definitive result, verify the listing before making another attempt. [Google Business Profile API policies](https://developers.google.com/my-business/content/policies)

Use this flow to manage the business owner's own authorized locations. External MCP clients receive drafts and handoffs. The console keeps provider data out of the remote MCP results and exposes no Google API proxy or background publishing.
