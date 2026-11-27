import { useEffect, useState } from 'react';
import { Bot, Check, Copy, Plug } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { mcpApi, type McpConnection, type McpServerInfo } from './api';

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
}

function CodeLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto rounded-xl border border-border bg-muted/50 px-3 py-2 font-mono text-xs leading-5">
        {text}
      </pre>
      <CopyButton text={text} label={label} />
    </div>
  );
}

/** Fallback when /api/mcp/server-info does not list scopes (see docs/GENERIC_PLATFORM.md). */
const SPEC_SCOPES = [
  'biz:business:read',
  'biz:business:write',
  'biz:members:manage',
  'biz:customers:read',
  'biz:customers:write',
  'biz:bookings:read',
  'biz:bookings:write',
  'biz:communications:read',
  'biz:communications:write',
  'biz:billing:read',
  'biz:billing:write',
  'biz:website:read',
  'biz:website:write',
  'biz:reports:read',
  'biz:ai:use',
];

function setupCommands(url: string, scopes: string[]) {
  return {
    claude: [
      `claude mcp add-json d10-lite '${JSON.stringify({ type: 'http', url, oauth: { scopes: scopes.join(' ') } })}'`,
      'claude mcp login d10-lite',
    ],
    codex: [`codex mcp add d10-lite --url ${url}`, `codex mcp login d10-lite --scopes ${scopes.join(',')}`],
  };
}

/** `/connections` — MCP server URL, client setup, and the AI clients authorized for this account. */
export default function ConnectionsPage() {
  const [info, setInfo] = useState<McpServerInfo | null>(null);
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [checkedAt, setCheckedAt] = useState(() => Date.now());

  useEffect(() => {
    mcpApi
      .serverInfo()
      .then(setInfo)
      .catch(() => setInfo(null));
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    mcpApi
      .connections()
      .then((rows) => {
        if (active) {
          setConnections(rows);
          setCheckedAt(Date.now());
        }
      })
      .catch(() => {
        if (active) setError('Could not load your AI connections. Try again.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [reload]);

  async function revoke(id: string) {
    setBusy(true);
    setError('');
    try {
      await mcpApi.revoke(id);
      setConnections((rows) =>
        rows.map((row) => (row.id === id ? { ...row, revokedAt: new Date().toISOString() } : row)),
      );
      setPending(null);
    } catch {
      setError('Could not confirm revocation. Reload the list before trying again.');
    } finally {
      setBusy(false);
    }
  }

  const scopeLabel = (scope: string) => info?.scopes[scope] ?? scope;
  const url = info?.mcpUrl ?? null;
  const listedScopes = info ? Object.keys(info.scopes ?? {}) : [];
  const allScopes = listedScopes.length > 0 ? listedScopes : SPEC_SCOPES;
  const commands = url ? setupCommands(url, allScopes) : null;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">AI connections</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Run your business from Claude, ChatGPT, Codex or any MCP client. Your assistant signs in through
          your browser; you approve which business and permissions it gets.
        </p>
      </div>

      <Card>
        <CardContent className="space-y-5">
          <div className="flex items-center gap-3">
            <span className="flex size-10 items-center justify-center rounded-xl bg-white text-primary shadow-sm ring-1 ring-border dark:bg-card">
              <Plug className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-base font-semibold">MCP server</h2>
              <p className="text-sm text-muted-foreground">
                Remote server (Streamable HTTP) with OAuth sign-in.
              </p>
            </div>
          </div>

          {info && !info.enabled && (
            <p className="text-sm text-muted-foreground">Remote MCP is turned off on this server.</p>
          )}
          {url && commands && (
            <>
              <CodeLine text={url} label="Copy MCP server URL" />
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">Claude Code</h3>
                {commands.claude.map((line) => (
                  <CodeLine key={line} text={line} label="Copy Claude Code command" />
                ))}
                <p className="text-xs text-muted-foreground">
                  Or run <code className="font-mono">/mcp</code> inside Claude Code and choose Authenticate.
                </p>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">Claude (web and desktop)</h3>
                <p className="text-sm text-muted-foreground">
                  Open Settings → Connectors → Add custom connector, paste the server URL above, then click
                  Connect and approve access in the browser window that opens.
                </p>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">ChatGPT</h3>
                <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
                  <li>
                    Open Settings → Apps &amp; Connectors → Advanced settings and turn on Developer mode
                    (workspace admins may need to allow custom connectors).
                  </li>
                  <li>
                    Choose Create (add a custom connector), name it D10 Lite, paste the server URL above and
                    pick OAuth as the authentication.
                  </li>
                  <li>Sign in with Google when prompted and approve your business and permissions.</li>
                  <li>In a new chat, enable the D10 Lite connector from the tools menu and ask away.</li>
                </ol>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">Codex</h3>
                {commands.codex.map((line) => (
                  <CodeLine key={line} text={line} label="Copy Codex command" />
                ))}
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                These request every permission; you can remove scopes before running them. Other clients: add
                the URL as a remote MCP server with OAuth. Never paste your D10 Lite session or password into
                an assistant.
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <h2 className="text-base font-semibold">Authorized assistants</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Revoking stops the assistant immediately. Data it already received is not deleted.
          </p>

          {loading && (
            <p role="status" className="mt-4 text-sm text-muted-foreground">
              Loading connections…
            </p>
          )}
          {error && (
            <div role="alert" className="mt-4 space-y-2">
              <p className="text-sm text-destructive">{error}</p>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setReload((value) => value + 1)}
              >
                Reload
              </Button>
            </div>
          )}
          {!loading && !error && connections.length === 0 && (
            <div className="flex flex-col items-center px-6 py-10 text-center">
              <Bot className="size-6 text-muted-foreground" aria-hidden="true" />
              <p className="mt-2 text-sm text-muted-foreground">No AI assistants connected yet.</p>
            </div>
          )}

          <ul className="mt-4 divide-y divide-border">
            {connections.map((connection) => {
              const expired = new Date(connection.expiresAt).getTime() <= checkedAt;
              const inactive = !!connection.revokedAt || expired;
              return (
                <li key={connection.id} className="py-4 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold break-words">{connection.client.name}</p>
                    <Badge variant={inactive ? 'outline' : 'secondary'}>
                      {connection.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active'}
                    </Badge>
                  </div>
                  <p className="mt-1 text-sm break-words text-muted-foreground">
                    {connection.business.name} · connected{' '}
                    {new Date(connection.createdAt).toLocaleDateString()} ·{' '}
                    {inactive ? 'ended' : `expires ${new Date(connection.expiresAt).toLocaleDateString()}`}
                  </p>
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {connection.scopes.map((scope) => (
                      <li key={scope}>
                        <Badge variant="outline" title={scope}>
                          {scopeLabel(scope)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                  {!inactive &&
                    (pending === connection.id ? (
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <span className="text-sm">Revoke this connection?</span>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={busy}
                          onClick={() => void revoke(connection.id)}
                        >
                          {busy ? 'Revoking…' : 'Revoke'}
                        </Button>
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => setPending(null)}>
                          Keep
                        </Button>
                      </div>
                    ) : (
                      <Button
                        className="mt-3"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setPending(connection.id)}
                      >
                        Revoke access
                      </Button>
                    ))}
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
