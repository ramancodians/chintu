import { selectedWorkspace } from '../../middleware/selected-workspace';
/**
 * /api/calls/setup — Calling setup after the feature checkout (user JWT, owner only).
 *
 * Reference: D10 backend/routes/clinics.ts `POST /:clinicId/calling-settings/compliance` (legal business
 * name + registration certificate type + registration file + GST file, PDF/PNG/JPEG up to 5 MB each).
 * D10 forwards them to the Calling Service; Chintu stores them privately under data/kyc/<businessId>/ and
 * records the number the owner picked for review. Company-operated workspaces use /api/calls/number.
 *
 *   GET  /  → { request: { status, legalBusinessName, registrationDocumentType, requestedNumber, submittedAt } | null }
 *   POST /  multipart: legalBusinessName, registrationDocumentType, requestedNumber?, registrationFile, gstFile
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { completeFeatureSetup, hasFeature } from '../payments/features';
import { isCompanyNumberBusiness } from './numbers.config';

const ALLOWED = new Map([
  ['application/pdf', '.pdf'],
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, done) => done(null, ALLOWED.has(file.mimetype)),
}).fields([
  { name: 'registrationFile', maxCount: 1 },
  { name: 'gstFile', maxCount: 1 },
]);

const Body = z.object({
  legalBusinessName: z.string().trim().min(2).max(100),
  registrationDocumentType: z.enum(['CERTIFICATE_OF_INCORPORATION', 'UDYAM_REGISTRATION']),
  requestedNumber: z
    .string()
    .trim()
    .regex(/^\+?[1-9]\d{7,14}$/)
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

/** Private KYC storage: `<backend>/data/kyc/<businessId>/` (a persistent volume on the VM). */
const KYC_ROOT = path.resolve(import.meta.dir, '../../data/kyc');

const view = (row: {
  status: string;
  legalBusinessName: string;
  registrationDocumentType: string;
  requestedNumber: string | null;
  submittedAt: Date;
}) => ({
  status: row.status,
  legalBusinessName: row.legalBusinessName,
  registrationDocumentType: row.registrationDocumentType,
  requestedNumber: row.requestedNumber,
  submittedAt: row.submittedAt.toISOString(),
});

export function createCallingSetupRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  async function ownerBusiness(req: Request, res: Response) {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { businessId: true, business: { select: { userId: true } } },
    });
    if (!user?.businessId || user.business?.userId !== userId) {
      res.status(403).json({ error: 'Only the business owner can set up calling.' });
      return null;
    }
    if (!selectedWorkspace(req, res, user.businessId)) return null;
    return { userId, businessId: user.businessId };
  }

  router.get('/', async (req, res) => {
    const owner = await ownerBusiness(req, res);
    if (!owner) return;
    const row = await prisma.callingSetupRequest.findUnique({ where: { businessId: owner.businessId } });
    res.json({ request: row ? view(row) : null });
  });

  router.post('/', async (req, res) => {
    const owner = await ownerBusiness(req, res);
    if (!owner) return;
    if (isCompanyNumberBusiness(owner.businessId)) {
      res
        .status(409)
        .json({ error: 'Select your number in Calling setup. Chintu handles the company registration.' });
      return;
    }
    if (!(await hasFeature(prisma, owner.businessId, 'calling'))) {
      res.status(402).json({ code: 'FEATURE_REQUIRED', error: 'Enable the Calling feature first.' });
      return;
    }
    upload(req, res, async (uploadError: unknown) => {
      try {
        if (uploadError) {
          res.status(400).json({ error: 'Upload two PDF, PNG or JPEG documents up to 5 MB each.' });
          return;
        }
        const parsed = Body.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Enter the legal business name and choose a registration type.' });
          return;
        }
        const files = (req as Request & { files?: Record<string, Express.Multer.File[]> }).files;
        const registration = files?.registrationFile?.[0];
        const gst = files?.gstFile?.[0];
        if (!registration || !gst) {
          res.status(400).json({ error: 'Attach the registration certificate and the GST certificate.' });
          return;
        }
        const existing = await prisma.callingSetupRequest.findUnique({
          where: { businessId: owner.businessId },
        });
        if (existing?.status === 'APPROVED') {
          res.json({ request: view(existing) });
          return;
        }

        const dir = path.join(KYC_ROOT, owner.businessId);
        await mkdir(dir, { recursive: true });
        const stamp = Date.now();
        const registrationFilePath = path.join(
          dir,
          `registration-${stamp}${ALLOWED.get(registration.mimetype)}`,
        );
        const gstFilePath = path.join(dir, `gst-${stamp}${ALLOWED.get(gst.mimetype)}`);
        await Promise.all([
          writeFile(registrationFilePath, registration.buffer),
          writeFile(gstFilePath, gst.buffer),
        ]);

        const data = {
          submittedByUserId: owner.userId,
          legalBusinessName: parsed.data.legalBusinessName,
          registrationDocumentType: parsed.data.registrationDocumentType,
          registrationFilePath,
          registrationFileName: registration.originalname.slice(0, 200),
          gstFilePath,
          gstFileName: gst.originalname.slice(0, 200),
          requestedNumber: parsed.data.requestedNumber ?? null,
          status: 'SUBMITTED',
          submittedAt: new Date(),
        };
        const row = await prisma.callingSetupRequest.upsert({
          where: { businessId: owner.businessId },
          create: { businessId: owner.businessId, ...data },
          update: data,
        });
        await completeFeatureSetup(prisma, owner.businessId, 'calling');
        res.status(201).json({ request: view(row) });
      } catch (error) {
        console.error('[calling/setup] submit failed', error);
        res.status(500).json({ error: 'Your documents could not be saved. Please try again.' });
      }
    });
  });

  return router;
}
