import type { Express } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { resolveMcpConfig, type McpConfig } from './config';
import { MCP_SCOPES, type McpModuleContribution } from './contracts';
import type { ResolveTimezone } from './auth';
import { createMcpExecutor } from './executor';
import { createMcpAuth, MCP_OAUTH_PATH } from './oauth';
import { createMcpRegistry } from './registry';
import { createMcpServerFactory } from './server';
import { createMcpSessionRouter } from './session';
import { createMcpTransport } from './transport';

export interface MountMcpOptions {
  contributions: McpModuleContribution[];
  /** Business timezone for principals (default: business owner's profile timezone, else Asia/Kolkata). */
  resolveTimezone?: ResolveTimezone;
  /** Defaults to resolveMcpConfig(process.env). */
  config?: McpConfig;
}

/**
 * Mount after `express.json(...)` and before the `/api` 404 catch-all and the SPA fallback.
 *
 *   /.well-known/oauth-protected-resource[/mcp], /.well-known/oauth-authorization-server
 *   /oauth/mcp/{authorize,token,register,revoke}
 *   /api/mcp/server-info                                       (public)
 *   /api/mcp/consent/:requestId, /api/mcp/connections[/:id]   (browser JWT)
 *   /api/mcp/session/tools[/:name]                             (WebMCP, browser JWT)
 *   /mcp                                                       (Streamable HTTP, OAuth bearer)
 */
export function mountMcp(app: Express, prisma: PrismaClient, jwtSecret: string, options: MountMcpOptions) {
  const config = options.config ?? resolveMcpConfig();
  const registry = createMcpRegistry(options.contributions);
  const executor = createMcpExecutor(prisma, jwtSecret, registry);
  // The browser agent is part of the app itself, so WebMCP stays available even if remote MCP is off.
  app.use(
    '/api/mcp/session',
    createMcpSessionRouter(prisma, jwtSecret, registry, {
      resolveTimezone: options.resolveTimezone,
      executor,
    }),
  );
  if (!config.enabled) {
    app.get('/api/mcp/server-info', (_req, res) => {
      res.json({ enabled: false, mcpUrl: null, scopes: MCP_SCOPES, defaultScopes: [] });
    });
    app.all(['/mcp', `${MCP_OAUTH_PATH}/{*rest}`], (_req, res) => {
      res.status(503).json({ error: 'D10 Lite MCP is not enabled.' });
    });
    return { registry, executor, config };
  }
  const auth = createMcpAuth({
    prisma,
    jwtSecret,
    baseUrl: config.baseUrl,
    appUrl: config.appUrl,
    resolveTimezone: options.resolveTimezone,
  });
  app.use(auth.oauthRouter);
  app.use('/api/mcp', auth.consentRouter);
  app.all(
    '/mcp',
    createMcpTransport({
      baseUrl: config.baseUrl,
      challenge: auth.challenge,
      authenticateBearer: (token) => auth.provider.verifyAccessToken(token),
      createServer: createMcpServerFactory(executor),
    }),
  );
  console.log(`[mcp] remote MCP at ${config.baseUrl}/mcp, ${registry.tools.length} tools`);
  return { registry, executor, config };
}
