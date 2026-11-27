/**
 * MCP tools for the business's knowledge base (an Obsidian-compatible vault of Markdown notes).
 * Read-only: notes are generated server-side. The vault is always the principal's own business.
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
import { getKnowledgeBase, KnowledgeBaseError } from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const schemas = {
  list_knowledge_notes: z.object({}).strict(),
  read_knowledge_note: z
    .object({
      path: z
        .string()
        .min(1)
        .max(300)
        .describe('Vault-relative path from list_knowledge_notes, e.g. "Business Profile.md".'),
    })
    .strict(),
};

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof KnowledgeBaseError)
      throw new McpDomainError(error.status === 400 ? 'INVALID_ARGUMENT' : 'UNAVAILABLE', error.message);
    throw error;
  }
}

async function listNotes(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:business:read');
  schemas.list_knowledge_notes.parse(args);
  return asDomain(async () => {
    const kb = getKnowledgeBase(ctx.prisma);
    await kb.syncBusinessProfile(ctx.principal.businessId);
    return { notes: await kb.listNotes(ctx.principal.businessId) } as unknown as JsonObject;
  });
}

async function readNote(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:business:read');
  const input = schemas.read_knowledge_note.parse(args);
  return asDomain(async () => {
    const note = await getKnowledgeBase(ctx.prisma).getNote(ctx.principal.businessId, input.path);
    if (!note) throw new McpDomainError('NOT_FOUND', 'No note at that path. Use list_knowledge_notes.');
    return { note } as unknown as JsonObject;
  });
}

const readOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_knowledge_notes',
    description:
      "List the notes (.md and .base) in this business's knowledge base, an Obsidian-style vault. Includes 'Business Profile.md', built from public sources with a link for each fact.",
    scope: 'biz:business:read',
    inputSchema: inputSchema(schemas.list_knowledge_notes),
    annotations: { title: 'List knowledge notes', ...readOnly },
    handler: listNotes,
  },
  {
    name: 'read_knowledge_note',
    description:
      "Read one note from this business's knowledge base: raw Markdown plus its parsed YAML frontmatter (type, name, industry, city, phone, website, sources, …).",
    scope: 'biz:business:read',
    inputSchema: inputSchema(schemas.read_knowledge_note),
    annotations: { title: 'Read knowledge note', ...readOnly },
    handler: readNote,
  },
];
