import '@/lib/chintu-core';
import { createHttpClient } from '@chintu/core';

// Client for backend/modules/mcp browser endpoints (consent + connections). Port of D10 frontend/src/api/mcp.ts.

const api = createHttpClient({ basePath: '/api/mcp', auth: true });

export interface McpScopeInfo {
  name: string;
  description: string;
}

export interface McpConsentBusiness {
  id: string;
  name: string;
  timezone: string;
  /** Requested scopes this account can grant at this business. */
  scopes: string[];
}

export interface McpConsentRequest {
  requestId: string;
  client: { name: string; id: string };
  user: { email: string };
  resource: string;
  resourceName: string;
  redirectHost: string;
  scopes: McpScopeInfo[];
  businesses: McpConsentBusiness[];
  consentNonce: string;
  expiresAt: string;
}

export interface McpConnection {
  id: string;
  client: { id: string; name: string };
  business: { id: string; name: string };
  resource: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface McpServerInfo {
  enabled: boolean;
  mcpUrl: string | null;
  scopes: Record<string, string>;
  defaultScopes: string[];
}

export const mcpApi = {
  serverInfo: () => api.get<McpServerInfo>('/server-info').then((r) => r.data),
  consent: (requestId: string) =>
    api.get<McpConsentRequest>(`/consent/${encodeURIComponent(requestId)}`).then((r) => r.data),
  decide: (
    requestId: string,
    body: { decision: 'approve' | 'deny'; businessId?: string; consentNonce: string },
  ) =>
    api.post<{ redirectUrl: string }>(`/consent/${encodeURIComponent(requestId)}`, body).then((r) => r.data),
  connections: () =>
    api.get<{ connections: McpConnection[] }>('/connections').then((r) => r.data.connections),
  revoke: (id: string) =>
    api.delete<{ revoked: true }>(`/connections/${encodeURIComponent(id)}`).then((r) => r.data),
};

export function mcpErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: { error?: unknown; message?: unknown } } })?.response?.data;
  if (typeof data?.message === 'string') return data.message;
  if (typeof data?.error === 'string') return data.error;
  return fallback;
}
