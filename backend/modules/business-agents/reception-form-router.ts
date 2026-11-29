import { Router, type Response } from 'express';
import { z } from 'zod';
import { chintuLanguages } from '../../../shared/locales';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { createAuditLog } from '../audit';
import { decodeCursor, encodeCursor } from '../business/cursor';
import {
  getBusinessReceptionFormSelection,
  publishBusinessReceptionForm,
  setBusinessReceptionFormSelection,
} from './reception-form-store';
import type { createBusinessReceptionWhatsApp } from './reception-form-whatsapp';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const language = z.enum(chintuLanguages);
const publishBody = z.strictObject({
  variants: z.record(language, z.unknown()),
  choiceLists: z.record(language, z.unknown()).optional(),
});
const selectionBody = z.strictObject({ formRevisionId: id.nullable() });
const assetParams = z.object({ formRevisionId: id, language });
const whatsAppAsset = z.strictObject({
  asset: z
    .strictObject({
      flowId: z.string().regex(/^\d{1,30}$/),
      templateName: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
      templateLanguage: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/),
    })
    .nullable(),
});
const receiptsQuery = z.strictObject({
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(100))
    .optional(),
  cursor: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,400}$/)
    .optional(),
});
const receiptCursor = z.strictObject({ at: z.iso.datetime(), id });

interface OwnerBinding {
  businessId: string;
  ownerUserId: string;
}

function ownerBinding(res: Response): OwnerBinding {
  return res.locals.receptionFormOwner;
}

function verifiedBusiness({ businessId, ownerUserId }: OwnerBinding) {
  return { id: businessId, userId: ownerUserId, onboardedAt: { not: null }, user: { isVerified: true } };
}

function unavailable(res: Response) {
  res.status(403).json({ code: 'RECEPTION_FORM_UNAVAILABLE' });
}

function selectionResponse(
  res: Response,
  result: Awaited<ReturnType<typeof getBusinessReceptionFormSelection>>,
) {
  if (result.status === 'selected') res.json({ selection: result.selection });
  else unavailable(res);
}

