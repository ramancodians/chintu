/**
 * MCP tools for the website module. Same content rules as the editor API (router.ts): typed,
 * length-capped fields, http(s) image URLs only, and publishing requires a claimed slug.
 * Writes are owner-only.
 */
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import {
  McpDomainError,
  requireMcpOwner,
  requireMcpScope,
  type JsonObject,
  type McpDb,
  type McpInputSchema,
  type McpOperationHandler,
  type McpPrincipal,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { UpdateWebsiteBody, emptyToNull, parseGallery, parseHours, parseServices } from './content';
import { getAppDomain, isReservedSlug, isValidSlugShape, siteUrlFor } from './tenant';

const id = z.string().min(1).max(200);

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const schemas = {
  get_website: z.object({}).strict(),
  prepare_website_update: UpdateWebsiteBody.extend({ idempotency_key: id }).strict(),
  prepare_website_slug: z
    .object({ slug: z.string().trim().toLowerCase().min(1).max(64), idempotency_key: id })
    .strict(),
};
const updateCommand = z
  .object({
    changes: UpdateWebsiteBody.strict(),
    expected_site_updated_at: z.string().nullable(),
  })
  .strict();
const slugCommand = z
  .object({ slug: z.string().min(1).max(64), expected_slug: z.string().nullable() })
  .strict();

const businessSelect = {
  id: true,
  name: true,
  publicSlug: true,
  publicLogoUrl: true,
  brandColor: true,
  about: true,
  phone: true,
  address: true,
  email: true,
} as const;

async function load(db: McpDb, businessId: string) {
  const business = await db.business.findUnique({ where: { id: businessId }, select: businessSelect });
  if (!business) throw new McpDomainError('NOT_FOUND', 'Business not found.');
  const site = await db.businessWebsite.findUnique({ where: { businessId } });
  return { business, site };
}

function snapshot({ business, site }: Awaited<ReturnType<typeof load>>) {
  const appDomain = getAppDomain();
  return {
    slug: business.publicSlug,
    url: business.publicSlug ? siteUrlFor(business.publicSlug, appDomain) : null,
    published: site?.published ?? false,
    published_at: site?.publishedAt?.toISOString() ?? null,
    headline: site?.headline ?? null,
    tagline: site?.tagline ?? null,
    services: parseServices(site?.services),
    hours: parseHours(site?.hours),
    gallery: parseGallery(site?.gallery),
    about: business.about,
    brandColor: business.brandColor,
    publicLogoUrl: business.publicLogoUrl,
    business: {
      name: business.name,
      phone: business.phone,
      address: business.address,
      email: business.email,
    },
    updated_at: site?.updatedAt.toISOString() ?? null,
  };
}

async function getWebsite(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:website:read');
  schemas.get_website.parse(args);
  return { website: snapshot(await load(ctx.prisma, ctx.principal.businessId)) };
}

function requireWrite(p: McpPrincipal) {
  requireMcpScope(p, 'biz:website:read');
  requireMcpScope(p, 'biz:website:write');
}

async function prepareUpdate(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  requireWrite(p);
  await requireMcpOwner(ctx.prisma, p);
  const { idempotency_key, ...changes } = schemas.prepare_website_update.parse(args);
  const keys = Object.keys(changes) as (keyof typeof changes)[];
  if (!keys.length) throw new McpDomainError('INVALID_ARGUMENT', 'Give at least one field to change.');
  const current = await load(ctx.prisma, p.businessId);
  if (changes.published && (!current.business.publicSlug || isReservedSlug(current.business.publicSlug)))
    throw new McpDomainError(
      'SLUG_REQUIRED',
      'Choose a web address (prepare_website_slug) before publishing.',
    );
  const before = snapshot(current) as Record<string, unknown>;
  return await ctx.prepareOperation({
    action: 'WEBSITE_UPDATE',
    idempotencyKey: idempotency_key,
    command: { changes, expected_site_updated_at: before.updated_at as string | null },
    preview: {
      action: 'update_website',
      url: before.url,
      changes: Object.fromEntries(
        keys.map((key) => [key, { before: before[key] ?? null, after: changes[key] }]),
      ),
      publishes: changes.published === true && !before.published,
      unpublishes: changes.published === false && before.published === true,
    },
  });
}

async function executeUpdate(tx: Prisma.TransactionClient, p: McpPrincipal, raw: JsonObject) {
  requireWrite(p);
  await requireMcpOwner(tx, p);
  const { changes: body, expected_site_updated_at } = updateCommand.parse(raw);
  const { business, site: existing } = await load(tx, p.businessId);
  if ((existing?.updatedAt.toISOString() ?? null) !== expected_site_updated_at)
    throw new McpDomainError('STALE_PREVIEW', 'The website changed since the preview. Prepare again.');
  if (body.published && (!business.publicSlug || isReservedSlug(business.publicSlug)))
    throw new McpDomainError('SLUG_REQUIRED', 'Choose a web address before publishing.');
  const data = {
    published: body.published,
    publishedAt: body.published && !existing?.published ? new Date() : undefined,
    headline: emptyToNull(body.headline),
    tagline: emptyToNull(body.tagline),
    services: body.services as Prisma.InputJsonValue | undefined,
    hours: body.hours as Prisma.InputJsonValue | undefined,
    gallery: body.gallery as Prisma.InputJsonValue | undefined,
  };
  await tx.businessWebsite.upsert({
    where: { businessId: p.businessId },
    create: { businessId: p.businessId, ...data },
    update: data,
  });
  const businessData = {
    about: emptyToNull(body.about),
    brandColor: emptyToNull(body.brandColor),
    publicLogoUrl: emptyToNull(body.publicLogoUrl),
  };
  if (Object.values(businessData).some((value) => value !== undefined))
    await tx.business.update({ where: { id: p.businessId }, data: businessData });
  return { website: snapshot(await load(tx, p.businessId)) };
}

async function prepareSlug(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  requireWrite(p);
  await requireMcpOwner(ctx.prisma, p);
  const { idempotency_key, slug } = schemas.prepare_website_slug.parse(args);
  if (!isValidSlugShape(slug))
    throw new McpDomainError('SLUG_INVALID', 'Use 3-16 lowercase letters, numbers or single hyphens.');
  if (isReservedSlug(slug))
    throw new McpDomainError('SLUG_RESERVED', 'That address is reserved. Try another.');
  const { business, site } = await load(ctx.prisma, p.businessId);
  if (business.publicSlug === slug)
    throw new McpDomainError('INVALID_ARGUMENT', 'That is already the address.');
  const taken = await ctx.prisma.business.findFirst({
    where: { publicSlug: slug, NOT: { id: p.businessId } },
    select: { id: true },
  });
  if (taken) throw new McpDomainError('SLUG_TAKEN', 'That address is already used by another business.');
  const appDomain = getAppDomain();
  return await ctx.prepareOperation({
    action: 'WEBSITE_SLUG_SET',
    idempotencyKey: idempotency_key,
    command: { slug, expected_slug: business.publicSlug },
    preview: {
      action: 'set_website_address',
      current_slug: business.publicSlug,
      current_url: business.publicSlug ? siteUrlFor(business.publicSlug, appDomain) : null,
      new_slug: slug,
      new_url: siteUrlFor(slug, appDomain),
      warning:
        business.publicSlug && site?.published
          ? 'The current public address stops working immediately; shared links break.'
          : null,
    },
  });
}

async function executeSlug(tx: Prisma.TransactionClient, p: McpPrincipal, raw: JsonObject) {
  requireWrite(p);
  await requireMcpOwner(tx, p);
  const { slug, expected_slug } = slugCommand.parse(raw);
  if (!isValidSlugShape(slug) || isReservedSlug(slug))
    throw new McpDomainError('SLUG_INVALID', 'That address cannot be used.');
  const { business } = await load(tx, p.businessId);
  if (business.publicSlug !== expected_slug)
    throw new McpDomainError('STALE_PREVIEW', 'The address changed since the preview. Prepare again.');
  const taken = await tx.business.findFirst({
    where: { publicSlug: slug, NOT: { id: p.businessId } },
    select: { id: true },
  });
  if (taken) throw new McpDomainError('SLUG_TAKEN', 'That address is already used by another business.');
  try {
    await tx.business.update({ where: { id: p.businessId }, data: { publicSlug: slug } });
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'P2002')
      throw new McpDomainError('SLUG_TAKEN', 'That address is already used by another business.');
    throw error;
  }
  return { slug, url: siteUrlFor(slug, getAppDomain()) };
}

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'get_website',
    description:
      'Read the business public website: address (slug/URL), published state, headline, tagline, services, hours, gallery and identity fields shown on it.',
    scope: 'biz:website:read',
    inputSchema: inputSchema(schemas.get_website),
    annotations: {
      title: 'Get website',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: getWebsite,
  },
  {
    name: 'prepare_website_update',
    description:
      'Owner only: preview changes to the public website content (headline, tagline, services, hours, gallery, about, brand colour, logo URL) and/or publish/unpublish it. Only fields you send change; lists replace the whole list. Publishing requires a web address. Nothing changes until commit.',
    scope: 'biz:website:write',
    requiredScopes: ['biz:website:read'],
    ownerOnly: true,
    inputSchema: inputSchema(schemas.prepare_website_update),
    annotations: { title: 'Prepare website update', ...writeAnnotations },
    handler: prepareUpdate,
  },
  {
    name: 'prepare_website_slug',
    description:
      'Owner only: preview claiming or changing the website address (<slug>.<domain>; 3-16 lowercase letters, digits, hyphens). Changing it breaks links to the old address. Nothing changes until commit.',
    scope: 'biz:website:write',
    requiredScopes: ['biz:website:read'],
    ownerOnly: true,
    inputSchema: inputSchema(schemas.prepare_website_slug),
    annotations: { title: 'Prepare website address', ...writeAnnotations },
    handler: prepareSlug,
  },
];

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'WEBSITE_UPDATE',
    scopes: ['biz:website:read', 'biz:website:write'],
    ownerOnly: true,
    execute: executeUpdate,
  },
  {
    action: 'WEBSITE_SLUG_SET',
    scopes: ['biz:website:read', 'biz:website:write'],
    ownerOnly: true,
    execute: executeSlug,
  },
];
