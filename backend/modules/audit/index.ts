import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuditOutcome, AuditSource, Prisma, PrismaClient } from '../../generated/prisma/client';

const maxPending = 2048;
const batchSize = 64;
const maxAttempts = 3;
const safeLabel = /^[\w.-]{1,64}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const instances = new WeakMap<PrismaClient, AuditLog>();

export interface AuditEventInput {
  source: AuditSource;
  action: string;
  outcome: AuditOutcome;
  actorUserId?: string | null;
  businessId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  requestId?: string | null;
  durationMs?: number | null;
  errorCode?: string | null;
}

function label(value: unknown) {
  return typeof value === 'string' && safeLabel.test(value) ? value : undefined;
}

function cursorBoundary(before: unknown): Prisma.AuditEventWhereInput | undefined {
  if (typeof before !== 'string' || !/^[\w-]{1,100}$/.test(before)) return;
  const [timestamp, id] = Buffer.from(before, 'base64url').toString('utf8').split('|');
  if (!timestamp || !id || !uuidPattern.test(id)) return;
  const createdAt = new Date(timestamp);
  if (!Number.isFinite(createdAt.getTime())) return;
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
}

function makeAuditLog(prisma: PrismaClient) {
  const pending: Prisma.AuditEventCreateManyInput[] = [];
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let draining: Promise<void> | undefined;
  let dropped = 0;

  async function persist(batch: Prisma.AuditEventCreateManyInput[]) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await prisma.auditEvent.createMany({ data: batch, skipDuplicates: true });
        return;
      } catch {
        if (attempt + 1 < maxAttempts) await delay(100 * 2 ** attempt);
      }
    }
    console.warn('[audit] Database write failed.', { dropped: batch.length });
  }

  async function drain() {
    while (pending.length) {
      if (dropped) {
        console.warn('[audit] Queue capacity exceeded.', { dropped });
        dropped = 0;
      }
      await persist(pending.splice(0, batchSize));
    }
  }

  function flush() {
    if (scheduled) {
      clearImmediate(scheduled);
      scheduled = undefined;
    }
    draining ??= drain().finally(() => {
      draining = undefined;
      if (pending.length) scheduleDrain();
    });
    return draining;
  }

  function scheduleDrain() {
    if (scheduled || draining) return;
    scheduled = setImmediate(() => void flush());
    scheduled.unref();
  }

  function enqueue(event: AuditEventInput) {
    if (pending.length >= maxPending) {
      dropped++;
      return;
    }
    pending.push({
      id: randomUUID(),
      createdAt: new Date(),
      source: event.source,
      action: label(event.action) ?? 'unknown_action',
      outcome: event.outcome,
      actorUserId: label(event.actorUserId),
      businessId: label(event.businessId),
      targetType: label(event.targetType),
      targetId: label(event.targetId),
      requestId: label(event.requestId),
      durationMs:
        typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
          ? Math.max(0, Math.min(2147483647, Math.round(event.durationMs)))
          : undefined,
      errorCode: label(event.errorCode),
    });
    scheduleDrain();
  }

  async function list(query: Record<string, unknown> = {}) {
    const { source, outcome, actorUserId, businessId, before, limit: rawLimit } = query;
    const limit = typeof rawLimit === 'number' || typeof rawLimit === 'string' ? Number(rawLimit) : 50;
    const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;
    const rows = await prisma.auditEvent.findMany({
      where: {
        source: source === 'admin' || source === 'mcp' || source === 'agent' ? source : undefined,
        outcome: outcome === 'success' || outcome === 'failure' || outcome === 'denied' ? outcome : undefined,
        actorUserId: label(actorUserId),
        businessId: label(businessId),
        ...cursorBoundary(before),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: size + 1,
    });
    const last = rows[size - 1];
    return {
      events: rows.slice(0, size),
      nextCursor:
        last && rows.length > size
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
          : null,
    };
  }

  return { enqueue, list, flush };
}

export type AuditLog = ReturnType<typeof makeAuditLog>;

export function createAuditLog(prisma: PrismaClient): AuditLog {
  let audit = instances.get(prisma);
  if (!audit) {
    audit = makeAuditLog(prisma);
    instances.set(prisma, audit);
  }
  return audit;
}
