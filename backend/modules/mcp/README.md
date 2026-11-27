# MCP module (core)

d10-lite is a generic business-automation platform whose main surface is a **Business MCP** ("ready in 5 minutes"):
every feature module exposes its capabilities as MCP tools, served to

- **remote MCP clients** (Claude Code, Codex, Claude connectors, …) over Streamable HTTP at `/mcp` with OAuth 2.1, and
- the **in-browser agent** (WebMCP, `navigator.modelContext`) via `/api/mcp/session/*` using the signed-in JWT.

Ported from `../d10/backend/modules/mcp` (auth, oauth, oauth-provider, oauth-metadata, operations, server, transport,
mount). Dropped vs D10: the restricted ChatGPT resource, `D10_MCP_ALLOWED_USER_IDS` pilot gating, phone-verification
requirement, Postgres row locks. D10's `@modelcontextprotocol/server-legacy/auth` router is replaced by hand-written
endpoints with the same behaviour (only `@modelcontextprotocol/server` + `@modelcontextprotocol/node` are used).

## Files

| File                         | Purpose                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `contracts.ts`               | Shared contract: `McpPrincipal`, `MCP_SCOPES`, `McpToolDefinition`, `McpOperationHandler`, `McpModuleContribution`. |
| `config.ts`                  | `resolveMcpConfig()` → `{ enabled, baseUrl, appUrl }`.                                                              |
| `auth.ts`                    | Token hashing, business rights (owner / ACTIVE member), live principal checks, browser JWT, bearer → principal.     |
| `oauth-metadata.ts`          | Client validation, loopback redirect matching, CIMD fetch (HTTPS, DNS-pinned, private ranges blocked).              |
| `oauth-provider.ts`          | Authorization-code + PKCE, token issue, refresh rotation with reuse detection, revocation.                          |
| `oauth.ts`                   | Express routers: discovery, `/oauth/mcp/*`, consent + connections + server-info under `/api/mcp`.                   |
| `registry.ts`                | `createMcpRegistry(contributions)` + core tools (`get_connection_context`, `commit_operation`, `get_operation`).    |
| `operations.ts`              | `McpOperationService`: durable prepare/commit with HMAC tokens, idempotency and exact replay.                       |
| `executor.ts`                | Shared runtime: scope gate, live `ownerOnly`, audit events, `publicError` mapping.                                  |
| `server.ts` / `transport.ts` | Per-principal `McpServer`, Streamable HTTP (stateless JSON) with host/origin checks.                                |
| `session.ts`                 | `createMcpSessionRouter` — WebMCP tool list/call for the signed-in browser user.                                    |
| `mount.ts`                   | `mountMcp(app, prisma, jwtSecret, { contributions, resolveTimezone? })`.                                            |

Prisma models: `backend/prisma/schema/mcp.prisma` — `McpOAuthClient`, `McpAuthorizationRequest`, `McpGrant`,
`McpToken`, `McpOperation`, `McpAuditEvent` (scope lists are Json arrays; user/business ids are plain strings).

## Configuration

| Env                | Default                                     | Meaning                                                                                  |
| ------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `D10_MCP_ENABLED`  | on in dev, off in production unless `true`  | Remote MCP + OAuth. WebMCP session API is always mounted.                                |
| `D10_MCP_BASE_URL` | dev `http://localhost:3000`; prod `APP_URL` | API origin: OAuth issuer, resource `${base}/mcp`. HTTPS required except loopback in dev. |
| `APP_URL`          | dev `http://localhost:6173`; prod base URL  | Frontend origin; consent URL is `${APP_URL}/mcp/authorize?request=…`.                    |
| `JWT_SECRET`       | —                                           | Browser session verification and HMAC for consent nonces / operation tokens.             |

## Endpoints

| Method + path                                                 | Auth          | Notes                                                                                                                  |
| ------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /.well-known/oauth-protected-resource[/mcp]`             | —             | RFC 9728; `resource = ${base}/mcp`.                                                                                    |
| `GET /.well-known/oauth-authorization-server`                 | —             | RFC 8414; S256 only, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`. |
| `GET\|POST /oauth/mcp/authorize`                              | —             | Validates client + redirect, stores request (10 min), redirects to the frontend consent page.                          |
| `POST /oauth/mcp/token`                                       | public client | `authorization_code` (PKCE S256, code 2 min, single use) and `refresh_token` (rotation; reuse revokes the grant).      |
| `POST /oauth/mcp/register`                                    | —             | RFC 7591 DCR, public clients only, HTTPS or loopback redirects.                                                        |
| `POST /oauth/mcp/revoke`                                      | public client | RFC 7009; revokes the whole grant.                                                                                     |
| `GET /api/mcp/server-info`                                    | —             | `{ enabled, mcpUrl, scopes, defaultScopes }` for the connections page.                                                 |
| `GET /api/mcp/consent/:requestId`                             | browser JWT   | Client name, requested scopes + descriptions, eligible `businesses` (choose the business), consent nonce.              |
| `POST /api/mcp/consent/:requestId`                            | browser JWT   | `{ decision, businessId?, consentNonce }` → `{ redirectUrl }` (code + state + iss, or `error=access_denied`).          |
| `GET /api/mcp/connections`, `DELETE /api/mcp/connections/:id` | browser JWT   | List / revoke my grants (`connections[].business: { id, name }`).                                                      |
| `GET /api/mcp/session/tools`                                  | browser JWT   | `{ tools: [{ name, description, inputSchema, annotations, scope }] }`.                                                 |
| `POST /api/mcp/session/tools/:name`                           | browser JWT   | `{ arguments }` → `{ result }` or `{ error: { code, message, receipt_id } }` (HTTP 200 for tool errors).               |
| `POST /mcp`                                                   | OAuth bearer  | Streamable HTTP. `401` + `WWW-Authenticate: Bearer resource_metadata=…` when unauthenticated.                          |

