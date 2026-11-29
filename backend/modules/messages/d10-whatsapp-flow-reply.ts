import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { d10WhatsApp } from '../../config/d10-whatsapp';
import type { FindDetailsFormRequest } from './chintu-details-replies';
import type { WhatsAppFlowReply } from './whatsapp-router';

const businessId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const wamid = z.string().regex(/^wamid\.[a-zA-Z0-9_+=/-]{1,394}$/);
const flowToken = z.string().regex(/^[a-zA-Z0-9_-]{32}$/);
const readiness = z.strictObject({ kind: z.literal('readiness'), businessId });
const reply = z.strictObject({
  businessId,
  providerMessageId: wamid,
  inReplyToProviderMessageId: wamid,
  from: z.string().regex(/^\+[1-9]\d{6,14}$/),
  flowToken,
  responseJson: z.string().refine((value) => Buffer.byteLength(value) <= 8_192),
});
const answer = z.object({ flow_token: flowToken });
const maximumSkewSeconds = 300;

function verifyReceipt(key: string, body: Buffer, timestamp?: string, signature?: string): boolean {
  if (!timestamp || !/^\d{10}$/.test(timestamp) || !signature || !/^sha256=[\da-f]{64}$/.test(signature))
    return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > maximumSkewSeconds) return false;
  const expected = createHmac('sha256', key)
    .update(`d10-chintu-whatsapp-flow-reply-v1\n${timestamp}\n`)
    .update(body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function createD10WhatsAppFlowReplyRouter(options: {
  key: string;
  businessId: string;
  businessExists: () => Promise<boolean>;
  findRequest: FindDetailsFormRequest;
  receive: (event: WhatsAppFlowReply) => Promise<boolean>;
}) {
  const router = Router();
  router.post(
    '/',
    express.raw({ type: 'application/json', limit: '20kb', inflate: false }),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const raw = req.body;
      if (
        !Buffer.isBuffer(raw) ||
        !verifyReceipt(
          options.key,
          raw,
          req.get('X-Chintu-Relay-Timestamp'),
          req.get('X-Chintu-Relay-Signature'),
        )
      ) {
        res.sendStatus(401);
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        res.sendStatus(400);
        return;
      }
      const probe = readiness.safeParse(payload);
      if (probe.success) {
        if (probe.data.businessId !== options.businessId) {
          res.sendStatus(403);
          return;
        }
        try {
          res.sendStatus((await options.businessExists()) ? 204 : 422);
        } catch {
          res.sendStatus(503);
        }
        return;
      }
      const event = reply.safeParse(payload);
      if (!event.success) {
        res.sendStatus(422);
        return;
      }
      if (event.data.businessId !== options.businessId) {
        res.sendStatus(403);
        return;
      }
      const data = event.data;
      try {
        const matched = answer.safeParse(JSON.parse(data.responseJson));
        if (!matched.success || matched.data.flow_token !== data.flowToken) {
          res.sendStatus(422);
          return;
        }
      } catch {
        res.sendStatus(422);
        return;
      }
      const scoped = {
        businessId: options.businessId,
        phoneNumberId: d10WhatsApp.phoneNumberId,
        callerNumber: data.from,
        inReplyToProviderMessageId: data.inReplyToProviderMessageId,
      };
      try {
        if (!(await options.businessExists())) {
          res.sendStatus(422);
          return;
        }
        if (!(await options.findRequest({ ...scoped, flowToken: data.flowToken }))) {
          // A provider reply can race the outbox's persistence of the accepted outbound ID.
          res.sendStatus(425);
          return;
        }
        const saved = await options.receive({
          ...scoped,
          providerMessageId: data.providerMessageId,
          receivedAt: new Date(),
          responseJson: data.responseJson,
        });
        res.sendStatus(saved ? 204 : 422);
      } catch {
        res.sendStatus(503);
      }
    },
  );
  return router;
}
