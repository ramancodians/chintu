import type { PrismaClient } from '../../generated/prisma/client';
import type { McpPrincipal } from './contracts';

/** Metadata only. The caller supplies the now-visible actions for this exact grant and client. */
export async function operationActivity(
  db: PrismaClient,
  principal: McpPrincipal,
  actions: string[],
  operationId?: string,
) {
  const records = await db.mcpOperation.findMany({
    where: {
      businessId: principal.businessId,
      subjectUserId: principal.subjectUserId,
      grantId: principal.grantId,
      clientId: principal.clientId,
      action: { in: actions },
      ...(operationId ? { id: operationId } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: operationId ? 1 : 100,
    select: { id: true, action: true, status: true, createdAt: true, expiresAt: true, executedAt: true },
  });
  const now = Date.now();
  return records.map((row) => ({
    ...row,
    status: row.status === 'PENDING' && row.expiresAt.getTime() <= now ? 'expired' : row.status.toLowerCase(),
  }));
}