Tokens: access `d10_mcp_…` (15 min, audience-bound to `${base}/mcp`), refresh `d10_refresh_…` (until grant expiry).
Grants last 30 days. Only SHA-256 hashes are stored.

## Scopes and principals

Scopes are `MCP_SCOPES` in `contracts.ts` (`biz:*`, see `docs/GENERIC_PLATFORM.md`). A client that requests none gets
every `biz:*:read` scope. One grant = one user + one client + one business (chosen at consent from the user's primary
business, owned businesses and ACTIVE memberships). The business owner can grant all scopes; members can grant their
membership's `scopes` minus the owner-only scopes (`biz:business:write`, `biz:members:manage`, `biz:website:write`,
`MCP_OWNER_ONLY_SCOPES` in `auth.ts`).

Every `/mcp` request re-derives the principal (`businessId`, `businessOwnerUserId`) from the token and re-checks the
grant and live business rights (owner, or ACTIVE `BusinessMembership`, intersecting membership scopes). If the subject
lost access, all their grants for that business are revoked. WebMCP principals are
`{ clientId: 'webmcp', grantId: 'session' }` with every scope the user holds at their business. The principal timezone
comes from `resolveTimezone` (`backend/index.ts` passes the business module's `resolveBusinessTimezone`; fallback: the
owner's profile timezone, else Asia/Kolkata).

`get_connection_context` (call first) returns the business, user, scopes, timezone, available tools and the industry
template data — `industry: { id, name }`, `labels` (template labels from `shared/industries.ts` with `Business.labels`
overrides) and enabled `modules` — so assistants use the business's words ("clients", "stylists") while tool names
and fields stay generic.

Before a handler runs: the tool's `scope` and all `requiredScopes` must be granted, and `ownerOnly` is checked live
against the DB. `tools/list` (and the session list) only include tools the principal can use.

## Prepared writes

Write tools never mutate directly. They call `ctx.prepareOperation({ action, command, preview, idempotencyKey? })`,
which stores the command/preview (10 min) and returns `{ operation_id, operation_token, preview, expires_at,
status: 'pending' }`. The client shows the preview, then calls `commit_operation { operation_id, operation_token }`.
Commit verifies the HMAC token (bound to user, client, grant, business), re-checks the grant, the handler's scopes and
`ownerOnly`, then runs the registered `McpOperationHandler.execute(tx, principal, command, operationId)` once inside
`prisma.$transaction`. Committing an executed operation returns the stored result (`replayed: true`). The same
idempotency key with different parameters → `IDEMPOTENCY_CONFLICT`. `get_operation` reports
`pending | executed | expired`.

Audit: every tool call writes an `McpAuditEvent` (STARTED → SUCCEEDED/ERROR, duration, error code) whose id is the
`receipt_id` returned to the client. Arguments, results and operation results are never written to audit rows or logs.

Errors: `McpDomainError(code, message)` passes through; zod errors → `INVALID_ARGUMENT`; Prisma P2002/P2004/P2034 →
`CONFLICT`; anything else → `TEMPORARILY_UNAVAILABLE`.

## Contributing tools from a module

Export a `McpModuleContribution` from `backend/modules/<module>/mcp-tools.ts`:

```ts
import { McpDomainError, type McpModuleContribution } from '../mcp/contracts';

export const mcpTools: McpModuleContribution['mcpTools'] = [
  {
    name: 'list_widgets',
    description: 'List widgets for the connected business.',
    scope: 'biz:business:read',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: async ({ prisma, principal }, args) => ({ widgets: [] }), // tenancy only from principal.businessId
  },
];
export const mcpOperations: McpModuleContribution['mcpOperations'] = [
  {
    action: 'WIDGET_CREATE',
    scopes: ['biz:business:write'],
    ownerOnly: true,
    execute: async (tx, principal, command) => ({}),
  },
];
```

Tool names must be unique `snake_case`, operation actions unique `UPPER_SNAKE`; `createMcpRegistry` throws at startup
otherwise. Validate arguments with zod in the handler; never trust ids from arguments for tenancy.

## Wiring (backend/index.ts)

```ts
import { mountMcp } from './modules/mcp';
// after app.use(express.json(...)), before the '/api' 404 catch-all and the SPA fallback:
mountMcp(app, prisma, jwtSecret, {
  contributions: [businessMcp, messagesMcp /* … */],
  resolveTimezone: resolveBusinessTimezone,
});
```

## Connect a client (dev)

```sh
claude mcp add-json d10-lite '{"type":"http","url":"http://localhost:3000/mcp"}'
claude mcp login d10-lite
codex mcp add d10-lite --url http://localhost:3000/mcp && codex mcp login d10-lite
```

The frontend `/connections` page shows the exact URL and commands, and lists/revokes authorized clients.
