import { z } from 'zod';
import { chintuLanguages, chintuLocales } from '../../../shared/locales';
import { receptionFollowUpCopy } from '../../config/reception-follow-up-copy';
import type { PrismaClient } from '../../generated/prisma/client';
import { readAuthorizedReceptionFollowUp } from '../business-agents/post-call-store';

export const receptionFollowUpMetadata = z.strictObject({
  callId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  summaryReceiptId: z.uuid(),
  followUpIndex: z.number().int().min(0).max(11),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  language: z.enum(chintuLanguages),
});

const maxJobsPerPoll = 10;

/** Run a bounded batch of approved reminders directly from durable scheduler rows. */
export async function deliverDueReceptionFollowUps(
  prisma: PrismaClient,
  {
    readSource = readAuthorizedReceptionFollowUp,
  }: {
    readSource?: typeof readAuthorizedReceptionFollowUp;
  } = {},
) {
  let processed = 0;
  for (; processed < maxJobsPerPoll; processed++) {
    const found = await prisma.$transaction(async (tx) => {
      const [due] = await tx.$queryRaw<{ id: string; firedAt: Date }[]>`
        SELECT "id", statement_timestamp() AT TIME ZONE 'UTC' AS "firedAt"
        FROM "ScheduledJob"
        WHERE "receptionFollowUpKey" IS NOT NULL AND "status" = 'ACTIVE'
          AND "nextRunAt" <= statement_timestamp() AT TIME ZONE 'UTC'
        ORDER BY "nextRunAt", "id"
        LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!due) return false;
      const job = await tx.scheduledJob.findUniqueOrThrow({ where: { id: due.id } });
      const metadata = receptionFollowUpMetadata.safeParse(job.receptionFollowUp);
      const scope = { businessId: job.businessId, ownerUserId: job.createdByUserId };
      let text: string | null = null;
      if (metadata.success && job.scheduleKind === 'ONCE' && job.deliver === 'internal') {
        const { callId, summaryReceiptId, followUpIndex, fingerprint, language } = metadata.data;
        const source = await readSource(tx, { ...scope, callId, summaryReceiptId, followUpIndex });
        if (source?.fingerprint === fingerprint) {
          const number = new Intl.NumberFormat(chintuLocales[language].locale).format(followUpIndex + 1);
          const copy = receptionFollowUpCopy[language];
          text = copy.openItem.replace('{number}', () => number).replace('{callId}', () => callId);
          const key = {
            businessId: job.businessId,
            channel: 'INTERNAL' as const,
            contactPhone: 'organiser:' + job.createdByUserId,
          };
          const conversation = await tx.conversation.upsert({
            where: { businessId_channel_contactPhone: key },
            create: { ...key, lastMessageAt: due.firedAt, contactName: copy.title },
            update: { status: 'OPEN', closedAt: null, lastMessageAt: due.firedAt },
            select: { id: true },
          });
          await tx.message.create({
            data: {
              conversationId: conversation.id,
              direction: 'OUTBOUND',
              author: 'SYSTEM',
              status: 'SENT',
              sentAt: due.firedAt,
              body: text,
              metadata: { kind: 'business_reception_follow_up', jobId: job.id },
            },
          });
        }
      }
      const status = text ? 'OK' : 'SILENT';
      await tx.scheduledJobRun.create({
        data: {
          jobId: job.id,
          businessId: job.businessId,
          trigger: 'schedule',
          status,
          output: text,
          delivered: Boolean(text),
          startedAt: due.firedAt,
          finishedAt: new Date(),
        },
      });
      await tx.scheduledJob.update({
        where: { id: job.id },
        data: {
          status: 'DONE',
          nextRunAt: null,
          lastRunAt: due.firedAt,
          lastStatus: status,
          lastError: null,
          runCount: { increment: 1 },
        },
      });
      return true;
    });
    if (!found) break;
  }
  return processed;
}
