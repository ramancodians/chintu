/**
 * Contact book public interface. Other modules (calling, messages, ai tools) resolve recipients ONLY through
 * these functions, with a businessId taken from trusted context (JWT / MCP principal / ToolContext), never from
 * model arguments. See README.md.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { getContact, searchContacts, type BusinessContact } from './service';

export type { BusinessContact, BusinessContactKind } from './service';
export { parseContactId, encodeContactId, ContactError } from './service';
export { createContactsAssistantTools, CONTACTS_TOOL_NAMES } from './assistant-tools';
export { createContactsRouter } from './router';

/** Name or phone fragment, case-insensitive, across this business's contacts, active customers and active staff. */
export function searchBusinessContacts(
  prisma: PrismaClient,
  businessId: string,
  query: string,
  limit?: number,
): Promise<BusinessContact[]> {
  return searchContacts(prisma, businessId, query, limit);
}

/** Resolve a `contact:` / `customer:` / `staff:` id inside this business; anything else → null. */
export function getBusinessContact(
  prisma: PrismaClient,
  businessId: string,
  id: string,
): Promise<BusinessContact | null> {
  return getContact(prisma, businessId, id);
}
