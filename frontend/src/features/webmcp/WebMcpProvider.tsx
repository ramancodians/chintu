import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { WebMcpContext, type WebMcpState } from './context';
import { clearWebMcpTools, isWebMcpSupported, syncWebMcpTools } from './registry';

/**
 * Registers the signed-in user's MCP tools with the browser agent (WebMCP) while `enabled`,
 * and unregisters them on sign-out / unmount. Does nothing when the browser lacks WebMCP.
 */
export function WebMcpProvider({ enabled, children }: { enabled: boolean; children?: ReactNode }) {
  const [supported, setSupported] = useState(isWebMcpSupported);
  const [registered, setRegistered] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [nonce, setNonce] = useState(0);

  // A polyfill (e.g. MCP-B) may install modelContext after first render.
  useEffect(() => {
    if (supported) return;
    const recheck = () => setSupported(isWebMcpSupported());
    window.addEventListener('load', recheck);
    const timer = window.setTimeout(recheck, 1500);
    return () => {
      window.removeEventListener('load', recheck);
      window.clearTimeout(timer);
    };
  }, [supported]);

  useEffect(() => {
    if (!enabled || !supported) {
      clearWebMcpTools();
      setRegistered([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setSyncing(true);
    syncWebMcpTools()
      .then((names) => {
        if (cancelled) return;
        setRegistered(names);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRegistered([]);
        setError(err instanceof Error ? err.message : 'Could not register tools');
      })
      .finally(() => {
        if (!cancelled) setSyncing(false);
      });
    return () => {
      cancelled = true;
      clearWebMcpTools();
    };
  }, [enabled, supported, nonce]);

  const refresh = useCallback(() => {
    setSupported(isWebMcpSupported());
    setNonce((n) => n + 1);
  }, []);

  const value = useMemo<WebMcpState>(
    () => ({ supported, registered, error, syncing, refresh }),
    [supported, registered, error, syncing, refresh],
  );

  return <WebMcpContext.Provider value={value}>{children}</WebMcpContext.Provider>;
}

export default WebMcpProvider;
