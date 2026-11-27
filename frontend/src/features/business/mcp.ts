import { useQuery } from '@tanstack/react-query';
import { mcpApi } from '@/features/mcp/api';
import { useBusiness } from './context';

/** MCP server URL from GET /api/mcp/server-info, falling back to `<origin>/mcp`. */
export function useMcpUrl(): string {
  const info = useQuery({
    queryKey: ['mcp', 'server-info'],
    queryFn: mcpApi.serverInfo,
    staleTime: 5 * 60_000,
  });
  return info.data?.mcpUrl ?? `${window.location.origin}/mcp`;
}

/** Active (not revoked, not expired) connections to the current business; `pollMs` polls GET /api/mcp/connections. */
export function useActiveConnections(pollMs?: number) {
  const businessId = useBusiness().profile?.business?.id;
  const query = useQuery({
    queryKey: ['mcp', 'connections', businessId ?? null],
    queryFn: mcpApi.connections,
    refetchInterval: pollMs ?? false,
    select: (connections) => {
      const now = Date.now();
      return connections.filter(
        (c) =>
          (!businessId || c.business?.id === businessId) &&
          !c.revokedAt &&
          (!c.expiresAt || new Date(c.expiresAt).getTime() > now),
      );
    },
  });
  return { active: query.data ?? [], isLoading: query.isPending, isError: query.isError };
}