/** Mounted at /api/business/reception-forms. A URL business ID selects a workspace for the verified owner. */
export function createBusinessReceptionFormRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  whatsapp?: Pick<ReturnType<typeof createBusinessReceptionWhatsApp>, 'preview' | 'configure'>,
) {
  const router = Router();
  const audit = createAuditLog(prisma);
  function record(
    binding: OwnerBinding,
    action:
      | 'reception_form.publish'
      | 'reception_form.select'
      | 'reception_form.receipts.read'
      | 'reception_form.whatsapp.configure',
    revisionId?: string,
  ) {
    audit.enqueue({
      source: 'agent',
      action,
      outcome: 'success',
      actorUserId: binding.ownerUserId,
      businessId: binding.businessId,
      targetType: 'reception_form',
      targetId: revisionId,
    });
  }

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(requireUserAuth(jwtSecret));

  router.param('businessId', async (req, res, next, rawId) => {
    const businessId = id.safeParse(rawId);
    if (!businessId.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const binding = { businessId: businessId.data, ownerUserId: (req as UserAuthedRequest).userId };
    const business = await prisma.business.findFirst({
      where: verifiedBusiness(binding),
      select: { id: true },
    });
    if (!business) return unavailable(res);
    res.locals.receptionFormOwner = binding;
    next();
  });

  router.post('/:businessId/publish', async (req, res) => {
    const body = publishBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ code: 'INVALID_RECEPTION_FORM' });
      return;
    }
    const binding = ownerBinding(res);
    const result = await publishBusinessReceptionForm(prisma, {
      ...binding,
      ...body.data,
      selectForReception: false,
    });
    switch (result.status) {
      case 'published':
        record(binding, 'reception_form.publish', result.formRevisionId);
        res.status(201).json(result);
        return;
      case 'invalid':
        res.status(400).json({ code: 'INVALID_RECEPTION_FORM' });
        return;
      case 'conflict':
        res.status(409).json({ code: 'RECEPTION_FORM_VERSION_CONFLICT' });
        return;
      default:
        unavailable(res);
    }
  });

  router.get('/:businessId/selection', async (_req, res) => {
    selectionResponse(res, await getBusinessReceptionFormSelection(prisma, ownerBinding(res)));
  });

  router.put('/:businessId/selection', async (req, res) => {
    const body = selectionBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const binding = ownerBinding(res);
    const result = await setBusinessReceptionFormSelection(prisma, { ...binding, ...body.data });
    if (result.status === 'selected')
      record(binding, 'reception_form.select', result.selection?.formRevisionId);
    selectionResponse(res, result);
  });

  if (whatsapp) {
    const assetPath = '/:businessId/whatsapp/:formRevisionId/:language';
    router.get(assetPath + '/flow', async (req, res) => {
      const params = assetParams.safeParse(req.params);
      if (!params.success) {
        res.status(400).json({ code: 'INVALID_REQUEST' });
        return;
      }
      const result = await whatsapp.preview({ ...ownerBinding(res), ...params.data });
      if (result.status === 'ready') res.json(result.document);
      else if (result.status === 'invalid') res.status(422).json({ code: 'WHATSAPP_FORM_INCOMPATIBLE' });
      else unavailable(res);
    });
    router.put(assetPath, async (req, res) => {
      const params = assetParams.safeParse(req.params);
      const body = whatsAppAsset.safeParse(req.body);
      if (!params.success || !body.success) {
        res.status(400).json({ code: 'INVALID_REQUEST' });
        return;
      }
      const binding = ownerBinding(res);
      const result = await whatsapp.configure({ ...binding, ...params.data }, body.data.asset);
      if (result.status === 'invalid' || result.status === 'rejected') {
        res.status(422).json({ code: 'WHATSAPP_FORM_ASSET_MISMATCH' });
      } else if (result.status === 'unavailable') {
        res.status(409).json({ code: 'WHATSAPP_FORM_UNAVAILABLE' });
      } else {
        record(binding, 'reception_form.whatsapp.configure', params.data.formRevisionId);
        res.json(result);
      }
    });
  }

  router.get('/:businessId/receipts', async (req, res) => {
    const query = receiptsQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    let cursor: z.infer<typeof receiptCursor> | undefined;
    if (query.data.cursor) {
      try {
        cursor = receiptCursor.parse(decodeCursor(query.data.cursor, ['at', 'id']));
      } catch {
        res.status(400).json({ code: 'INVALID_CURSOR' });
        return;
      }
    }
    const binding = ownerBinding(res);
    const limit = query.data.limit ?? 25;
    const rows = await prisma.businessReceptionFormIntake.findMany({
      where: {
        businessId: binding.businessId,
        formRevision: { agent: { business: verifiedBusiness(binding) } },
        status: 'SUBMITTED',
        receiptId: { not: null },
        submittedAt: { not: null },
        ...(cursor && {
          OR: [
            { submittedAt: { lt: new Date(cursor.at) } },
            { submittedAt: new Date(cursor.at), receiptId: { lt: cursor.id } },
          ],
        }),
      },
      select: {
        receiptId: true,
        submittedAt: true,
        language: true,
        answers: true,
        formRevision: { select: { formId: true, formVersion: true } },
      },
      orderBy: [{ submittedAt: 'desc' }, { receiptId: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    record(binding, 'reception_form.receipts.read');
    res.json({
      receipts: page.map(({ formRevision, ...receipt }) => ({ ...receipt, ...formRevision })),
      nextCursor:
        rows.length > limit && last?.receiptId && last.submittedAt
          ? encodeCursor({ at: last.submittedAt.toISOString(), id: last.receiptId })
          : null,
    });
  });

  return router;
}
