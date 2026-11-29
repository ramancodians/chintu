/** DEV ONLY (/agents): every agent in Chintu, its tools and its exact instructions. Data: GET /api/dev/agents. */
import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Copy } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';

interface Tool {
  name: string;
  description: string;
  scope?: string;
  kind?: 'read' | 'prepare' | 'write';
  ownerOnly?: boolean;
  feature?: string | null;
}
interface Entry {
  id: string;
  name: string;
  type: 'ai-agent' | 'mcp-toolkit';
  module: string;
  model?: string | null;
  maxSteps?: number | null;
  summary: string | null;
  tools: Tool[];
  instructions?: { label: string; text: string }[];
  operations?: { action: string; scopes: string[] }[];
}
interface Catalog {
  agents: Entry[];
  toolkits: Entry[];
  totals: { agents: number; toolkits: number; mcpTools: number };
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="absolute top-2 right-2 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      title="Copy"
    >
      {done ? <Check className="size-4" /> : <Copy className="size-4" />}
    </button>
  );
}

function matches(entry: Entry, q: string) {
  if (!q) return true;
  const hay = [
    entry.name,
    entry.module,
    entry.summary ?? '',
    ...entry.tools.flatMap((t) => [t.name, t.description]),
    ...(entry.instructions ?? []).map((i) => i.text),
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function EntryCard({ entry, query }: { entry: Entry; query: string }) {
  const [open, setOpen] = useState(false);
  const tools = query
    ? entry.tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(query))
    : entry.tools;
  const showOpen = open || (!!query && tools.length > 0 && tools.length < entry.tools.length);
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{entry.name}</h2>
        <Badge variant={entry.type === 'ai-agent' ? 'default' : 'secondary'}>
          {entry.type === 'ai-agent' ? 'AI agent' : 'MCP toolkit'}
        </Badge>
        <span className="font-mono text-xs text-muted-foreground">modules/{entry.module}</span>
        {entry.model && <Badge variant="outline">{entry.model}</Badge>}
        {entry.maxSteps ? <Badge variant="outline">max {entry.maxSteps} steps</Badge> : null}
      </div>
      {entry.summary && <p className="mt-2 line-clamp-3 text-sm text-muted-foreground">{entry.summary}</p>}

      {entry.tools.length > 0 && (
        <div className="mt-3">
          <button
            type="button"
            className="flex items-center gap-1 text-sm font-medium"
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronRight className={`size-4 transition-transform ${showOpen ? 'rotate-90' : ''}`} />
            {entry.tools.length} tools
          </button>
          {showOpen && (
            <ul className="mt-2 divide-y rounded border text-sm">
              {tools.map((t) => (
                <li key={t.name} className="p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="font-mono text-xs font-semibold">{t.name}</code>
                    {t.kind && (
                      <Badge variant={t.kind === 'read' ? 'outline' : 'destructive'}>{t.kind}</Badge>
                    )}
                    {t.scope && <span className="font-mono text-xs text-muted-foreground">{t.scope}</span>}
                    {t.ownerOnly && <Badge variant="outline">owner</Badge>}
                    {t.feature && <Badge variant="secondary">{t.feature}</Badge>}
                  </div>
                  <p className="mt-1 text-muted-foreground">{t.description}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {entry.instructions?.map((i) => (
        <div key={i.label} className="mt-3">
          <div className="mb-1 text-xs font-medium text-muted-foreground">{i.label}</div>
          <div className="relative">
            <pre className="max-h-80 overflow-auto rounded bg-muted p-3 pr-10 font-mono text-xs whitespace-pre-wrap">
              {i.text}
            </pre>
            <CopyButton text={i.text} />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function DevAgents() {
  const [data, setData] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();

  useEffect(() => {
    fetch('/api/dev/agents')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);

  const entries = useMemo(
    () => (data ? [...data.agents, ...data.toolkits].filter((e) => matches(e, query)) : []),
    [data, query],
  );

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-xl font-semibold">Agents</h1>
        {data && (
          <span className="text-sm text-muted-foreground">
            {data.totals.agents} agents · {data.totals.toolkits} toolkits · {data.totals.mcpTools} MCP tools
          </span>
        )}
      </div>
      <Input placeholder="Search agents, tools, prompts…" value={q} onChange={(e) => setQ(e.target.value)} />
      {error && <p className="text-sm text-destructive">Failed to load: {error}</p>}
      {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {entries.map((e) => (
        <EntryCard key={e.id} entry={e} query={query} />
      ))}
    </div>
  );
}
