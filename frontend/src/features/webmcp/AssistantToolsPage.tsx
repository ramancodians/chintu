import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, Play, RefreshCw } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { useIndustryLabels } from '@/lib/labels';
import type { IndustryLabels } from '@shared/industries';
import { useWebMcp } from './context';
import { executeSessionTool, webMcpApi } from './registry';
import type { SessionTool, WebMcpToolResult } from './types';

/** Friendly group names per `biz:<area>` scope prefix, in display order; industry words where they fit. */
function scopeGroups(labels: IndustryLabels): Array<[string, string]> {
  return [
    [
      'biz:business',
      `${labels.business} setup, ${labels.staffPlural.toLowerCase()} & ${labels.services.toLowerCase()}`,
    ],
    ['biz:customers', labels.customers],
    ['biz:bookings', labels.bookings],
    ['biz:communications', 'Messages & calls'],
    ['biz:billing', 'Payments'],
    ['biz:website', 'Website'],
    ['biz:reports', 'Reports'],
    ['biz:members', 'Team access'],
    ['biz:ai', 'AI assistant'],
  ];
}

function scopeGroup(scope: string, names: Map<string, string>): string {
  if (!scope) return 'General';
  const key = scope.split(':').slice(0, 2).join(':');
  return names.get(key) ?? scope;
}

function isReadOnly(tool: SessionTool): boolean {
  return tool.annotations?.readOnlyHint === true;
}

/** Builds a starter JSON body from the tool's required properties. */
function exampleArgs(tool: SessionTool): string {
  const schema = tool.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] };
  const out: Record<string, unknown> = {};
  for (const key of schema.required ?? []) {
    const type = schema.properties?.[key]?.type;
    out[key] =
      type === 'number' || type === 'integer' ? 0 : type === 'boolean' ? false : type === 'array' ? [] : '';
  }
  return JSON.stringify(out, null, 2);
}

function TryPanel({ tool }: { tool: SessionTool }) {
  const [args, setArgs] = useState(() => exampleArgs(tool));
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<WebMcpToolResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  async function run() {
    let parsed: unknown;
    try {
      parsed = args.trim() ? JSON.parse(args) : {};
    } catch {
      setParseError('Arguments must be valid JSON.');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setParseError('Arguments must be a JSON object.');
      return;
    }
    setParseError(null);
    setRunning(true);
    setOutput(await executeSessionTool(tool.name, parsed as Record<string, unknown>));
    setRunning(false);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-mono text-sm">{tool.name}</CardTitle>
        <CardDescription>
          Runs exactly what a browser agent would call, as you. Only read-only tools can be tried here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Input schema</summary>
          <pre className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-2">
            {JSON.stringify(tool.inputSchema, null, 2)}
          </pre>
        </details>
        <Textarea
          value={args}
          onChange={(e) => setArgs(e.target.value)}
          rows={6}
          spellCheck={false}
          className="font-mono text-xs"
          aria-label="Tool arguments (JSON)"
        />
        {parseError && <p className="text-xs text-destructive">{parseError}</p>}
        <Button size="sm" onClick={run} disabled={running}>
          <Play />
          {running ? 'Running…' : 'Run'}
        </Button>
        {output && (
          <pre
            className={cn(
              'max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs',
              output.isError && 'text-destructive',
            )}
          >
            {output.content.map((c) => c.text).join('\n')}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}

export default function AssistantToolsPage() {
  const { supported, registered, error, syncing, refresh } = useWebMcp();
  const tools = useQuery({ queryKey: ['webmcp', 'session-tools'], queryFn: webMcpApi.listTools });
  const [selected, setSelected] = useState<string | null>(null);

  const labels = useIndustryLabels();
  const groups = useMemo(() => {
    const order = scopeGroups(labels);
    const names = new Map(order);
    const rank = new Map(order.map(([, name], index) => [name, index]));
    const map = new Map<string, SessionTool[]>();
    for (const tool of tools.data ?? []) {
      const group = scopeGroup(tool.scope, names);
      map.set(group, [...(map.get(group) ?? []), tool]);
    }
    return [...map.entries()].sort(
      ([a], [b]) => (rank.get(a) ?? order.length) - (rank.get(b) ?? order.length),
    );
  }, [tools.data, labels]);

  const selectedTool = tools.data?.find((t) => t.name === selected) ?? null;
  const registeredSet = new Set(registered);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Bot className="size-6" /> Assistant tools
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Business tools your browser's AI agent can use through WebMCP. They run as you, limited to what
            your account can do.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            refresh();
            void tools.refetch();
          }}
          disabled={syncing}
        >
          <RefreshCw className={cn(syncing && 'animate-spin')} />
          Refresh
        </Button>
      </div>

      {!supported ? (
        <Alert>
          <AlertTitle>WebMCP is not available in this browser</AlertTitle>
          <AlertDescription>
            Browser agents cannot see these tools yet. In Chrome, enable{' '}
            <code>chrome://flags/#enable-webmcp-testing</code> and reload, or load an MCP-B polyfill. You can
            still try read-only tools below.
          </AlertDescription>
        </Alert>
      ) : error ? (
        <Alert variant="destructive">
          <AlertTitle>Could not register tools</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : (
        <Alert>
          <AlertTitle>{registered.length} tools registered with your browser agent</AlertTitle>
          <AlertDescription>
            Write tools only prepare a change and return a preview. Nothing happens until the agent calls{' '}
            <code>commit_operation</code> with the returned operation id and token.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
        <div className="space-y-6">
          {tools.isLoading &&
            Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-28 w-full rounded-xl" />)}
          {tools.isError && (
            <Alert variant="destructive">
              <AlertTitle>Could not load tools</AlertTitle>
              <AlertDescription>
                {tools.error instanceof Error ? tools.error.message : 'Request failed'}
              </AlertDescription>
            </Alert>
          )}
          {tools.data?.length === 0 && (
            <p className="text-sm text-muted-foreground">No tools are available for your account.</p>
          )}
          {groups.map(([group, items]) => (
            <section key={group} className="space-y-2">
              <h2 className="text-sm font-semibold text-muted-foreground">
                {group} <span className="font-normal">· {items.length}</span>
              </h2>
              <Card className="py-0">
                <ul className="divide-y">
                  {items.map((tool) => {
                    const readOnly = isReadOnly(tool);
                    return (
                      <li key={tool.name} className="flex items-start gap-3 px-4 py-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-medium">{tool.name}</span>
                            <Badge variant={readOnly ? 'secondary' : 'outline'}>
                              {readOnly ? 'read' : 'write'}
                            </Badge>
                            {supported && registeredSet.has(tool.name) && (
                              <Badge variant="ghost" className="text-emerald-700 dark:text-emerald-300">
                                registered
                              </Badge>
                            )}
                          </div>
                          <p className="mt-1 text-sm text-muted-foreground">{tool.description}</p>
                          <p className="mt-0.5 font-mono text-xs text-muted-foreground/70">{tool.scope}</p>
                        </div>
                        {readOnly && (
                          <Button
                            size="xs"
                            variant={selected === tool.name ? 'default' : 'outline'}
                            onClick={() => setSelected(tool.name)}
                          >
                            Try it
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Card>
            </section>
          ))}
        </div>
        <aside className="lg:sticky lg:top-6 lg:self-start">
          {selectedTool ? (
            <TryPanel key={selectedTool.name} tool={selectedTool} />
          ) : (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Try it</CardTitle>
                <CardDescription>Pick a read-only tool to run it with JSON arguments.</CardDescription>
              </CardHeader>
            </Card>
          )}
        </aside>
      </div>
    </div>
  );
}
