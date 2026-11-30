/**
 * MCP tools for the IVR Agent (debugging). Read-only: keypad form results of the principal's business only
 * (in-memory recent results first, then the IvrFormLog table).
 */
import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { getKeypadResult, listKeypadResults } from './runtime';

const schema = z
  .object({
    form_id: z.string().uuid().optional().describe('Form id returned by ask_keypad (form_id).'),
    call_id: z.string().min(1).max(64).optional().describe('Call UUID: list that call\'s forms (latest first).'),
  })
  .strict();

function inputSchema(value: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(value, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

async function getResult(ctx: McpToolContext, args: JsonObject): Promise<JsonObject> {
  requireMcpScope(ctx.principal, 'biz:communications:read');
  const input = schema.parse(args);
  const businessId = ctx.principal.businessId;
  if (input.form_id) {
    const memory = getKeypadResult(input.form_id);
    if (memory && memory.businessId === businessId) return { result: memory as unknown as JsonObject };
    const row = await ctx.prisma.ivrFormLog.findFirst({ where: { formId: input.form_id, businessId } });
    if (!row) throw new McpDomainError('NOT_FOUND', 'No keypad form with that id for this business.');
    return { result: row as unknown as JsonObject };
  }
  if (input.call_id) {
    const callId = input.call_id.toLowerCase();
    const memory = listKeypadResults({ businessId, callId });
    if (memory.length) return { results: memory as unknown as JsonObject[] };
    const rows = await ctx.prisma.ivrFormLog.findMany({
      where: { callId, businessId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { results: rows as unknown as JsonObject[] };
  }
  const rows = await ctx.prisma.ivrFormLog.findMany({
    where: { businessId },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  return { results: rows as unknown as JsonObject[] };
}

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'get_ivr_form_result',
    description:
      'Debug the IVR Agent: get a keypad (DTMF) form result by form_id, the forms of one call by call_id, or the 20 latest. Returns question, status (answered | no_input | reserved), value, label, digits, attempts and duration.',
    scope: 'biz:communications:read',
    inputSchema: inputSchema(schema),
    annotations: { title: 'Get IVR keypad form result', readOnlyHint: true, openWorldHint: false },
    handler: getResult,
  },
];
