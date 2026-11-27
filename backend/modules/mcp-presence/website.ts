import { createHash } from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { McpDomainError, type McpDb, type McpModuleContribution } from '../mcp/contracts';
import { getAppDomain, isValidSlugShape, siteUrlFor } from '../website/tenant';
import { calendarDate, idempotencyKey, requireCurrent, schema, text } from './shared';

const ctaKind = z.enum(['CALL', 'WHATSAPP', 'INQUIRY', 'BOOKING_REQUEST']);
const formKind = z.enum(['INQUIRY', 'BOOKING_REQUEST']);
const phone = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{7,14}$/, 'Use international phone format.');
const ctaFields = z.object({
  kind: ctaKind,
  label: text(64),
  phone: phone.nullable().optional(),
});
const ctaInput = ctaFields
  .extend({ idempotency_key: idempotencyKey })
  .strict()
  .refine(
    (input) => (input.kind === 'CALL' || input.kind === 'WHATSAPP' ? true : !input.phone),
    'A phone number only applies to Call or WhatsApp CTAs.',
  );
const ctaCommand = ctaFields
  .extend({
    revision: z.number().int().positive().nullable(),
    slug: z.string().refine(isValidSlugShape),
  })
  .strict();
const listInquiries = z
  .object({
    kind: formKind.optional(),
    after_id: text(128).optional(),
    limit: z.number().int().min(1).max(100).default(25),
  })
  .strict();
const intake = z
  .object({
    name: text(120),
    contact: z.union([z.email().max(254), phone]),
    message: text(2_000),
    service_id: text(128).optional(),
    requested_date: calendarDate.optional(),
    campaign: z
      .string()
      .trim()
      .max(100)
      .regex(/^[a-zA-Z\d_.-]+$/)
      .optional(),
  })
  .strict();

const action = 'WEBSITE_CALL_TO_ACTION_SET';
const writeScopes = ['biz:website:write', 'biz:website:read'] as const;

function presentCta(cta: { kind: string; label: string; phone: string | null } | null) {
  if (!cta) return null;
  const href =
    cta.kind === 'WHATSAPP' && cta.phone
      ? `https://wa.me/${cta.phone.slice(1)}`
      : cta.kind === 'CALL' && cta.phone
        ? `tel:${cta.phone}`
        : null;
  return { kind: cta.kind, label: cta.label, href };
}

async function publishedWebsite(db: McpDb, slug: string) {
  const business = await db.business.findUnique({ where: { publicSlug: slug }, select: { id: true } });
  if (!business) return null;
  const site = await db.businessWebsite.findUnique({
    where: { businessId: business.id },
    select: { published: true },
  });
  return site?.published ? business : null;
}

export function createWebsiteInquiryRouter(prisma: PrismaClient) {
  const router = Router();
  const limit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  router.get('/:slug/cta', async (req, res) => {
    const slug = z.string().refine(isValidSlugShape).safeParse(req.params.slug);
    const business = slug.success ? await publishedWebsite(prisma, slug.data) : null;
    if (!business) {
      res.status(404).json({ error: 'Website not found.' });
      return;
    }
    const row = await prisma.websiteCallToAction.findUnique({ where: { businessId: business.id } });
    res.json({ cta: presentCta(row) });
  });
  router.post('/:slug/inquiries', limit, async (req, res) => {
    const input = intake.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: 'Provide a name, email or international phone number, and a message.' });
      return;
    }
    const slug = z.string().refine(isValidSlugShape).safeParse(req.params.slug);
    const business = slug.success ? await publishedWebsite(prisma, slug.data) : null;
    if (!business) {
      res.status(404).json({ error: 'Website not found.' });
      return;
    }
    const cta = await prisma.websiteCallToAction.findUnique({ where: { businessId: business.id } });
    const kind = formKind.safeParse(cta?.kind);
    if (!kind.success) {
      res.status(404).json({ error: 'Inquiry form is unavailable.' });
      return;
    }
    const { name, contact, message, service_id, requested_date, campaign } = input.data;
    if (requested_date && kind.data !== 'BOOKING_REQUEST') {
      res.status(400).json({ error: 'This form does not take booking requests.' });
      return;
    }
    if (service_id) {
      const service = await prisma.service.findFirst({
        where: { id: service_id, businessId: business.id, active: true },
        select: { id: true },
      });
      if (!service) {
        res.status(400).json({ error: 'Service unavailable.' });
        return;
      }
    }
    const data = {
      businessId: business.id,
      kind: kind.data,
      name,
      contact,
      message,
      serviceId: service_id ?? null,
      requestedDate: requested_date ?? null,
      source: 'website',
      campaign: campaign ?? null,
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const bucket = Math.floor(Date.now() / 600_000);
    const id = createHash('sha256').update(`${fingerprint}:${bucket}`).digest('hex');
    await prisma.websiteInquiry.upsert({ where: { id }, create: { ...data, id, fingerprint }, update: {} });
    res.status(202).json({ received: true, status: 'received', booking_confirmed: false });
  });
  return router;
}

