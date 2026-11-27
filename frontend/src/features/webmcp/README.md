# WebMCP — Chintu tools for in-browser AI agents

[WebMCP](https://github.com/webmachinelearning/webmcp) (W3C Web Machine Learning CG, draft spec at
<https://webmachinelearning.github.io/webmcp/>) lets a web page register **tools** that an AI agent running
in the browser (a built-in assistant or an extension) can discover and call. This feature registers the
same MCP tools Chintu serves to remote clients at `/mcp`, so a browser agent can work in Chintu as the
signed-in user without a separate OAuth connection.

## How it maps to `/mcp`

|            | Remote MCP (`/mcp`)              | WebMCP (this feature)                                          |
| ---------- | -------------------------------- | -------------------------------------------------------------- |
| Transport  | Streamable HTTP                  | `document.modelContext` / `navigator.modelContext` in the page |
| Credential | OAuth bearer, granted scopes     | The session JWT (`dn_token`)                                   |
| Tool list  | `tools/list`                     | `GET /api/mcp/session/tools`, already filtered to the user     |
| Tool call  | `tools/call`                     | `POST /api/mcp/session/tools/:name` `{ arguments }`            |
| Tools      | `backend/modules/*/mcp-tools.ts` | the same definitions (`backend/modules/mcp/contracts.ts`)      |

Each tool's `execute` posts to the session endpoint and returns an MCP-style result:
`{ result }` becomes `{ content: [{ type: 'text', text: JSON }] }`, and `{ error }` (or 401) becomes
`isError: true`.

## Security

- Tools run **as the signed-in user**. The backend builds the principal from the session (clientId
  `webmcp`). Business and user ids never come from tool arguments.
- **Writes don't happen right away.** A write tool returns a prepared operation
  (`operation_id`, `operation_token`, `preview`, …). Nothing changes until the agent calls
  `commit_operation`, which the backend re-checks for scope and ownership. `commit_operation` is marked
  `consequentialHint`, so agents that honour the hint ask the user to confirm.
- Read tools are marked `untrustedContentHint` because they return customer- and user-written text.
- Tools are registered only while signed in. They are unregistered on sign-out and on unmount, and a 401
  during a call returns an error result.
- By default the draft exposes tools only to same-origin frames and the browser's built-in agents. This
  feature never passes `exposedTo`.

## API compatibility

The code feature-detects and does nothing when WebMCP isn't available. It supports:

- **Current draft:** `document.modelContext.registerTool(tool, { signal })` returns a Promise.
  Unregistering works by aborting the `AbortController`.
- **Older explainer / MCP-B:** `navigator.modelContext.registerTool(tool)` returns `{ unregister() }`.
  If there is no `registerTool`, `provideContext({ tools })` / `clearContext()` is used instead.

## Enabling it

- **Chrome (local dev):** open `chrome://flags/#enable-webmcp-testing`, enable it and relaunch. Chrome 149+
  also runs a WebMCP [origin trial](https://developer.chrome.com/blog/ai-webmcp-origin-trial) for
  production origins. Docs: <https://developer.chrome.com/docs/ai/webmcp>.
- **Edge 150+:** origin trial. **Brave:** Leo, from 1.102.2.
- **Polyfill (optional, not bundled):** the [MCP-B](https://github.com/WebMCP-org/mcp-b) project ships
  `@mcp-b/global`, which installs `navigator.modelContext`, plus a Chrome extension that bridges page
  tools to MCP clients. We add no npm dependency. To try it locally, add the package's IIFE build to
  `index.html` before the app script, pinning a version, e.g.
  `<script src="https://unpkg.com/@mcp-b/global@<version>/dist/index.iife.js"></script>`. Check the
  package README for the current file name. The provider re-checks support on `load`, so a late polyfill
  is picked up. You can also call `useWebMcp().refresh()`.

## Files

- `types.ts` has optional ambient types for `modelContext` and the session-tool DTOs.
- `registry.ts` has `syncWebMcpTools()`, `clearWebMcpTools()`, `executeSessionTool()`, `webMcpApi`
  and `isWebMcpSupported()`.
- `WebMcpProvider.tsx` + `context.ts`: `<WebMcpProvider enabled={!!user}>` and `useWebMcp()` →
  `{ supported, registered, error, syncing, refresh }`.
- `WebMcpStatus.tsx` is the header badge, which links to `/assistant-tools`.
- `AssistantToolsPage.tsx` lists the tools by scope and has a "Try it" runner for read-only tools.

## Testing

1. Sign in. The header badge shows `WebMCP · N tools`, or `WebMCP off` when the browser lacks support.
2. Open `/assistant-tools`, pick a read-only tool and run it with JSON args. This uses the same code path
   as a browser agent.
3. With the Chrome flag on, open DevTools and run
   `await document.modelContext.getTools()`. Then call a tool with
   `await document.modelContext.executeTool(tool, { ... })`, or use the Model Context Tool Inspector
   extension.
4. Sign out. The tools are unregistered.
