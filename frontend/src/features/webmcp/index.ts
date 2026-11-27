// Integration (see README.md):
//   main.tsx / App.tsx: wrap the signed-in tree in <WebMcpProvider enabled={!!user}>
//   AppLayout.tsx header: <WebMcpStatus />
//   Signed-in routes: <Route path="/assistant-tools" element={<AssistantToolsPage />} />
export { WebMcpProvider } from './WebMcpProvider';
export { WebMcpStatus } from './WebMcpStatus';
export { default as AssistantToolsPage } from './AssistantToolsPage';
export { useWebMcp, type WebMcpState } from './context';
export {
  clearWebMcpTools,
  executeSessionTool,
  getModelContext,
  getRegisteredWebMcpTools,
  isWebMcpSupported,
  syncWebMcpTools,
  webMcpApi,
} from './registry';
export type { SessionTool, SessionToolCallResponse, WebMcpTool, WebMcpToolResult } from './types';
