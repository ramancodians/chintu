/**
 * Plivo IVR uses pre-created business audio from audio-maker and a short greeting for the Chintu reception line.
 *   POST /api/calls/ivr/answer  Plivo answer URL for the business number (form field `To`).
 *                               Plays the greeting inside <GetDigits>; no key → fallback + hangup.
 *   POST /api/calls/ivr/digits/:businessId GetDigits action (`Digits`): plays the chosen option, then the goodbye, then hangs up.
 * The live menu comes from an injected `liveIvr(businessId)` (audio-maker), so this module never reads its internals.
 * Requests are checked with Plivo's X-Plivo-Signature-V2 when PLIVO_AUTH_TOKEN is set.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import { selectBusinessReception, type BusinessReceptionRoute } from '../business-agents/reception-route';
import { recordReceptionCall } from './reception-history';
import { validPlivoPost } from './reception-recording';

export interface LiveIvr {
  greetingUrl: string;
  options: Array<{ digit: string; label: string; url: string }>;
  fallbackUrl: string | null;
  goodbyeUrl: string | null;
}

export interface IvrRouterOptions {
  liveIvr: (businessId: string) => Promise<LiveIvr | null>;
  businessReception?: (
    route: BusinessReceptionRoute,
    callId: string,
    callerNumber: string | null,
  ) => Promise<string | undefined>;
  /** Public API origin Plivo calls (used for action URLs and signature checks). */
  publicBaseUrl: string;
  /** Dedicated Chintu number in E.164 format, with no business assignment. */
  receptionNumber?: string;
  receptionGreeting?: (callId: string, callerNumber: string) => Promise<string | undefined>;
  receptionNotice?: (
    callId: string,
    greetedByIvr: boolean,
    callerNumber: string,
  ) => Promise<string | undefined>;
  receptionReply?: (callId: string, callerNumber: string, greetedByIvr?: boolean) => string | Promise<string>;
}

