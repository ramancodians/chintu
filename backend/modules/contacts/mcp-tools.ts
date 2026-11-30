/**
 * MCP tools for the contact book. Reads are direct; writes are prepare → commit_operation.
 * Business comes only from the principal. Scopes reuse biz:customers:read|write (contacts are people the business
 * deals with, like customers), so existing grants keep working.
 */
import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpOperationHandler,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import {
  ContactError,
  createContact,
  deleteContact,
  getContact,
  getEditableContact,
  MAX_SEARCH_LIMIT,
  planContactCreate,
  planContactUpdate,
  searchContacts,
  updateContact,
} from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ContactError) throw new McpDomainError(error.code, error.message, error.details);
    throw error;
  }
}

const idempotency = z.string().trim().min(8).max(120).optional().describe('Reuse after a retry.');
const contactId = z
  .string()
  .min(3)
  .max(80)
  .describe('Contact-book id from search_contacts, e.g. "contact:clx…", "customer:clx…" or "staff:clx…".');
const fields = {
  name: z.string().trim().min(1).max(120),
  phone: z
    .string()
    .trim()
    .max(40)
    .nullable()
    .optional()
    .describe('Any format; stored as E.164 (India default +91).'),
  email: z.string().trim().max(200).nullable().optional(),
  label: z
    .string()
    .trim()
    .max(60)
    .nullable()
    .optional()
    .describe('Relationship: "supplier", "family", "accountant"…'),
  notes: z.string().trim().max(2000).nullable().optional(),
};

const schemas = {
  search: z
    .object({
      query: z
        .string()
        .max(100)
        .optional()
        .describe('Name or phone fragment, case-insensitive. Empty lists entries.'),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
    })
    .strict(),
  get: z.object({ id: contactId }).strict(),
  create: z.object({ ...fields, idempotency_key: idempotency }).strict(),
  update: z
    .object({ id: contactId, ...fields, name: fields.name.optional(), idempotency_key: idempotency })
    .strict(),
  remove: z.object({ id: contactId, idempotency_key: idempotency }).strict(),
};

const json = (value: unknown) => value as JsonObject;

async function searchTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:customers:read');
  const input = schemas.search.parse(args);
  const contacts = await searchContacts(ctx.prisma, ctx.principal.businessId, input.query ?? '', input.limit);
  return json({
    contacts,
    guidance:
      'Only numbers from this contact book may be called or messaged. Never dial a number that is not returned here.',
  });
}

async function getTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:customers:read');
  const input = schemas.get.parse(args);
  const contact = await getContact(ctx.prisma, ctx.principal.businessId, input.id);
  if (!contact) throw new McpDomainError('NOT_FOUND', 'Contact not found in this business.');
  return json({ contact });
}

async function prepareCreate(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:customers:write');
  const { idempotency_key, ...input } = schemas.create.parse(args);
  return asDomain(async () => {
    const data = await planContactCreate(ctx.prisma, ctx.principal.businessId, input);
    const command = {
      name: data.name,
      phone: data.phone ?? null,
      email: data.email ?? null,
      label: data.label ?? null,
      notes: data.notes ?? null,
    };
    return ctx.prepareOperation({
      action: 'CONTACT_BOOK_CREATE',
      idempotencyKey: idempotency_key,
      command: { input: command },
      preview: { action: 'add_contact', ...command },
    });
  });
}

async function prepareUpdate(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:customers:write');
  const { idempotency_key, id, ...input } = schemas.update.parse(args);
  return asDomain(async () => {
    const { current, patch } = await planContactUpdate(ctx.prisma, ctx.principal.businessId, id, input);
    const changes = { ...patch };
    delete changes.nameKey;
    return ctx.prepareOperation({
      action: 'CONTACT_BOOK_UPDATE',
      idempotencyKey: idempotency_key,
      command: { id: current.id, patch: json(changes) },
      preview: { action: 'update_contact', id: current.id, current: json(current), changes: json(changes) },
    });
  });
}

async function prepareDelete(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:customers:write');
  const input = schemas.remove.parse(args);
  return asDomain(async () => {
    const current = await getEditableContact(ctx.prisma, ctx.principal.businessId, input.id);
    return ctx.prepareOperation({
      action: 'CONTACT_BOOK_DELETE',
      idempotencyKey: input.idempotency_key,
      command: { id: current.id },
      preview: { action: 'delete_contact', id: current.id, name: current.name, phone: current.phone },
    });
  });
}

const write = { readOnlyHint: false, openWorldHint: false } as const;

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'search_contacts',
    description:
      "Search the business's contact book: its own contacts (suppliers, vendors, family…), customers and staff, by name or phone fragment. The only valid source of numbers to call or message.",
    scope: 'biz:customers:read',
    inputSchema: inputSchema(schemas.search),
    annotations: { title: 'Search contacts', readOnlyHint: true, openWorldHint: false },
    handler: searchTool,
  },
  {
    name: 'get_contact',
    description: 'Get one contact-book entry by id (contact:…, customer:… or staff:…).',
    scope: 'biz:customers:read',
    inputSchema: inputSchema(schemas.get),
    annotations: { title: 'Get contact', readOnlyHint: true, openWorldHint: false },
    handler: getTool,
  },
  {
    name: 'prepare_contact_create',
    description:
      'Prepare adding someone who is not a customer or staff (supplier, vendor, family) to the contact book. Fails if the number is already in the book. Show the preview, then commit_operation.',
    scope: 'biz:customers:write',
    inputSchema: inputSchema(schemas.create),
    annotations: { title: 'Prepare contact', ...write, destructiveHint: false, idempotentHint: true },
    handler: prepareCreate,
  },
  {
    name: 'prepare_contact_update',
    description:
      'Prepare an edit to a contact-book entry (contact:… ids only; customers and staff are edited with their own tools). null clears a field. Confirm, then commit_operation.',
    scope: 'biz:customers:write',
    inputSchema: inputSchema(schemas.update),
    annotations: { title: 'Prepare contact update', ...write, destructiveHint: false, idempotentHint: true },
    handler: prepareUpdate,
  },
  {
    name: 'prepare_contact_deletion',
    description:
      'Prepare deleting a contact-book entry (contact:… ids only). Confirm with the user, then commit_operation.',
    scope: 'biz:customers:write',
    inputSchema: inputSchema(schemas.remove),
    annotations: { title: 'Prepare contact deletion', ...write, destructiveHint: true, idempotentHint: true },
    handler: prepareDelete,
  },
];

const commandInput = z
  .object({
    name: z.string().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    label: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
  })
  .strip();

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'CONTACT_BOOK_CREATE',
    scopes: ['biz:customers:write'],
    async execute(tx, principal, command) {
      const input = commandInput.parse((command as { input: unknown }).input);
      const contact = await asDomain(() =>
        createContact(tx, { businessId: principal.businessId, userId: principal.subjectUserId }, input),
      );
      return json({ contact });
    },
  },
  {
    action: 'CONTACT_BOOK_UPDATE',
    scopes: ['biz:customers:write'],
    async execute(tx, principal, command) {
      const { id, patch } = command as { id: string; patch: unknown };
      const contact = await asDomain(() =>
        updateContact(tx, principal.businessId, id, commandInput.parse(patch)),
      );
      return json({ contact });
    },
  },
  {
    action: 'CONTACT_BOOK_DELETE',
    scopes: ['biz:customers:write'],
    async execute(tx, principal, command) {
      const { id } = command as { id: string };
      const contact = await asDomain(() => deleteContact(tx, principal.businessId, id));
      return { deleted: true, id: contact.id, name: contact.name };
    },
  },
];
