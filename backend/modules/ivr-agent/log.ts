/** Persists finished keypad forms to IvrFormLog (best effort, never blocks a call). */
import type { PrismaClient } from '../../generated/prisma/client';
import { setKeypadResultSink, type StoredKeypadResult } from './runtime';

const clip = (value: string | null | undefined, max: number) => (value == null ? null : value.slice(0, max));

export function startIvrFormLog(prisma: Pick<PrismaClient, 'ivrFormLog'>) {
  setKeypadResultSink((result: StoredKeypadResult) => {
    void prisma.ivrFormLog
      .create({
        data: {
          formId: result.formId,
          callId: result.callId.slice(0, 64),
          businessId: clip(result.businessId, 64),
          path: result.path,
          formType: result.type,
          question: result.question.slice(0, 300),
          status: result.status,
          reserved: result.reserved ?? null,
          reason: result.reason ?? null,
          value: result.value === null || result.value === undefined ? undefined : (result.value as never),
          label: clip(result.label, 120),
          digits: result.digits.slice(0, 32),
          attempts: result.attempts,
          durationMs: result.durationMs,
        },
      })
      .catch((error: unknown) =>
        console.warn('[chintu:ivr-agent] log write failed', error instanceof Error ? error.name : 'unknown'),
      );
  });
}
