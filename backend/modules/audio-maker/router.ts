import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { ProviderError } from '../ai';
import {
  creditAdmissionFromHeaders,
  sendAiCreditError,
  unwrapAiCreditFailure,
} from '../ai-credits/integration';
import { DEFAULT_VOICE, VOICES } from './config';
import { makeAudioWithCredits, runAudioAgentWithCredits } from './credit-run';
import {
  activateIvr,
  AudioMakerError,
  deleteClip,
  disableIvr,
  getIvr,
  listClips,
  MAX_AUDIO_JOB_CLIPS,
  saveIvrDraft,
  type ClipView,
} from './service';
import { audioStore, isSafeId } from './store';

const clipSchema = z
  .object({
    text: z.string().min(1).max(1_500),
    label: z.string().max(80).optional(),
    voice: z.string().max(40).optional(),
    style: z.string().max(300).optional(),
  })
  .strict();
const menuSchema = z
  .object({
    greetingClipId: z.string().min(1).max(64),
    options: z
      .array(
        z.object({ digit: z.string().min(1).max(1), label: z.string().max(80), clipId: z.string().max(64) }),
      )
      .max(10),
    fallbackClipId: z.string().max(64).nullable().optional(),
    goodbyeClipId: z.string().max(64).nullable().optional(),
  })
  .strict();

function publicClip({ costUsd: _costUsd, ...clip }: ClipView) {
  return clip;
}

/**
 * Public, unauthenticated: GET /api/audio/:businessId/:clipId.wav — the telephony provider fetches prompts here.
 * Clip ids are content hashes (not enumerable); only ids in the business's clip index are served.
 */
export function createAudioPublicRouter(prisma: Pick<PrismaClient, 'business'>): Router {
  const router = Router();
  router.get('/:businessId/:file', async (req: Request, res: Response) => {
    const businessId = String(req.params.businessId);
    const match = /^([A-Za-z0-9_-]{1,64})\.wav$/.exec(String(req.params.file));
    if (!isSafeId(businessId) || !match) {
      res.status(404).end();
      return;
    }
    // Shared namespaces: the reception line and the IVR Agent's keypad prompts (no business row).
    const shared = businessId === 'chintu-reception' || businessId === 'ivr-agent';
    if (
      !shared &&
      !(await prisma.business.findUnique({ where: { id: businessId }, select: { id: true } }))
    ) {
      res.status(404).end();
      return;
    }
    const wav = await audioStore.readWav(businessId, match[1]!).catch(() => null);
    if (!wav) {
      res.status(404).end();
      return;
    }
    res.set('Content-Type', 'audio/wav');
    res.set(
      'Cache-Control',
      shared
        ? 'public, max-age=86400, immutable'
        : 'public, max-age=0, must-revalidate',
    );
    res.send(wav);
  });
  return router;
}

/**
 * Signed-in users, mounted at /api/audio-maker. The business is always the caller's own (User.businessId).
 *   GET    /voices             voice names
 *   GET    /clips              clips with playable URLs
 *   POST   /clips              { text, label?, voice?, style? } → generate (or reuse) one clip
 *   DELETE /clips/:id
 *   GET    /ivr                { live, draft }
 *   PUT    /ivr/draft          save a draft menu
 *   POST   /ivr/activate       owner only; body = menu, or empty to activate the draft
 *   DELETE /ivr                owner only; turn the live menu off
 *   POST   /agent              { brief } → the audio-maker agent writes scripts, creates clips, saves an IVR draft
 */
export function createAudioMakerRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const businessOf = async (req: Request, ownerOnly = false) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new AudioMakerError(403, 'Create your business first.');
    if (ownerOnly) {
      const owned = await prisma.business.findFirst({
        where: { id: user.businessId, userId },
        select: { id: true },
      });
      if (!owned) throw new AudioMakerError(403, 'Only the business owner can change the live IVR.');
    }
    return { userId, businessId: user.businessId };
  };

  const handle =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response, _next: NextFunction) => {
      try {
        await fn(req, res);
      } catch (error) {
        if (sendAiCreditError(res, error)) return;
        const { original, receipt } = unwrapAiCreditFailure(error);
        if (original instanceof AudioMakerError)
          res
            .status(original.status)
            .json({ error: original.message, ...(receipt ? { ai_credit: receipt } : {}) });
        else if (error instanceof z.ZodError)
          res.status(400).json({ error: 'Invalid request', issues: error.issues });
        else if (original instanceof ProviderError)
          res.status(502).json({
            error: 'AI provider unavailable',
            code: original.code,
            ...(receipt ? { ai_credit: receipt } : {}),
          });
        else {
          console.error('[audio-maker] request failed', error);
          res.status(500).json({ error: 'Audio maker failed. Try again.' });
        }
      }
    };

  router.get('/voices', (_req, res) => {
    res.json({
      default: DEFAULT_VOICE,
      voices: Object.entries(VOICES).map(([name, tone]) => ({ name, tone })),
    });
  });

  router.get(
    '/clips',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json({ clips: (await listClips(businessId)).map(publicClip) });
    }),
  );

  router.post(
    '/clips',
    handle(async (req, res) => {
      const { userId, businessId } = await businessOf(req);
      const result = await makeAudioWithCredits(
        prisma,
        { actorId: userId, businessId, channel: 'web', admission: creditAdmissionFromHeaders(req) },
        clipSchema.parse(req.body),
        ({ clip, reused }) => ({ clip: publicClip(clip), reused }),
      );
      res.status(result.status === 'pending' ? 202 : result.status || result.reused ? 200 : 201).json(result);
    }),
  );

  router.delete(
    '/clips/:id',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      await deleteClip(businessId, String(req.params.id));
      res.json({ deleted: true });
    }),
  );

  router.get(
    '/ivr',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json(await getIvr(businessId));
    }),
  );

  router.put(
    '/ivr/draft',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json({ draft: await saveIvrDraft(businessId, menuSchema.parse(req.body)) });
    }),
  );

  router.post(
    '/ivr/activate',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req, true);
      const body = req.body && Object.keys(req.body).length ? menuSchema.parse(req.body) : undefined;
      res.json({ live: await activateIvr(businessId, body) });
    }),
  );

  router.delete(
    '/ivr',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req, true);
      await disableIvr(businessId);
      res.json({ live: null });
    }),
  );

  router.post(
    '/agent',
    handle(async (req, res) => {
      const { userId, businessId } = await businessOf(req);
      const input = z
        .object({
          brief: z.string().min(3).max(4_000),
          maxClips: z.number().int().min(1).max(MAX_AUDIO_JOB_CLIPS).optional(),
        })
        .strict()
        .parse(req.body);
      const result = await runAudioAgentWithCredits(
        prisma,
        { actorId: userId, businessId, channel: 'web', admission: creditAdmissionFromHeaders(req) },
        input,
        async (reply) => ({
          ...reply,
          usage: {
            model: reply.usage.model,
            inputTokens: reply.usage.inputTokens,
            outputTokens: reply.usage.outputTokens,
          },
          ivr: await getIvr(businessId),
        }),
      );
      res.status(result.status === 'pending' ? 202 : 200).json(result);
    }),
  );

  return router;
}
