import { createHash } from 'node:crypto';
import type { ChintuLanguage } from '../../../shared/locales';
import type { PrismaClient } from '../../generated/prisma/client';
import { createAuditLog } from '../audit';
import {
  BUSINESS_RECEPTION_RECORDING_ROOT,
  createReceptionRecording,
  readFinalizedReceptionRecording,
  type ReceptionStreamRecorder,
} from '../calling/reception-recording';
import {
  beginBusinessReceptionCall,
  finishBusinessReceptionCall,
  readBusinessReceptionPostCall,
  setBusinessReceptionRecordingConsent,
} from './post-call-store';
import type { BusinessReceptionRoute } from './reception-route';
import type { BusinessAgentUseFence } from './runtime-demand';

type FinalReason = 'remote' | 'timeout' | 'failed' | 'shutdown';
type CallBinding = { route: BusinessReceptionRoute; use: BusinessAgentUseFence };
type RecordingSelector = { recordingId: string; fingerprint: string };

export interface BusinessReceptionCallSession {
  offersRecording: boolean;
  accept(language: ChintuLanguage): Promise<boolean>;
  decline(): Promise<void>;
  finish(reason: FinalReason): Promise<void>;
  appendCaller(audio: Uint8Array, timestampMs?: number): void;
  appendAssistant(audio: Uint8Array): void;
  clearAssistant(): void;
}

const fingerprint = (wav: Buffer) => createHash('sha256').update(wav).digest('hex');

export async function readBusinessReceptionArtifact(
  selector: RecordingSelector,
  directory = BUSINESS_RECEPTION_RECORDING_ROOT,
) {
  const recording = await readFinalizedReceptionRecording(selector.recordingId, directory);
  return recording && fingerprint(recording.wav) === selector.fingerprint ? recording : null;
}

export async function readBusinessReceptionCallMedia(
  db: PrismaClient,
  input: { businessId: string; callId: string },
  directory = BUSINESS_RECEPTION_RECORDING_ROOT,
) {
  const report = await readBusinessReceptionPostCall(db, input);
  if (!report?.recording) return { report, audio: null };
  const audio = await readBusinessReceptionArtifact(report.recording, directory);
  const current = await readBusinessReceptionPostCall(db, input);
  if (
    !audio ||
    current?.recording?.fingerprint !== report.recording.fingerprint ||
    !(await audio.isCurrent())
  )
    return { report: current && { ...current, recording: null, receipt: null }, audio: null };
  return { report: current, audio };
}

export function createBusinessReceptionPostCallMedia(
  db: PrismaClient,
  {
    publicBaseUrl,
    directory = BUSINESS_RECEPTION_RECORDING_ROOT,
    env = process.env,
  }: { publicBaseUrl: string; directory?: string; env?: NodeJS.ProcessEnv },
) {
  const capture = createReceptionRecording({ publicBaseUrl, directory, env });
  const audit = createAuditLog(db);

  async function begin(
    input: CallBinding & { callId: string; callerNumber?: string; startedAt: Date },
  ): Promise<BusinessReceptionCallSession | undefined> {
    const handle = await beginBusinessReceptionCall(db, { ...input, allowRecording: Boolean(capture) });
    if (!handle) return;
    const { route, use } = input;
    const binding = { route, use, handle };
    const recordingId = capture ? handle.recordingId : null;
    let recorder: ReceptionStreamRecorder | undefined;
    let accepting: Promise<boolean> | undefined;
    let declining: Promise<void> | undefined;
    let ended = false;

    async function start(language: ChintuLanguage) {
      if (!capture || !recordingId || declinedOrEnded()) return false;
      const accepted = await setBusinessReceptionRecordingConsent(db, {
        ...binding,
        decision: 'accepted',
        language,
      });
      if (!accepted || declinedOrEnded()) return false;
      const opened = await capture.openAfterConsent(recordingId);
      if (!opened) return false;
      if (declinedOrEnded()) {
        await opened.decline();
        return false;
      }
      recorder = opened;
      audit.enqueue({
        source: 'agent',
        action: 'agent.reception_recording.consent',
        outcome: 'success',
        businessId: route.businessId,
        targetType: 'call',
        targetId: binding.handle.callId,
      });
      return true;
    }

    function declinedOrEnded() {
      return Boolean(declining || ended);
    }

    return {
      offersRecording: Boolean(recordingId),
      accept(language) {
        accepting ??= start(language).catch(() => false);
        return accepting;
      },
      decline() {
        if (ended || !recordingId) return Promise.resolve();
        const current = recorder;
        recorder = undefined;
        declining ??= Promise.all([
          setBusinessReceptionRecordingConsent(db, { ...binding, decision: 'declined' }),
          current?.decline(),
        ]).then(() => undefined);
        return declining;
      },
      async finish(reason) {
        if (ended) return;
        ended = true;
        const completedAt = new Date();
        await Promise.allSettled([accepting, declining]);
        const current = recorder;
        recorder = undefined;
        let artifact:
          { recordingId: string; fingerprint: string; durationMs: number; truncated: boolean } | undefined;
        if (current && recordingId && !declining) {
          const finalized = await current
            .finish()
            .then(() => readFinalizedReceptionRecording(recordingId, directory))
            .catch(() => undefined);
          if (finalized && (await finalized.isCurrent().catch(() => false))) {
            artifact = {
              recordingId,
              fingerprint: fingerprint(finalized.wav),
              durationMs: Math.floor((finalized.wav.length - 44) / 32),
              truncated: finalized.truncated,
            };
          }
        }
        try {
          const result = await finishBusinessReceptionCall(db, { ...binding, reason, completedAt, artifact });
          if (current && !result?.recordingAccepted) await current.decline();
        } catch (error) {
          await current?.decline();
          throw error;
        }
      },
      appendCaller: (audio, time) => recorder?.appendCaller(audio, time),
      appendAssistant: (audio) => recorder?.appendAssistant(audio),
      clearAssistant: () => recorder?.clearAssistant(),
    };
  }

  return { begin };
}
