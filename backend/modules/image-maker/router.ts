import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { ProviderError } from '../ai';
import {
  creditAdmissionFromHeaders,
  sendAiCreditError,
  unwrapAiCreditFailure,
} from '../ai-credits/integration';
import { ASPECT_RATIOS, IMAGE_SIZES } from './config';
import {
  brandSuggestions,
  deleteImage,
  getBrandKit,
  ImageMakerError,
  listImages,
  makeAccountedImage,
  runAccountedImageAgent,
  saveBrandKit,
  BRAND_KIT_FIELDS,
  type ImageView,
} from './service';
import { imageStore, isSafeId, MIME_FOR } from './store';

export const brandKitSchema = z
  .object({
    name: z.string().min(1).max(120),
    colors: z
      .array(z.string().regex(/^#[0-9A-Fa-f]{6}$/))
      .min(1)
      .max(6),
    tone: z.string().min(1).max(200),
    tagline: z.string().max(200).nullable().optional(),
    fonts: z.string().max(120).nullable().optional(),
    audience: z.string().max(200).nullable().optional(),
    styleNotes: z.string().max(600).nullable().optional(),
    avoid: z.string().max(300).nullable().optional(),
    logoBase64: z.string().max(3_000_000).nullable().optional(),
    logoMimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']).nullable().optional(),
  })
  .strict();

const imageSchema = z
  .object({
    prompt: z.string().min(3).max(4_000),
    purpose: z.string().max(200).optional(),
    aspectRatio: z.enum(ASPECT_RATIOS).optional(),
    size: z.enum(IMAGE_SIZES).optional(),
  })
  .strict();

function publicImage(image: ImageView) {
  const { id, file, mimeType, prompt, purpose, aspectRatio, size, createdAt, url } = image;
  return { id, file, mimeType, prompt, purpose, aspectRatio, size, createdAt, url };
}

/** Public: GET /api/images/:businessId/:file — generated images (random, unguessable ids). */
export function createImagePublicRouter(prisma: Pick<PrismaClient, 'business'>): Router {
  const router = Router();
  router.get('/:businessId/:file', async (req: Request, res: Response) => {
    const businessId = String(req.params.businessId);
    const file = String(req.params.file);
    if (
      !isSafeId(businessId) ||
      !(await prisma.business.findUnique({ where: { id: businessId }, select: { id: true } }))
    ) {
      res.status(404).end();
      return;
    }
    const bytes = await imageStore.readImage(businessId, file).catch(() => null);
    if (!bytes) {
      res.status(404).end();
      return;
    }
    res.set('Content-Type', MIME_FOR[file.split('.').pop() ?? ''] ?? 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(bytes);
  });
  return router;
}

/**
 * Signed-in users, mounted at /api/image-maker (the caller's own business):
 *   GET  /brand-kit    { brandKit, suggestions, fields }     PUT /brand-kit  save
 *   GET  /images       list                                  POST /images    { prompt, purpose?, aspectRatio?, size? }
 *   DELETE /images/:id                                       POST /agent     { brief, maxImages? }
 */
export function createImageMakerRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const businessOf = async (req: Request) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new ImageMakerError(403, 'Create your business first.');
    return { userId, businessId: user.businessId };
  };
  const handle =
    (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
      try {
        await fn(req, res);
      } catch (caught) {
        const { original: error, receipt } = unwrapAiCreditFailure(caught);
        const credit = receipt ? { ai_credit: receipt } : {};
        if (sendAiCreditError(res, error)) return;
        if (error instanceof ImageMakerError)
          res
            .status(error.status)
            .json({ error: error.message, code: error.code, ...(error.details ?? {}), ...credit });
        else if (error instanceof z.ZodError)
          res.status(400).json({ error: 'Invalid request', issues: error.issues, ...credit });
        else if (error instanceof ProviderError)
          res.status(502).json({ error: 'AI provider unavailable', code: error.code, ...credit });
        else {
          console.error('[image-maker] request failed');
          res.status(500).json({ error: 'Image maker failed.', ...credit });
        }
      }
    };

  router.get(
    '/brand-kit',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json({
        brandKit: await getBrandKit(businessId),
        suggestions: await brandSuggestions(prisma, businessId),
        fields: BRAND_KIT_FIELDS,
      });
    }),
  );
  router.put(
    '/brand-kit',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json({ brandKit: await saveBrandKit(businessId, brandKitSchema.parse(req.body)) });
    }),
  );
  router.get(
    '/images',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      res.json({ images: (await listImages(businessId)).map(publicImage) });
    }),
  );
  router.post(
    '/images',
    handle(async (req, res) => {
      const actor = await businessOf(req);
      const result = await makeAccountedImage(
        prisma,
        { ...actor, channel: 'web', admission: creditAdmissionFromHeaders(req) },
        imageSchema.parse(req.body),
        (image) => ({ image: publicImage(image) }),
      );
      res
        .status(
          result.status === 'pending'
            ? 202
            : result.status === 'replayed' || result.status === 'failed'
              ? 200
              : 201,
        )
        .json(result);
    }),
  );
  router.delete(
    '/images/:id',
    handle(async (req, res) => {
      const { businessId } = await businessOf(req);
      await deleteImage(businessId, String(req.params.id));
      res.json({ deleted: true });
    }),
  );
  router.post(
    '/agent',
    handle(async (req, res) => {
      const actor = await businessOf(req);
      const input = z
        .object({
          brief: z.string().min(3).max(4_000),
          maxImages: z.number().int().min(1).max(4).optional(),
          size: z.enum(IMAGE_SIZES).optional(),
        })
        .strict()
        .parse(req.body);
      const result = await runAccountedImageAgent(
        prisma,
        { ...actor, channel: 'web', admission: creditAdmissionFromHeaders(req) },
        input,
        (run, images) => {
          const content =
            !run || (run.status !== 'ok' && images.length)
              ? 'The agent saved the images shown before it stopped.'
              : run.content;
          if (!run) return { content, status: 'partial', toolCalls: [], images: images.map(publicImage) };
          const { model, inputTokens, outputTokens } = run.usage;
          return {
            ...run,
            content,
            usage: { model, inputTokens, outputTokens },
            images: images.map(publicImage),
          };
        },
      );
      res.status(result.status === 'pending' ? 202 : 200).json(result);
    }),
  );
  return router;
}
