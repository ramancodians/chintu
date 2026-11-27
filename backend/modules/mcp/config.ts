export interface McpConfig {
  enabled: boolean;
  /** Origin of this API server: issuer, and the `/mcp` resource lives at `${baseUrl}/mcp`. */
  baseUrl: string;
  /** Origin of the frontend that renders the consent page (`/mcp/authorize`). */
  appUrl: string;
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

function origin(name: string, value: string, production: boolean): string {
  const url = new URL(value);
  const local = LOOPBACK.includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && !production))
  ) {
    throw new Error(`${name} must be an HTTPS origin (loopback HTTP is allowed only locally).`);
  }
  return url.origin;
}

/** The issuer is configuration, never an untrusted Host or forwarded header (ported from D10). */
export function resolveMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const production = env.NODE_ENV === 'production';
  const enabled = production ? env.D10_MCP_ENABLED === 'true' : env.D10_MCP_ENABLED !== 'false';
  if (!enabled) return { enabled, baseUrl: 'http://localhost:3000', appUrl: 'http://localhost:6173' };
  const baseUrl = origin(
    'D10_MCP_BASE_URL',
    env.D10_MCP_BASE_URL || (production ? env.APP_URL : undefined) || 'http://localhost:3000',
    production,
  );
  const appUrl = origin(
    'APP_URL',
    env.APP_URL || (production ? baseUrl : 'http://localhost:6173'),
    production,
  );
  return { enabled, baseUrl, appUrl };
}
