/**
 * Web search for directory listings with **OpenRouter web search** (`plugins: [{ id: 'web', engine: 'exa' }]`) on the
 * same model as modules/ai (DeepSeek v4.1 Flash, cheapest provider), never by scraping a search engine.
 * - Only URLs that come back as `url_citation` annotations on the message are kept, so the model cannot invent a
 *   listing URL. URLs named only in the model's text are ignored.
 * - The citation's `content` (or the cited text span) is kept as that citation's snippet.
 * - Search is its own single call, kept apart from the business function tools.
 * - `usage.cost` from OpenRouter includes the web plugin charge and is metered as one supplier cost.
 * Off when OPENROUTER_API_KEY is unset or BUSINESS_PROFILER_WEB_SEARCH=false.
 */
import { createModelFromEnv, openRouterApiKey, openRouterChat, type OpenRouterChatResponse } from '../../ai';
import { recordAiSupplierCost } from '../../ai-credits/metering';
import { canonicalListingUrl, classifyUrl } from './directories';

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
  /** Kept for API compatibility; OpenRouter web search does not report its queries. */
  searchQueries?: string[];
  note?: string;
  /** Total OpenRouter cost (tokens + web plugin). */
  costUsd?: number;
}

const SEARCH_TIMEOUT_MS = 60_000;
const WEB_PLUGIN = { id: 'web', engine: 'exa', max_results: 5 } as const;

export function webSearchConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(openRouterApiKey(env)) && env.BUSINESS_PROFILER_WEB_SEARCH !== 'false';
}

/** Web-search prompt (also shown on the dev /agents page). */
export function buildListingSearchPrompt(query: string): string {
  return [
    `Search the web for public listing pages for this exact business: "${query}".`,
    "Look for: Practo, Justdial, IndiaMART, Sulekha, Lybrate, Yellow Pages-style directories, and the business's own",
    'Facebook, Instagram, LinkedIn, YouTube pages. Only the page for THIS business (same name and city), not search',
    'or category pages. Briefly list what you found for each page.',
  ].join(' ');
}

export async function searchListings(name: string, city: string | null): Promise<WebSearchResult> {
  const query = [name, city].filter(Boolean).join(' ');
  const fetchedAt = new Date().toISOString();
  const base = { available: true, query, fetchedAt, citations: [], listings: [] };
  const apiKey = openRouterApiKey();
  if (!webSearchConfigured() || !apiKey) return { ...base, available: false, note: 'Web search not configured' };

  const model = createModelFromEnv();
  let json: OpenRouterChatResponse;
  try {
    json = await openRouterChat(
      apiKey,
      {
        model: model.model,
        messages: [{ role: 'user', content: buildListingSearchPrompt(query) }],
        plugins: [WEB_PLUGIN],
        max_tokens: 1_500,
      },
      AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    );
  } catch (err) {
    await recordAiSupplierCost({
      attemptKey: 'web-search',
      provider: 'openrouter',
      model: model.model,
      payer: 'd10',
      source: 'web-search-attempt',
      status: 'unknown',
    });
    const status = (err as { status?: unknown })?.status;
    return {
      ...base,
      note: typeof status === 'number' ? `Provider HTTP ${status}` : 'Provider request failed',
    };
  }

  const usage = json.usage;
  const costUsd = typeof usage?.cost === 'number' ? usage.cost : undefined;
  const costMicros = costUsd === undefined ? 0 : Math.round(costUsd * 1_000_000);
  await recordAiSupplierCost({
    attemptKey: 'web-search',
    provider: 'openrouter',
    model: model.model,
    payer: 'd10',
    source: 'web-search',
    status: costUsd === undefined ? 'unknown' : costMicros > 0 ? 'reported' : 'zero',
    ...(costMicros > 0 ? { costMicros, currency: 'USD' } : {}),
    inputTokens: usage?.prompt_tokens,
    outputTokens: usage?.completion_tokens,
  });

  const message = json.choices?.[0]?.message;
  const text = message?.content ?? '';
  const citations: WebCitation[] = [];
  const seen = new Set<string>();
  for (const annotation of message?.annotations ?? []) {
    const cite = annotation.type === 'url_citation' ? annotation.url_citation : undefined;
    if (!cite?.url) continue;
    let url: string;
    try {
      url = canonicalListingUrl(cite.url);
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const span =
      typeof cite.start_index === 'number' && typeof cite.end_index === 'number'
        ? text.slice(cite.start_index, cite.end_index).trim()
        : '';
    const snippet = (cite.content?.trim() || span || '').slice(0, 1_500) || null;
    citations.push({ url, title: cite.title?.slice(0, 300) ?? null, snippet });
  }
  const listings: WebSearchResult['listings'] = [];
  for (const { url } of citations) {
    const kind = classifyUrl(url);
    if (kind) listings.push({ ...kind, url });
  }

  return { ...base, citations, listings, searchQueries: [], costUsd };
}
