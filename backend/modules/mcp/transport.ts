import { createMcpHandler, type AuthInfo, type McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { McpPrincipal } from './contracts';

const MAX_BODY = 262144;

/** Streamable HTTP at /mcp: stateless JSON responses, bearer-authenticated per request (ported from D10). */
export function createMcpTransport(options: {
  baseUrl: string;
  /** `WWW-Authenticate` value for missing/invalid tokens. */
  challenge: string;
  authenticateBearer: (token: string) => Promise<McpPrincipal>;
  createServer: (principal: McpPrincipal) => McpServer | Promise<McpServer>;
}) {
  const origin = new URL(options.baseUrl).origin;
  const host = new URL(origin).host.toLowerCase();
  const router = Router();
  router.use(rateLimit({ windowMs: 60000, limit: 240, standardHeaders: true, legacyHeaders: false }));
  const handler = createMcpHandler(
    (ctx) => {
      const principal = ctx.authInfo?.extra?.principal as McpPrincipal | undefined;
      if (!principal) throw new Error('Missing authenticated MCP principal.');
      return options.createServer(principal);
    },
    { legacy: 'stateless', responseMode: 'json', maxRequestBodySize: MAX_BODY },
  );
  const handleNode = toNodeHandler(handler, { maxRequestBodySize: MAX_BODY });
  router.use(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    // DNS-rebinding protection: only the configured host/origin may reach the MCP endpoint.
    if (req.headers.host?.toLowerCase() !== host) {
      res.status(403).json({ error: 'Untrusted MCP host.' });
      return;
    }
    if (req.headers.origin && req.headers.origin !== origin) {
      res.status(403).json({ error: 'Untrusted MCP origin.' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
      );
      res.sendStatus(204);
      return;
    }
    if (req.body && Buffer.byteLength(JSON.stringify(req.body)) > MAX_BODY) {
      res.status(413).json({ error: 'MCP request too large.' });
      return;
    }
    const header = req.headers.authorization;
    try {
      if (!header?.startsWith('Bearer ')) throw new Error('Missing MCP access token.');
      const principal = await options.authenticateBearer(header.slice(7));
      const auth: AuthInfo = {
        token: header.slice(7),
        clientId: principal.clientId,
        scopes: [...principal.scopes],
        resource: new URL('/mcp', origin),
        extra: { principal },
      };
      Object.assign(req, { auth });
    } catch {
      res.setHeader('WWW-Authenticate', options.challenge);
      res
        .status(401)
        .json({ error: 'invalid_token', error_description: 'Connect or reconnect D10 Lite using OAuth.' });
      return;
    }
    await handleNode(req, res, req.body);
  });
  return router;
}
