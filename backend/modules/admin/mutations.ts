import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PrismaClient } from '../../lib/prisma';
import type { KnowledgeBaseService } from '../knowledge-base/service';
import { KnowledgeBaseError, normalizeNotePath } from '../knowledge-base/storage';
import { BUSINESS_PROFILE_PATH, TEMPLATES_FOLDER } from '../knowledge-base/templates';

export const adminResourceId = /^[a-zA-Z0-9_-]{1,64}$/;
export const ownsBusinessDeleteReason = 'This user owns a business. Each business must have an owner.';

export class AdminMutationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const displayName = z
  .string()
  .trim()
  .max(100)
  .regex(/^[^\p{Cc}]*$/u)
  .nullable()
  .transform((value) => value || null);

export const adminUserNameInput = z.strictObject({ firstName: displayName, lastName: displayName });
export const adminDeleteInput = z.strictObject({ confirmation: z.string().regex(adminResourceId) });
export const adminNoteInput = z.strictObject({
  path: z.string().max(300),
  markdown: z.string().max(1_000_000),
  expectedVersion: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});

export function createLocalAdminUserMutations(prisma: PrismaClient) {
  return {
    async updateNames(id: string, names: z.output<typeof adminUserNameInput>) {
      try {
        return await prisma.user.update({
          where: { id },
          data: names,
          select: { id: true, email: true, phone: true, firstName: true, lastName: true },
        });
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
          throw new AdminMutationError(404, 'USER_NOT_FOUND', 'User was not found.');
        }
        throw error;
      }
    },
    async deleteUser(id: string) {
      await prisma.$transaction(
        async (tx) => {
          // The owner foreign key takes a key-share lock when linking a business.
          // Lock the user before looking for businesses so ownership cannot be added during deletion.
          const [user] = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT id FROM public."User" WHERE id = ${id} FOR UPDATE`;
          if (!user) throw new AdminMutationError(404, 'USER_NOT_FOUND', 'User was not found.');
          const owned = await tx.business.findFirst({ where: { userId: id }, select: { id: true } });
          if (owned) throw new AdminMutationError(409, 'USER_OWNS_BUSINESS', ownsBusinessDeleteReason);
          await tx.user.deleteMany({ where: { id } });
        },
        { isolationLevel: 'ReadCommitted' },
      );
    },
  };
}

export function adminNoteEditable(notePath: string) {
  const lower = notePath.toLowerCase();
  return (
    lower.endsWith('.md') &&
    lower !== BUSINESS_PROFILE_PATH.toLowerCase() &&
    !lower.startsWith(TEMPLATES_FOLDER.toLowerCase() + '/')
  );
}

export function adminNoteVersion(markdown: string) {
  return createHash('sha256').update(markdown, 'utf8').digest('hex');
}

export function createLocalAdminNoteMutations(knowledgeBase: KnowledgeBaseService) {
  const saves = new Map<string, Promise<string>>();
  return async (businessId: string, input: z.output<typeof adminNoteInput>) => {
    const notePath = normalizeNotePath(input.path);
    if (!adminNoteEditable(notePath)) throw new KnowledgeBaseError(403, 'This system note is read-only.');
    const key = businessId + '/' + notePath.toLowerCase();
    const previous = saves.get(key) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        const before = await knowledgeBase.store.read(businessId, notePath);
        const version = before === null ? null : adminNoteVersion(before);
        if (version !== input.expectedVersion) {
          throw new KnowledgeBaseError(409, 'This note changed. Reload the latest version before saving.');
        }
        await knowledgeBase.store.write(businessId, notePath, input.markdown, {
          createOnly: before === null,
        });
        return notePath;
      });
    saves.set(key, current);
    try {
      return await current;
    } finally {
      if (saves.get(key) === current) saves.delete(key);
    }
  };
}