const xmlEscape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const play = (url: string | null) => (url ? `<Play>${xmlEscape(url)}</Play>` : '');
const xml = (res: Response, body: string) => {
  res.set('Content-Type', 'application/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
};

/** Plivo V2 signature: base64(HMAC-SHA256(authToken, url-without-query + nonce)). */
export function validPlivoSignature(req: Request, publicBaseUrl: string): boolean {
  const token = process.env.PLIVO_AUTH_TOKEN?.trim();
  if (!token) return process.env.NODE_ENV !== 'production';
  const signature = req.get('X-Plivo-Signature-V2');
  const nonce = req.get('X-Plivo-Signature-V2-Nonce');
  if (!signature || !nonce) return false;
  const url = `${publicBaseUrl}${req.baseUrl}${req.path}`;
  const expected = createHmac('sha256', token)
    .update(url + nonce)
    .digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createIvrRouter(prisma: PrismaClient, options: IvrRouterOptions): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));
  router.use((req, res, next) => {
    const authToken = process.env.PLIVO_AUTH_TOKEN?.trim();
    const verifiedBusinessAnswer =
      Boolean(options.businessReception && req.method === 'POST' && req.path === '/answer') &&
      Boolean(authToken && validPlivoPost(req, options.publicBaseUrl, authToken));
    res.locals.verifiedBusinessAnswer = verifiedBusinessAnswer;
    if (verifiedBusinessAnswer || validPlivoSignature(req, options.publicBaseUrl)) next();
    else res.status(403).end();
  });

  const field = (req: Request, name: string) => {
    const value = (req.body as Record<string, unknown> | undefined)?.[name] ?? req.query[name];
    return typeof value === 'string' ? value.trim() : '';
  };
  const businessExists = (id: string) => prisma.business.findUnique({ where: { id }, select: { id: true } });

  router.post('/answer', async (req: Request, res: Response) => {
    const to = field(req, 'To').replace(/^(?!\+)/, '+');
    const rental = await prisma.businessPhoneNumber.findUnique({
      where: { phoneNumber: to },
      select: { id: true, businessId: true, status: true },
    });
    const number = rental && (await businessExists(rental.businessId)) ? rental : null;
    if (!number && to === options.receptionNumber) {
      res.set('Cache-Control', 'no-store');
      const callUuid = field(req, 'CallUUID');
      const caller = field(req, 'From');
      if (field(req, 'Direction').toLowerCase() === 'inbound') {
        try {
          const visit = await recordReceptionCall(caller, callUuid);
          if (visit?.firstSeen) {
            console.info(
              '[chintu:reception]',
              JSON.stringify({
                callUuid: callUuid.toLowerCase(),
                callerSuffix: visit.callerSuffix,
                ordinal: visit.ordinal,
              }),
            );
          }
        } catch (error) {
          console.error(
            '[chintu:reception] Could not count call',
            error instanceof Error ? error.name : 'unknown',
          );
        }
      }
      const opening = await options.receptionGreeting?.(callUuid, caller).catch(() => {
        console.warn('[chintu:reception] Could not load the returning caller greeting');
        return undefined;
      });
      const notice = await options
        .receptionNotice?.(callUuid, Boolean(opening), caller)
        .catch((error: unknown) => {
          console.error(
            '[chintu:reception] Could not prepare recording notice',
            error instanceof Error ? error.name : 'unknown',
          );
        });
      const greeting = `${options.publicBaseUrl}/api/audio/chintu-reception/hello-hi-v1.wav`;
      const reply =
        notice ??
        (await options.receptionReply?.(callUuid, caller, Boolean(opening))) ??
        `${play(greeting)}<Hangup/>`;
      xml(res, (opening ?? '') + reply);
      return;
    }
    if (number?.status !== 'ACTIVE') {
      xml(res, '<Hangup reason="rejected"/>');
      return;
    }
    let businessStream: string | undefined;
    if (
      res.locals.verifiedBusinessAnswer &&
      options.businessReception &&
      field(req, 'Direction').toLowerCase() === 'inbound'
    ) {
      try {
        const callId = field(req, 'CallUUID');
        const route = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(callId)
          ? await selectBusinessReception(
              prisma,
              { businessId: number.businessId, phoneNumberId: number.id },
              new Date(),
              { requireReady: false },
            )
          : null;
        if (route) {
          const callerNumber = normalizePlivoCallerNumber(field(req, 'From'));
          businessStream = await options.businessReception(route, callId.toLowerCase(), callerNumber);
        }
        if (businessStream) {
          res.set('Cache-Control', 'no-store');
        }
      } catch {
        console.warn('[chintu:ivr] Business reception unavailable; using the assigned IVR');
      }
    }
    const ivr = await options.liveIvr(number.businessId);
    if (!ivr) {
      xml(res, businessStream ? `${businessStream}<Hangup/>` : '<Hangup reason="rejected"/>');
      return;
    }
    const action = `${options.publicBaseUrl}/api/calls/ivr/digits/${encodeURIComponent(number.businessId)}`;
    const valid = ivr.options.map((o) => o.digit).join('');
    xml(
      res,
      `${businessStream ?? ''}<GetDigits action="${xmlEscape(action)}" method="POST" numDigits="1" timeout="8" retries="1"${
        valid ? ` validDigits="${xmlEscape(valid)}"` : ''
      }>${play(ivr.greetingUrl)}</GetDigits>${play(ivr.fallbackUrl)}<Hangup/>`,
    );
  });

  router.post('/digits/:businessId', async (req: Request, res: Response) => {
    const businessId = String(req.params.businessId);
    const digit = field(req, 'Digits').slice(0, 1);
    const ivr =
      /^[A-Za-z0-9_-]{1,64}$/.test(businessId) && (await businessExists(businessId))
        ? await options.liveIvr(businessId)
        : null;
    if (!ivr) {
      xml(res, '<Hangup/>');
      return;
    }
    const option = ivr.options.find((o) => o.digit === digit);
    xml(
      res,
      option ? `${play(option.url)}${play(ivr.goodbyeUrl)}<Hangup/>` : `${play(ivr.fallbackUrl)}<Hangup/>`,
    );
  });

  return router;
}
