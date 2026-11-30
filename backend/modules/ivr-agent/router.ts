/**
 * Plivo callbacks for XML keypad forms (signed by Plivo, no JWT):
 *   POST /api/ivr-agent/xml/:token/start   re-serve the current prompt (<Redirect> target)
 *   POST /api/ivr-agent/xml/:token/digits  GetDigits action / no-input redirect → next prompt or continue
 */
import express, { Router, type Request, type Response } from 'express';
import { validPlivoSignature } from '../calling/ivr-router';
import type { XmlKeypad } from './xml';

export function createIvrAgentRouter(keypad: XmlKeypad, options: { publicBaseUrl: string }): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));
  router.use((req, res, next) => {
    if (validPlivoSignature(req, options.publicBaseUrl)) next();
    else res.status(403).end();
  });
  const send = (res: Response, xml: string) => {
    res.set('Content-Type', 'application/xml').set('Cache-Control', 'no-store');
    res.send(xml);
  };
  const fail = (res: Response, error: unknown) => {
    console.error('[chintu:ivr-agent] xml callback failed', error instanceof Error ? error.name : 'unknown');
    send(res, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  };

  router.post('/xml/:token/start', async (req: Request, res: Response) => {
    try {
      send(res, await keypad.start(String(req.params.token)));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post('/xml/:token/digits', async (req: Request, res: Response) => {
    const raw = (req.body as Record<string, unknown> | undefined)?.Digits;
    try {
      send(res, (await keypad.digits(String(req.params.token), typeof raw === 'string' ? raw.trim() : '')).xml);
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}
