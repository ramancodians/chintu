# business-profiler

Builds a public-data **business profile** from a Google Place ID. No D10 equivalent (D10 only resolves a pasted
Google Maps link via `services/google-places.service.ts`; the Places field mask is adapted from it).

- Input: a Google Place ID. Required. Requests without one, or with a free-text name, get `400`.
- Model: `BusinessProfile` (`prisma/schema/business-profiler.prisma`), unique by `placeId`. `businessId` is set to the
  caller's primary business only when that business has this `placeId` or no place yet.
- Status: `PENDING → RUNNING → DONE | FAILED`. Jobs run in-process (max 3 at once). `POST` returns at once.
  It is idempotent per place: an existing profile comes back unchanged unless you pass `?refresh=true`. A `PENDING`/`RUNNING` row
  left by a restarted process is restarted after 10 minutes.

## Pipeline (`service.ts`)

While a job is `RUNNING`, `meta.stage` reports the current step: `google`, `website`, `listings`, then `merge`. When the
job is DONE, `meta` is replaced by the result. Listeners registered with `onDone` run after DONE. `backend/index.ts`
uses one to make the knowledge base write the business's `Business Profile.md`. A listener that fails is logged and
never fails the job.

1. **Google Places (New) Place Details** (`sources/google-places.ts`, `GOOGLE_PLACES_API_KEY`): name, structured
   address, geo, phones, website, hours, primary type and types, rating and review count, photo resource names,
   business status, Maps URL and editorial summary. If this step fails, the job is `FAILED`.
2. **Website** (`sources/website.ts`): the homepage plus up to 4 same-site pages whose links look like about,
   services, team or contact pages. Extracts the meta description, `mailto:`/`tel:` links, emails and phones in the text,
   social and directory links, "since/established YYYY", and JSON-LD. It also keeps trimmed page text for the merge.
3. **Listings** (`sources/directories.ts`, `sources/web-search.ts`):
   - Listing URLs come from links on the website, plus **Gemini Grounding with Google Search** (an ADK agent with the built-in
     `GOOGLE_SEARCH` tool) when `GEMINI_API_KEY` is set (disable with `BUSINESS_PROFILER_WEB_SEARCH=false`). Only URLs in the response's grounding
     metadata (`groundingChunks[].web.uri`) are kept, so the model cannot invent a listing URL. Those URIs are Google
     redirect links; each is resolved by reading its `Location` header once (SSRF-checked, 5 s, target not fetched),
     and unresolvable ones are dropped. The grounded text segments citing a chunk are kept as weak evidence. Search is
     its own agent run, apart from the business function tools. The Gemini API free tier has no Search grounding. Billing: 5,000 grounding
     queries/month free across Gemini 3/4, then $14 per 1,000 (not included in `costUsd`).
   - Up to 5 directory listing pages (Practo, Justdial, IndiaMART, …) are fetched to collect their title, description
     and JSON-LD. Social pages are recorded but not fetched, because they need a login.
   - Directory **search** pages and Google Search are never scraped. Justdial returns an empty body, IndiaMART a bot
     shell, and Practo a 403 (checked 2026-11-20).
4. **Merge** (`merge.ts`): a deterministic baseline comes first. Google Places owns name, address, geo, primary phone,
   hours, rating, status and Maps URL. The website adds emails, extra phones, socials, the established year and the
   meta description. Next, an optional LLM pass runs through `modules/ai` `createProviderFromEnv` (Gemini via Google ADK). It writes the
   description and extracts services and people from the fetched documents **only**. Every item must cite a fetched URL
   or it is dropped. Places-owned fields are never overridden. Missing fields stay null. With no `GEMINI_API_KEY`, only the
   baseline is used, and `meta.llm.note` says so.

`fieldSources` maps each field to `{ sourceUrl, confidence: high|medium|low }`. Per-item provenance for contacts uses the
keys `phones.<i>` and `emails.<i>`. Services and people carry their own `sourceUrl`. `sources` lists every URL consulted,
with `ok` and a `note`.

`industry` maps Google types to `shared/industries.ts` ids (`industry.ts`), falling back to `general`.

## Network hygiene (`sources/net.ts`)

- Only http(s) on the default ports, with no credentials in the URL.
- DNS is resolved, and private, loopback, link-local, CGNAT and multicast addresses are refused. The check runs again
  on every redirect hop (at most 5 manual redirects).
- Each request has a 10 s timeout, the body is streamed and cut at 1.5 MB, and only text content types are accepted.
- The User-Agent is the generic `ChintuBusinessProfiler/1.0`. At most 4 page fetches run at once across the process.

## Surfaces

- REST (`router.ts`, JWT): `POST /api/business-profiler` `{ placeId }` returns `202 { started: true, profile }` or
  `200 { started: false, profile }`. `GET /api/business-profiler/:placeId` returns `{ profile }`, or `404` if the place
  was never requested.
- MCP (`mcp-tools.ts`): `get_business_profile` (`biz:business:read`) and `run_business_profiler` (`biz:ai:use` +
  `biz:business:read`, `wait_seconds` ≤ 90). MCP tool names cannot contain dots.
- Client: `@chintu/core` `businessProfilerApi` (`packages/core/src/api/business-profiler.ts`).

## Env

`GOOGLE_PLACES_API_KEY` (required) and `BUSINESS_PROFILER_WEB_SEARCH` (optional). The AI module's settings
(`GEMINI_API_KEY`, optional `AI_MODEL`) are reused for the LLM merge and the search.
