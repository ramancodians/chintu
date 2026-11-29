/**
 * Plivo callbacks for outbound calls placed by the `plivo` provider (providers/plivo.ts):
 *   POST /api/calls/plivo/answer/:callId  callee answered → mark ANSWERED, <Play> the call's Gemini TTS audio, hang up.
 *   POST /api/calls/plivo/hangup/:callId  call ended (answered or not) → COMPLETED / FAILED with Plivo's cause.
 * Requests are verified with Plivo's X-Plivo-Signature-V2 (same check as the IVR router). Lifecycle updates go
 * through CallingService.recordProviderEvent, so Plivo retries are idempotent.
 */
import express, { Router, type Request, type Response } from 'express';
import { validPlivoSignature } from './ivr-router';
import type { CallingService } from './service';

const xmlEscape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xml = (res: Response, body: string) => {
  res.set('Content-Type', 'application/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
};

/** Plivo hangup causes that mean the callee never picked up. */
const NOT_ANSWERED = new Set(['busy', 'no-answer', 'failed', 'cancel', 'timeout', 'rejected']);

export interface PlivoCallRouterOptions {
  publicBaseUrl: string;
  /**
   * Optional answer hook (injected; calling never imports the caller): return a Plivo XML body to run instead of
   * `<Play>…<Hangup/>` for calls it owns (the Data Gatherer's AI conversation), or null to fall through.
   */
  answerOverride?: (callId: string, audioUrl: string | null) => Promise<string | null>;
  /** Optional hangup hook: told the outcome of every outbound call after the lifecycle update. */
  onHangup?: (callId: string, answered: boolean, cause: string) => Promise<void>;
}

export function createPlivoCallRouter(service: CallingService, options: PlivoCallRouterOptions): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));
  router.use((req, res, next) => {
    if (validPlivoSignature(req, options.publicBaseUrl)) next();
    else res.status(403).end();
  });

  const field = (req: Request, name: string) => {
    const value = (req.body as Record<string, unknown> | undefined)?.[name];
    return typeof value === 'string' ? value.trim() : '';
  };

  router.post('/answer/:callId', async (req: Request, res: Response) => {
    const callId = String(req.params.callId);
    try {
      await service.recordProviderEvent({
        providerEventId: `plivo:answer:${callId}`,
        callId,
        type: 'plivo.answer',
        status: 'ANSWERED',
        providerStatus: field(req, 'CallStatus') || 'in-progress',
      });
    } catch (error) {
      console.warn('[calling/plivo] answer for unknown call', { callId, error: String(error) });
      xml(res, '<Hangup reason="rejected"/>');
      return;
    }
    const audioUrl = await service.playbackFor(callId);
    const override = await options.answerOverride?.(callId, audioUrl).catch((error: unknown) => {
      console.warn('[calling/plivo] answer override failed', { callId, error: String(error) });
      return null;
    });
    if (override) {
      xml(res, override);
      return;
    }
    xml(res, `${audioUrl ? `<Play>${xmlEscape(audioUrl)}</Play>` : '<Wait length="1"/>'}<Hangup/>`);
  });

  router.post('/hangup/:callId', async (req: Request, res: Response) => {
    const callId = String(req.params.callId);
    const status = field(req, 'CallStatus').toLowerCase();
    const cause = field(req, 'HangupCauseName') || field(req, 'HangupCause') || status;
    const answered = status === 'completed' && Number(field(req, 'Duration') || '0') > 0;
    try {
      await service.recordProviderEvent({
        providerEventId: `plivo:hangup:${callId}`,
        callId,
        type: 'plivo.hangup',
        status: answered || !NOT_ANSWERED.has(status) ? 'COMPLETED' : 'FAILED',
        providerStatus: status || 'hangup',
        endedBy: 'REMOTE',
        ...(answered ? {} : { failureReason: cause.slice(0, 200) || 'not answered' }),
      });
    } catch (error) {
      console.warn('[calling/plivo] hangup for unknown call', { callId, error: String(error) });
    }
    await options
      .onHangup?.(callId, answered, cause)
      .catch((error: unknown) =>
        console.warn('[calling/plivo] hangup hook failed', { callId, error: String(error) }),
      );
    res.status(200).end();
  });

  return router;
}
