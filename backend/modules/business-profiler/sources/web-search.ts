/**
 * Web search for directory listings with Gemini **Grounding with Google Search**, run as a Google ADK agent with
 * the built-in `GOOGLE_SEARCH` tool (same model and key as modules/ai), never by scraping a search engine.
 * - Only URLs that appear in the grounding metadata (`groundingChunks[].web.uri`) are kept, so the model cannot
 *   invent a listing URL. URLs named in the model's text are ignored.
 * - Grounding URIs are Google redirect links (vertexaisearch.cloud.google.com/grounding-api-redirect/…). Each is
 *   resolved by reading its `Location` header once (SSRF-checked, 5 s timeout, target not fetched); a link that
 *   cannot be resolved is dropped.
 * - The grounded text segments that cite a chunk (`groundingSupports`) are kept as that citation's snippet.
 * - Search is its own agent run: built-in search is kept apart from the business function tools.
 * - The Gemini API free tier has no Google Search grounding; on it this returns a provider-error note.
 * Off when GEMINI_API_KEY is unset or BUSINESS_PROFILER_WEB_SEARCH=false.
 */
import { GOOGLE_SEARCH } from '@google/adk';
import type { GroundingMetadata } from '@google/genai';
import { createModelFromEnv, ProviderError, runAgent, type AgentRunOutput } from '../../ai';
import { recordAiSupplierCost } from '../../ai-credits/metering';
import { canonicalListingUrl, classifyUrl } from './directories';
import { readRedirectLocation } from './net';

export interface WebCitation {
  url: string;
  title: string | null;
  snippet: string | null;
}

export interface WebSearchResult {
  available: boolean;
  query: string;
  fetchedAt: string;
  citations: WebCitation[];
  listings: Array<{ kind: 'directory' | 'social'; source: string; url: string }>;
  /** Google Search queries the model ran (each is billed as one grounding query). */
  searchQueries?: string[];
  note?: string;
  /** Token cost only; grounding queries are billed separately. */
  costUsd?: number;
}

const SEARCH_TIMEOUT_MS = 60_000;
const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';

export function webSearchConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.GEMINI_API_KEY?.trim()) && env.BUSINESS_PROFILER_WEB_SEARCH !== 'false';
}

/** Grounding redirect → real URL (one Location read, never followed). Direct URLs pass through. */
async function resolveGroundingUri(uri: string): Promise<string | null> {
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host !== GROUNDING_REDIRECT_HOST) return uri;
  try {
    return await readRedirectLocation(uri);
  } catch {
    return null;
  }
}

function snippetsByChunk(metadata: GroundingMetadata | undefined): Map<number, string> {
  const out = new Map<number, string>();
  const supports = metadata?.groundingSupports ?? [];
  for (const support of supports) {
    const text = support.segment?.text?.trim();
    if (!text) continue;
    for (const index of support.groundingChunkIndices ?? []) {
      const prev = out.get(index);
      out.set(index, (prev ? `${prev} ${text}` : text).slice(0, 1_500));
    }
  }
  return out;
}

export async function searchListings(name: string, city: string | null): Promise<WebSearchResult> {
  const query = [name, city].filter(Boolean).join(' ');
  const fetchedAt = new Date().toISOString();
  const base = { available: true, query, fetchedAt, citations: [], listings: [] };
  if (!webSearchConfigured()) return { ...base, available: false, note: 'Web search not configured' };

  const model = createModelFromEnv();
  const prompt = [
    `Search the web for public listing pages for this exact business: "${query}".`,
    "Look for: Practo, Justdial, IndiaMART, Sulekha, Lybrate, Yellow Pages-style directories, and the business's own",
    'Facebook, Instagram, LinkedIn, YouTube pages. Only the page for THIS business (same name and city), not search',
    'or category pages. Briefly list what you found for each page.',
  ].join(' ');

  let run: AgentRunOutput;
  try {
    run = await runAgent({
      model,
      userId: 'business-profiler',
      newMessage: { role: 'user', parts: [{ text: prompt }] },
      tools: [GOOGLE_SEARCH],
      maxLlmCalls: 2,
      maxOutputTokens: 1_500,
      timeoutMs: SEARCH_TIMEOUT_MS,
    });
  } catch (err) {
    await recordAiSupplierCost({
      attemptKey: 'grounded-search',
      provider: 'google-search',
      payer: 'd10',
      source: 'grounding-attempt',
      status: 'unknown',
    });
    const status = err instanceof ProviderError ? err.status : undefined;
    return {
      ...base,
      note: typeof status === 'number' ? `Provider HTTP ${status}` : 'Provider request failed',
    };
  }

  // One search turn normally yields one grounded response; merge them if the agent produced more.
  const metadata: GroundingMetadata | undefined = run.groundingMetadata.length
    ? {
        groundingChunks: run.groundingMetadata.flatMap((m) => m.groundingChunks ?? []),
        groundingSupports:
          run.groundingMetadata.length === 1 ? run.groundingMetadata[0]!.groundingSupports : [],
        webSearchQueries: run.groundingMetadata.flatMap((m) => m.webSearchQueries ?? []),
      }
    : undefined;
  await recordAiSupplierCost({
    attemptKey: 'grounded-search',
    provider: 'google-search',
    payer: 'd10',
    source: 'grounding-attempt',
    status: 'unknown',
    ...(metadata?.webSearchQueries?.length ? { units: metadata.webSearchQueries.length } : {}),
  });
  const chunks = metadata?.groundingChunks ?? [];
  const snippets = snippetsByChunk(metadata);
  const resolved = await Promise.all(
    chunks.map(async (chunk, index) => {
      const uri = chunk.web?.uri;
      if (!uri) return null;
      const real = await resolveGroundingUri(uri);
      if (!real) return null;
      try {
        return {
          url: canonicalListingUrl(real),
          title: chunk.web?.title?.slice(0, 300) ?? null,
          snippet: snippets.get(index) ?? null,
        };
      } catch {
        return null;
      }
    }),
  );

  const citations: WebCitation[] = [];
  const seen = new Set<string>();
  for (const citation of resolved) {
    if (!citation || seen.has(citation.url)) continue;
    seen.add(citation.url);
    citations.push(citation);
  }
  const listings: WebSearchResult['listings'] = [];
  for (const { url } of citations) {
    const kind = classifyUrl(url);
    if (kind) listings.push({ ...kind, url });
  }

  return {
    ...base,
    citations,
    listings,
    searchQueries: metadata?.webSearchQueries ?? [],
    costUsd: run.costUsd,
  };
}