export const websitePresence: McpModuleContribution = {
  mcpTools: [
    {
      name: 'prepare_website_call_to_action',
      description:
        'Preview a call, WhatsApp, inquiry form or booking request button on the Chintu website. Booking requests do not confirm appointments.',
      scope: writeScopes[0],
      requiredScopes: [writeScopes[1]],
      ownerOnly: true,
      inputSchema: schema(ctaInput),
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const { idempotency_key, ...values } = ctaInput.parse(args);
        const business = await prisma.business.findUniqueOrThrow({
          where: { id: principal.businessId },
          select: { publicSlug: true, phone: true },
        });
        if (!business.publicSlug)
          throw new McpDomainError('SLUG_REQUIRED', 'Set a public website slug before changing the CTA.');
        const [previous, site] = await Promise.all([
          prisma.websiteCallToAction.findUnique({ where: { businessId: principal.businessId } }),
          prisma.businessWebsite.findUnique({
            where: { businessId: principal.businessId },
            select: { published: true },
          }),
        ]);
        const needsPhone = values.kind === 'CALL' || values.kind === 'WHATSAPP';
        const chosenPhone = needsPhone ? phone.safeParse(values.phone ?? business.phone) : null;
        if (chosenPhone?.success === false)
          throw new McpDomainError(
            'PHONE_REQUIRED',
            'Provide a destination phone number in international format.',
          );
        const next = { kind: values.kind, label: values.label, phone: chosenPhone?.data ?? null };
        return prepareOperation({
          action,
          command: { ...next, revision: previous?.version ?? null, slug: business.publicSlug },
          preview: {
            website: siteUrlFor(business.publicSlug, getAppDomain()),
            published: site?.published ?? false,
            before: presentCta(previous),
            after: presentCta(next),
          },
          idempotencyKey: idempotency_key,
        });
      },
    },
    {
      name: 'list_website_inquiries',
      description:
        'List inbound website inquiries and booking requests. A booking request does not reserve any time.',
      scope: 'biz:website:read',
      requiredScopes: ['biz:communications:read'],
      inputSchema: schema(listInquiries),
      annotations: { readOnlyHint: true },
      handler: async ({ prisma, principal }, args) => {
        const input = listInquiries.parse(args);
        const businessId = principal.businessId;
        const cursor = input.after_id
          ? await prisma.websiteInquiry.findFirst({
              where: { id: input.after_id, businessId, ...(input.kind ? { kind: input.kind } : {}) },
              select: { createdAt: true, id: true },
            })
          : null;
        if (input.after_id && !cursor) throw new McpDomainError('NOT_FOUND', 'Inquiry cursor not found.');
        const rows = await prisma.websiteInquiry.findMany({
          where: {
            businessId,
            ...(input.kind ? { kind: input.kind } : {}),
            ...(cursor
              ? {
                  OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: input.limit + 1,
        });
        return {
          inquiries: rows.slice(0, input.limit).map((row) => ({
            id: row.id,
            kind: row.kind,
            name: row.name,
            contact: row.contact,
            message: row.message,
            service_id: row.serviceId,
            requested_date: row.requestedDate,
            source: row.source,
            campaign: row.campaign,
            received_at: row.createdAt.toISOString(),
          })),
          next_after_id: rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
        };
      },
    },
  ],
  mcpOperations: [
    {
      action,
      scopes: [...writeScopes],
      ownerOnly: true,
      execute: async (tx, principal, command) => {
        const { revision, kind, label, phone: number, slug } = ctaCommand.parse(command);
        const { businessId } = principal;
        const previous = await tx.websiteCallToAction.findUnique({ where: { businessId } });
        requireCurrent(previous?.version ?? null, revision);
        const business = await tx.business.findUnique({
          where: { id: businessId },
          select: { publicSlug: true },
        });
        requireCurrent(business?.publicSlug ?? null, slug);
        const values = { kind, label, phone: number ?? null };
        const saved = await tx.websiteCallToAction.upsert({
          where: { businessId },
          create: { businessId, ...values },
          update: { ...values, version: { increment: 1 } },
        });
        return { cta: presentCta(saved), updated_at: saved.updatedAt.toISOString() };
      },
    },
  ],
};
