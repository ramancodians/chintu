/**
 * Contact-book tools for the in-app Assistant (modules/ai). Registered from backend/index.ts via registerDefaultTools.
 * The business comes only from the trusted ToolContext; the model can never pick another business.
 * Customers and staff are read-only here (they are edited through the business module).
 */
import type { PrismaClient } from '../../generated/prisma/client';
import type { ToolContext, ToolDefinition } from '../ai/types';
import { createContact, searchContacts, updateContact } from './service';

export const CONTACTS_TOOL_NAMES = ['contacts_search', 'contacts_add', 'contacts_update'] as const;

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
/** undefined = leave alone, '' = clear. */
const opt = (v: unknown) => (typeof v === 'string' ? v : v === null ? null : undefined);

export function createContactsAssistantTools(prisma: PrismaClient): ToolDefinition<any>[] {
  const scope = (ctx: ToolContext) => {
    if (!ctx.businessId) throw new Error('Set up a business before using the contact book.');
    return { businessId: ctx.businessId, userId: ctx.userId };
  };
  const fields = {
    name: { type: 'string', description: 'Full name.' },
    phone: {
      type: 'string',
      description: 'Phone number as the user gave it; stored as E.164 (India default +91).',
    },
    email: { type: 'string' },
    label: { type: 'string', description: 'Relationship, e.g. "supplier", "family", "accountant".' },
    notes: { type: 'string' },
  } as const;

  return [
    {
      name: 'contacts_search',
      sideEffect: false,
      description:
        "Search the business's contact book (contacts, customers and staff) by name or phone fragment. Use this to find who to call or message; only numbers returned here may be contacted. Empty query lists the first entries.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Name or phone fragment (case-insensitive).' },
          limit: { type: 'number', description: 'Max results (default 10, max 50).' },
        },
        additionalProperties: false,
      },
      async handler(ctx, args: { query?: string; limit?: number }) {
        const s = scope(ctx);
        const contacts = await searchContacts(prisma, s.businessId, str(args.query) ?? '', args.limit);
        return { contacts };
      },
    },
    {
      name: 'contacts_add',
      sideEffect: true,
      description:
        'Add a person who is not a customer or staff (supplier, vendor, family, accountant) to the contact book. Only when the user asks. Customers are added with the customer tools. Fails if the number is already in the book.',
      parameters: {
        type: 'object',
        properties: fields,
        required: ['name'],
        additionalProperties: false,
      },
      async handler(ctx, args: Record<string, unknown>) {
        const s = scope(ctx);
        const contact = await createContact(prisma, s, {
          name: str(args.name),
          phone: opt(args.phone),
          email: opt(args.email),
          label: opt(args.label),
          notes: opt(args.notes),
        });
        return { contact };
      },
    },
    {
      name: 'contacts_update',
      sideEffect: true,
      description:
        'Edit a contact-book entry by id ("contact:…" from contacts_search). Customers and staff cannot be edited here. Send "" to clear a field.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Contact id, e.g. "contact:clx…".' }, ...fields },
        required: ['id'],
        additionalProperties: false,
      },
      async handler(ctx, args: Record<string, unknown>) {
        const s = scope(ctx);
        const contact = await updateContact(prisma, s.businessId, str(args.id) ?? '', {
          name: str(args.name),
          phone: opt(args.phone),
          email: opt(args.email),
          label: opt(args.label),
          notes: opt(args.notes),
        });
        return { contact };
      },
    },
  ];
}
