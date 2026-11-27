import { createContext, useContext } from 'react';
import { isWebMcpSupported } from './registry';

export interface WebMcpState {
  /** The browser exposes `document.modelContext` / `navigator.modelContext`. */
  supported: boolean;
  /** Tool names currently registered with the browser agent. */
  registered: string[];
  error: string | null;
  syncing: boolean;
  /** Re-detect support (e.g. after a polyfill loads) and re-register tools. */
  refresh: () => void;
}

export const WebMcpContext = createContext<WebMcpState | null>(null);

export function useWebMcp(): WebMcpState {
  const value = useContext(WebMcpContext);
  if (value) return value;
  return { supported: isWebMcpSupported(), registered: [], error: null, syncing: false, refresh: () => {} };
}
