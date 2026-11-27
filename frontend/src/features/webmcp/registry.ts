import '@/lib/chintu-core';
import axios from 'axios';
import { createHttpClient } from '@chintu/core';
import type {
  ModelContextLike,
  ModelContextRegistration,
  SessionTool,
  SessionToolCallResponse,
  WebMcpTool,
  WebMcpToolResult,
} from './types';

const api = createHttpClient({ basePath: '/api/mcp/session', auth: true });

export const webMcpApi = {
  listTools: () => api.get<{ tools: SessionTool[] }>('/tools').then((r) => r.data.tools),
  callTool: (name: string, args: Record<string, unknown>) =>
    api
      .post<SessionToolCallResponse>(`/tools/${encodeURIComponent(name)}`, { arguments: args })
      .then((r) => r.data),
};

/** `document.modelContext` (current draft) or `navigator.modelContext` (older explainer / MCP-B polyfill). */
export function getModelContext(): ModelContextLike | null {
  if (typeof window === 'undefined') return null;
  const mc = document.modelContext ?? navigator.modelContext;
  if (!mc || (typeof mc.registerTool !== 'function' && typeof mc.provideContext !== 'function')) return null;
  return mc;
}

export function isWebMcpSupported(): boolean {
  return getModelContext() !== null;
}

function textResult(value: unknown, isError = false): WebMcpToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

/** Runs a session tool and maps the backend envelope to an MCP-style result. Never throws. */
export async function executeSessionTool(
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<WebMcpToolResult> {
  try {
    const data = await webMcpApi.callTool(name, args ?? {});
    if (data.error) return textResult({ error: data.error }, true);
    return textResult(data.result ?? {});
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 401)
      return textResult(
        { error: { code: 'UNAUTHENTICATED', message: 'The user is signed out of Chintu.' } },
        true,
      );
    const message = error instanceof Error ? error.message : 'Tool call failed';
    return textResult({ error: { code: 'REQUEST_FAILED', message } }, true);
  }
}

export function toWebMcpTool(tool: SessionTool): WebMcpTool {
  const a = tool.annotations ?? {};
  const readOnly = a.readOnlyHint === true;
  return {
    name: tool.name,
    title: a.title,
    description: tool.description,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    annotations: {
      ...a,
      title: a.title,
      readOnlyHint: readOnly,
      // Writes only prepare an operation; committing it is the consequential step.
      consequentialHint: a.destructiveHint === true || tool.name === 'commit_operation',
      untrustedContentHint: readOnly,
    },
    execute: (input) => executeSessionTool(tool.name, input),
  };
}

let cleanups: Array<() => void> = [];
let registeredNames: string[] = [];
let generation = 0;

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    // Agents may have already dropped the tool; unregistering is best-effort.
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return !!value && typeof (value as { then?: unknown }).then === 'function';
}

function isRegistration(value: unknown): value is ModelContextRegistration {
  return !!value && typeof (value as { unregister?: unknown }).unregister === 'function';
}

/** Unregisters every tool this module registered. Safe to call any time. */
export function clearWebMcpTools(): void {
  generation += 1;
  const pending = cleanups;
  cleanups = [];
  registeredNames = [];
  pending.forEach(safely);
}

export function getRegisteredWebMcpTools(): string[] {
  return [...registeredNames];
}

async function registerAll(
  mc: ModelContextLike,
  tools: WebMcpTool[],
  sink: Array<() => void>,
): Promise<string[]> {
  if (typeof mc.registerTool === 'function') {
    const register = mc.registerTool.bind(mc);
    const outcomes = await Promise.allSettled(
      tools.map(async (tool) => {
        const controller = new AbortController();
        const handle = register(tool, { signal: controller.signal });
        sink.push(() => {
          safely(() => controller.abort());
          if (isRegistration(handle)) safely(() => handle.unregister());
          else if (!isThenable(handle) && typeof mc.unregisterTool === 'function')
            safely(() => mc.unregisterTool?.(tool.name));
        });
        if (isThenable(handle)) await handle;
        return tool.name;
      }),
    );
    const failed = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    const ok = outcomes.flatMap((o) => (o.status === 'fulfilled' ? [o.value] : []));
    if (failed.length && !ok.length) throw failed[0]!.reason;
    return ok;
  }
  if (typeof mc.provideContext === 'function') {
    mc.provideContext({ tools });
    sink.push(() => {
      if (typeof mc.clearContext === 'function') mc.clearContext();
      else mc.provideContext?.({ tools: [] });
    });
    return tools.map((t) => t.name);
  }
  return [];
}

/**
 * Fetches the signed-in user's tools and (re)registers them with the browser's model context.
 * Replaces anything previously registered. Returns the registered tool names ([] when unsupported).
 */
export async function syncWebMcpTools(): Promise<string[]> {
  clearWebMcpTools();
  const mc = getModelContext();
  if (!mc) return [];
  const myGeneration = generation;
  const tools = await webMcpApi.listTools();
  if (myGeneration !== generation) return getRegisteredWebMcpTools(); // superseded by a newer sync/clear
  const local: Array<() => void> = [];
  let names: string[];
  try {
    names = await registerAll(mc, tools.map(toWebMcpTool), local);
  } catch (error) {
    local.forEach(safely);
    throw error;
  }
  if (myGeneration !== generation) {
    local.forEach(safely);
    return getRegisteredWebMcpTools();
  }
  cleanups = local;
  registeredNames = names;
  return [...names];
}
