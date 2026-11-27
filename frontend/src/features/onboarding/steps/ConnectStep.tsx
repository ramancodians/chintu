import { Link } from 'react-router-dom';
import { CheckCircle2, ExternalLink, Loader2 } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CopyButton, CopyField, useActiveConnections, useMcpUrl } from '@/features/business';
import { useWebMcp } from '@/features/webmcp';
import type { ReactNode } from 'react';
import type { IndustryTemplate } from '@shared/industries';

function Steps({ items }: { items: ReactNode[] }) {
  return (
    <ol className="list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground marker:text-foreground">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ol>
  );
}

function ConnectionIndicator() {
  const { active } = useActiveConnections(3000);
  const latest = [...active].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return latest ? (
    <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
      <CheckCircle2 className="size-4" aria-hidden="true" />
      <span>
        Connected ✓ <span className="font-semibold">{latest.client.name}</span>
      </span>
    </div>
  ) : (
    <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
      Waiting for your assistant…
    </div>
  );
}

function WebMcpPanel() {
  const webmcp = useWebMcp();
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Browsers with WebMCP let an agent use your business tools right in this tab — no setup, you stay
        signed in.
      </p>
      <p className="text-sm">
        {webmcp.supported ? (
          <span className="font-medium text-emerald-700">
            This browser supports WebMCP · {webmcp.registered.length} tools registered
          </span>
        ) : (
          <span className="text-muted-foreground">This browser doesn’t expose WebMCP yet.</span>
        )}
      </p>
      <Link
        to="/assistant-tools"
        className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
      >
        Open assistant tools
        <ExternalLink className="size-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}

export function ConnectStep({
  template,
  websiteUrl,
}: {
  template: IndustryTemplate;
  websiteUrl: string | null;
}) {
  const mcpUrl = useMcpUrl();
  const claudeCmd = `claude mcp add --transport http d10-lite ${mcpUrl}`;
  const codexAdd = `codex mcp add d10-lite --url ${mcpUrl}`;
  const codexLogin = 'codex mcp login d10-lite';

  return (
    <div className="space-y-6">
      {websiteUrl && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border px-4 py-3 text-sm">
          <span className="text-muted-foreground">Your website:</span>
          <a
            href={websiteUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            {websiteUrl.replace(/^https?:\/\//, '')}
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm font-semibold">Your Business MCP URL</p>
        <CopyField value={mcpUrl} label="Copy URL" />
      </div>

      <Tabs defaultValue="claude">
        <TabsList className="w-full flex-wrap sm:w-fit">
          <TabsTrigger value="claude">Claude</TabsTrigger>
          <TabsTrigger value="chatgpt">ChatGPT</TabsTrigger>
          <TabsTrigger value="codex">Codex</TabsTrigger>
          <TabsTrigger value="webmcp">This browser</TabsTrigger>
        </TabsList>
        <TabsContent value="claude" className="space-y-4 pt-3">
          <div className="space-y-2">
            <p className="font-medium">Claude desktop or claude.ai</p>
            <Steps
              items={[
                'Open Settings → Connectors → Add custom connector.',
                'Name it “D10 Lite” and paste your MCP URL.',
                'Click Connect and approve access in D10 Lite.',
              ]}
            />
          </div>
          <div className="space-y-2">
            <p className="font-medium">Claude Code</p>
            <CopyField value={claudeCmd} />
            <p className="text-xs text-muted-foreground">
              Then run /mcp in Claude Code and choose “Authenticate”.
            </p>
          </div>
        </TabsContent>
        <TabsContent value="chatgpt" className="space-y-2 pt-3">
          <Steps
            items={[
              'Open Settings → Apps & Connectors → Advanced settings and turn on Developer mode.',
              'Click Create (add connector), name it “D10 Lite” and paste your MCP URL.',
              'Choose OAuth authentication, save, then approve access in D10 Lite.',
              'In a chat, enable the D10 connector from the + menu.',
            ]}
          />
        </TabsContent>
        <TabsContent value="codex" className="space-y-2 pt-3">
          <p className="text-muted-foreground">Run in your terminal:</p>
          <CopyField value={codexAdd} />
          <CopyField value={codexLogin} />
        </TabsContent>
        <TabsContent value="webmcp" className="pt-3">
          <WebMcpPanel />
        </TabsContent>
      </Tabs>

      <ConnectionIndicator />

      <div className="space-y-2">
        <p className="text-sm font-semibold">Try asking</p>
        <ul className="space-y-1.5">
          {template.examplePrompts.map((prompt) => (
            <li
              key={prompt}
              className="flex items-center justify-between gap-2 rounded-xl border border-border py-1.5 pr-1.5 pl-3 text-sm"
            >
              <span>“{prompt}”</span>
              <CopyButton value={prompt} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
