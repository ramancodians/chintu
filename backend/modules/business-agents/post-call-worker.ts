import { createHash } from 'node:crypto';
import { openRouterModels } from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import { resolveAiModelLevel } from '../ai/model-access';
import { createAuditLog } from '../audit';
import {
  createGuardedReceptionTranscriber,
  type FinalizedReceptionAudio,
} from '../calling/reception-transcription';
import { McpDomainError } from '../mcp/contracts';
import {
  authorizeBusinessReceptionPostCallJob,
  claimBusinessReceptionPostCallJob,
  finishBusinessReceptionPostCallJob,
  retryBusinessReceptionPostCallJob,
} from './post-call-store';

interface PostCallWorkerOptions {
  apiKey: string;
  readRecording: (binding: {
    recordingId: string;
    fingerprint: string;
  }) => Promise<FinalizedReceptionAudio | null | undefined>;
  fetch?: typeof globalThis.fetch;
  intervalMs?: number;
}

function terminalFailure(error: unknown) {
  return error instanceof McpDomainError && ['NOT_FOUND', 'FORBIDDEN', 'UNAVAILABLE'].includes(error.code);
}

/** Process only durable, consent-bound tenant jobs, one at a time per worker. */
export function startBusinessReceptionPostCallWorker(
  prisma: PrismaClient,
  { apiKey, readRecording, fetch, intervalMs = 5_000 }: PostCallWorkerOptions,
) {
  const transcribe = createGuardedReceptionTranscriber({ apiKey, fetch });
  const audit = createAuditLog(prisma);
  const stop = new AbortController();

  async function processOne() {
    if (stop.signal.aborted) return;
    const lease = await claimBusinessReceptionPostCallJob(prisma);
    if (!lease) return;
    const signal = AbortSignal.any([
      stop.signal,
      AbortSignal.timeout(Math.max(1, lease.leaseExpiresAt.getTime() - Date.now())),
    ]);
    try {
      signal.throwIfAborted();
      const initial = await authorizeBusinessReceptionPostCallJob(prisma, lease);
      if (!initial || initial.recordingId !== lease.recordingId || initial.modelLevel !== lease.modelLevel) {
        await retryBusinessReceptionPostCallJob(prisma, lease, { terminal: true });
        return;
      }
      const { recordingId, fingerprint, language, modelLevel } = initial;
      const authorize = async () => {
        const current = await authorizeBusinessReceptionPostCallJob(prisma, lease);
        return (
          current?.recordingId === recordingId &&
          current.fingerprint === fingerprint &&
          current.language === language &&
          current.modelLevel === modelLevel
        );
      };
      const resolveSummaryModel = async () =>
        openRouterModels.text[await resolveAiModelLevel(prisma, lease.businessId, modelLevel)];
      // An expired paid selection is denied before sending either audio or a transcript.
      await resolveSummaryModel();
      const current = await authorize();
      signal.throwIfAborted();
      const audio = current ? await readRecording({ recordingId, fingerprint }) : null;
      if (!audio || createHash('sha256').update(audio.wav).digest('hex') !== fingerprint) {
        await retryBusinessReceptionPostCallJob(prisma, lease, { terminal: true });
        return;
      }
      const result = await transcribe({
        callId: lease.callId,
        language: language ?? undefined,
        authorize,
        readRecording: async () => audio,
        resolveSummaryModel,
        signal,
      });
      if (!(await authorize()) || !(await audio.isCurrent())) {
        await retryBusinessReceptionPostCallJob(prisma, lease, { terminal: true });
        return;
      }
      signal.throwIfAborted();
      const receipt = await finishBusinessReceptionPostCallJob(prisma, lease, {
        transcript: result.transcript,
        summary: result.summary,
        outcome: result.outcome,
        follow_ups: result.follow_ups,
        truncated: result.truncated,
      });
      if (receipt)
        audit.enqueue({
          source: 'agent',
          action: 'agent.reception_post_call.complete',
          outcome: 'success',
          businessId: lease.businessId,
          targetType: 'reception_post_call_receipt',
          targetId: receipt.receiptId,
        });
    } catch (error) {
      if (!stop.signal.aborted)
        await retryBusinessReceptionPostCallJob(prisma, lease, { terminal: terminalFailure(error) });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;
  function tick() {
    active = processOne()
      .catch(() => console.warn('[business-agents] Post-call worker reconciliation failed'))
      .finally(() => {
        if (!stop.signal.aborted) {
          timer = setTimeout(tick, intervalMs);
          timer.unref();
        }
      });
  }

  tick();
  return async () => {
    stop.abort();
    clearTimeout(timer);
    await active;
  };
}
