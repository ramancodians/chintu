import { formatIndiaDateTime, INDIA_TIME_ZONE } from '../../../../shared/india-time';
import type { ToolDefinition } from '../types';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<any>>();

  constructor(tools: ToolDefinition<any>[] = []) {
    for (const tool of tools) this.register(tool);
  }

  register(tool: ToolDefinition<any>): this {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`Invalid tool name: ${tool.name}`);
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): ToolDefinition<any> | undefined {
    return this.tools.get(name);
  }

  /** All tools, or only the named subset (unknown names are ignored). */
  list(names?: string[]): ToolDefinition<any>[] {
    if (!names) return [...this.tools.values()];
    return names.map((name) => this.tools.get(name)).filter((t): t is ToolDefinition<any> => Boolean(t));
  }
}

export const getCurrentTimeTool: ToolDefinition<{ timezone?: string }> = {
  name: 'get_current_time',
  description: 'Get the current date and time, optionally in an IANA timezone (e.g. "Asia/Kolkata").',
  parameters: {
    type: 'object',
    properties: { timezone: { type: 'string', description: 'IANA time zone name. Defaults to Indian Standard Time.' } },
    additionalProperties: false,
  },
  handler(_ctx, args) {
    const timezone = typeof args.timezone === 'string' && args.timezone ? args.timezone : INDIA_TIME_ZONE;
    const now = new Date();
    try {
      const local = formatIndiaDateTime(now, {
        timeZone: timezone,
        dateStyle: 'full',
        timeStyle: 'medium',
      });
      return { iso: now.toISOString(), timezone, local };
    } catch {
      throw new Error(`Unknown timezone: ${timezone}`);
    }
  },
};

export const defaultTools: ToolDefinition<any>[] = [getCurrentTimeTool];

/**
 * Module-contributed Assistant tools (e.g. the Organiser's organiser_* tools). Call from backend/index.ts BEFORE
 * createAiEngine so the shared engine's registry includes them; the dev /agents page reads defaultTools too.
 */
export function registerDefaultTools(...tools: ToolDefinition<any>[]): void {
  for (const tool of tools) if (!defaultTools.some((t) => t.name === tool.name)) defaultTools.push(tool);
}

export function createDefaultToolRegistry(): ToolRegistry {
  return new ToolRegistry(defaultTools);
}
