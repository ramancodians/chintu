/**
 * Minimal, optional typings for the WebMCP browser API.
 *
 * Two shapes exist in the wild and both are supported:
 *  - Current W3C CG draft (https://webmachinelearning.github.io/webmcp/): `document.modelContext`,
 *    `registerTool(tool, { signal })` → `Promise<undefined>`; unregister by aborting the signal.
 *  - Earlier explainer / MCP-B polyfill: `navigator.modelContext` with `provideContext({ tools })`,
 *    `clearContext()`, and `registerTool(tool)` returning `{ unregister() }`.
 * Everything is optional so callers must feature-detect.
 */

export interface WebMcpTextContent {
  type: 'text';
  text: string;
}

/** MCP-style result. The draft accepts any JSON-serialisable value; this shape works for every agent. */
export interface WebMcpToolResult {
  content: WebMcpTextContent[];
  isError?: boolean;
}

export interface WebMcpToolAnnotations {
  title?: string;
  /** MCP + WebMCP draft. */
  readOnlyHint?: boolean;
  /** WebMCP draft: the tool has real-world consequences. */
  consequentialHint?: boolean;
  /** WebMCP draft: the output may contain untrusted (user-authored) content. */
  untrustedContentHint?: boolean;
  /** MCP hints, kept for polyfills that forward to MCP clients. */
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface WebMcpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: WebMcpToolAnnotations;
  /** Second argument is `{ signal }` (draft) or an agent/client object (older explainer); unused here. */
  execute: (input: Record<string, unknown>, context?: unknown) => Promise<WebMcpToolResult>;
}

export interface ModelContextRegistration {
  unregister: () => void;
}

export interface ModelContextRegisterToolOptions {
  signal?: AbortSignal;
}

export interface ModelContextLike {
  registerTool?: (
    tool: WebMcpTool,
    options?: ModelContextRegisterToolOptions,
  ) => Promise<unknown> | ModelContextRegistration | void;
  unregisterTool?: (name: string) => void;
  provideContext?: (context: { tools: WebMcpTool[] }) => void;
  clearContext?: () => void;
}

declare global {
  interface Navigator {
    modelContext?: ModelContextLike;
  }
  interface Document {
    modelContext?: ModelContextLike;
  }
}

/** Tool as served by GET /api/mcp/session/tools (already filtered to the signed-in user). */
export interface SessionTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } | null;
  scope: string;
}

export type SessionToolCallResponse =
  | { result: Record<string, unknown>; error?: undefined }
  | { error: { code: string; message: string }; result?: undefined };
