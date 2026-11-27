import { z } from 'zod';
import { McpDomainError, type McpModuleContribution, type McpToolContext } from '../mcp/contracts';
import type { Prisma } from '../../generated/prisma/client';
import { calendarDate, httpsUrl, idempotencyKey, requireCurrent, schema, text } from './shared';

export const googlePresencePath = '/api/presence/google';
export const googleBusinessHome = 'https://business.google.com/';
export const businessManageScope = 'https://www.googleapis.com/auth/business.manage';
const draftLifetime = 24 * 60 * 60 * 1_000;
const readScope = 'biz:website:read';
const writeScope = 'biz:website:write';

export function presenceOrigin() {
  const configured =
    process.env.APP_URL ?? (process.env.NODE_ENV === 'production' ? null : 'http://localhost:6173');
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
      return url.origin;
  } catch {
    // An invalid deployment URL disables the Google browser flow.
  }
  return null;
}

export function googlePresenceConfig() {
  const origin = presenceOrigin();
  const clientId = process.env.GOOGLE_BUSINESS_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_BUSINESS_CLIENT_SECRET?.trim();
  if (!origin || !clientId || !clientSecret) return null;
  return { origin, clientId, clientSecret, redirectUri: `${origin}${googlePresencePath}/callback` };
}

export const googleId = z.string().regex(/^[a-zA-Z\d_-]{1,200}$/);
const locationSelection = z.object({ location_id: googleId.optional() }).strict();
const urls = z
  .string()
  .trim()
  .max(512)
  .refine((value) => httpsUrl(value) !== null, 'Use an HTTPS URL.');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use local time in HH:MM.');
const specialHours = z
  .array(
    z.discriminatedUnion('closed', [
      z.object({ date: calendarDate, closed: z.literal(true) }).strict(),
      z
        .object({
          date: calendarDate,
          closed: z.literal(false),
          opens_at: clock,
          closes_at: z.union([clock, z.literal('24:00')]),
        })
        .strict()
        .refine(({ opens_at, closes_at }) => opens_at < closes_at, 'Closing time must follow opening time.'),
    ]),
  )
  .min(1)
  .max(100);
const locationFields = z
  .object({
    description: z.string().trim().max(750).optional(),
    website_url: urls.optional(),
    special_hours: specialHours.optional(),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0, 'Provide at least one field to update.');
const replyFields = z.object({ review_id: googleId, reply: text(4_000) }).strict();
const offerFields = z
  .object({
    title: text(58),
    start_date: calendarDate,
    end_date: calendarDate,
    terms: text(1_500).optional(),
    redeem_url: urls.optional(),
    coupon_code: text(58).optional(),
  })
  .strict()
  .refine(
    ({ start_date, end_date }) => start_date <= end_date,
    'The offer end date must be on or after the start date.',
  );
const postFields = z
  .object({
    text: text(1_500),
    language_code: z
      .string()
      .trim()
      .regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/)
      .default('en'),
    media_url: urls.optional(),
    more_info_url: urls.optional(),
    offer: offerFields.optional(),
  })
  .strict()
  .refine(
    ({ offer, more_info_url: more }) => !offer || !more,
    'Use the offer redemption URL with offer posts.',
  );

export const dailyMetric = z.enum([
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH',
  'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
  'BUSINESS_DIRECTION_REQUESTS',
  'CALL_CLICKS',
  'WEBSITE_CLICKS',
  'MESSAGING_CLICKS',
  'BUSINESS_BOOKINGS',
]);
export const performanceFields = z
  .object({
    from: calendarDate,
    to: calendarDate,
    metrics: z
      .array(dailyMetric)
      .min(1)
      .max(9)
      .default(['CALL_CLICKS', 'WEBSITE_CLICKS', 'BUSINESS_DIRECTION_REQUESTS']),
  })
  .strict()
  .refine(({ from, to }) => {
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    return days >= 0 && days <= 89;
  }, 'Use an inclusive range of at most 90 days.');

export const draftPayload = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('REVIEW_REPLY'), data: replyFields }),
  z.object({ kind: z.literal('LOCATION_UPDATE'), data: locationFields }),
  z.object({ kind: z.literal('LOCAL_POST'), data: postFields }),
]);
export type GoogleDraft = z.output<typeof draftPayload>;
type GoogleDraftInput = z.input<typeof draftPayload>;
const command = z.object({ binding: z.string().min(1), payload: draftPayload }).strict();
const draftAction = 'GOOGLE_PRESENCE_DRAFT_CREATE';

function handoff(businessId: string, pathname = '', params?: URLSearchParams) {
  const origin = presenceOrigin();
  if (!origin) return null;
  const url = new URL(`${googlePresencePath}${pathname}`, origin);
  if (params) url.search = params.toString();
  url.searchParams.set('business', businessId);
  return url.toString();
}

async function bindingFor(ctx: McpToolContext, location: string | undefined) {
  const binding = await ctx.prisma.googlePresenceBinding.findUnique({
    where: { businessId: ctx.principal.businessId },
  });
  if (location && binding && location !== binding.location)
    throw new McpDomainError('NOT_FOUND', 'That location is not paired to this Chintu business.');
  return binding;
}

async function readHandoff(
  ctx: McpToolContext,
  location?: string,
  view: 'locations' | 'reviews' | 'performance' = 'locations',
  params = new URLSearchParams(),
) {
  const binding = await bindingFor(ctx, location);
  const configured = Boolean(googlePresenceConfig());
  params.set('view', view);
  return {
    status: !configured
      ? 'integration_unavailable'
      : binding
        ? 'browser_sign_in_required'
        : 'location_pairing_required',
    paired_location_id: binding?.location ?? null,
    browser_url: configured ? handoff(ctx.principal.businessId, '', params) : null,
    google_business_profile_url: googleBusinessHome,
    instructions: configured
      ? 'Open the owner console and sign in to Google to view current data.'
      : 'Open Google Business Profile directly. This Chintu deployment cannot access the Google integration.',
  };
}

async function prepareGoogleDraft(
  ctx: McpToolContext,
  input: { location_id?: string; idempotency_key?: string },
  rawDraft: GoogleDraftInput,
) {
  const draft = draftPayload.parse(rawDraft);
  const binding = await bindingFor(ctx, input.location_id);
  const configured = Boolean(googlePresenceConfig());
  if (!binding || !configured)
    return {
      ...(await readHandoff(ctx, input.location_id)),
      status: !configured ? 'manual_draft' : 'location_pairing_required',
      draft,
      published: false,
    };
  return ctx.prepareOperation({
    action: draftAction,
    command: { binding: binding.version, payload: draft },
    preview: {
      google_location_id: binding.location,
      draft,
      result_of_commit:
        'Save a draft in Chintu. A business owner must sign in and explicitly publish it in the browser.',
    },
    idempotencyKey: input.idempotency_key,
  });
}

const writeSelection = locationSelection.extend({ idempotency_key: idempotencyKey });
const replyInput = writeSelection.extend({ reply: replyFields }).strict();
const locationInput = writeSelection.extend({ changes: locationFields }).strict();
const postInput = writeSelection.extend({ post: postFields }).strict();
const performanceInput = locationSelection.extend({ range: performanceFields }).strict();

export const googlePresence: McpModuleContribution = {
  mcpTools: [
    {
      name: 'list_google_locations',
      description:
        'Return the paired Google location identifier and the owner console link to manually sign in and view authorized listings.',
      scope: readScope,
      ownerOnly: true,
      inputSchema: schema(z.object({}).strict()),
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (ctx, args) => {
        z.object({}).strict().parse(args);
        return readHandoff(ctx);
      },
    },
    {
      name: 'list_google_reviews',
      description:
        'Open the Google owner console to view reviews for this paired location after manual sign-in. Review content stays in the browser.',
      scope: readScope,
      ownerOnly: true,
      inputSchema: schema(locationSelection),
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (ctx, args) => readHandoff(ctx, locationSelection.parse(args).location_id, 'reviews'),
    },
    {
      name: 'get_google_performance',
      description:
        'Prepare a dated Google performance view for the paired location in the manually signed-in owner console.',
      scope: readScope,
      ownerOnly: true,
      inputSchema: schema(performanceInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (ctx, args) => {
        const input = performanceInput.parse(args);
        const { from, to, metrics } = input.range;
        return readHandoff(
          ctx,
          input.location_id,
          'performance',
          new URLSearchParams({ from, to, metrics: metrics.join(',') }),
        );
      },
    },
    {
      name: 'prepare_google_review_reply',
      description:
        'Preview a Google review reply. Saving the draft requires approval. Publishing requires a separate browser confirmation.',
      scope: writeScope,
      requiredScopes: [readScope],
      ownerOnly: true,
      inputSchema: schema(replyInput),
      handler: (ctx, args) => {
        const input = replyInput.parse(args);
        return prepareGoogleDraft(ctx, input, { kind: 'REVIEW_REPLY', data: input.reply });
      },
    },
    {
      name: 'prepare_google_location_update',
      description:
        'Preview edits to Google listing description, website or dated special hours. Saving a draft never edits Google.',
      scope: writeScope,
      requiredScopes: [readScope],
      ownerOnly: true,
      inputSchema: schema(locationInput),
      handler: (ctx, args) => {
        const input = locationInput.parse(args);
        return prepareGoogleDraft(ctx, input, { kind: 'LOCATION_UPDATE', data: input.changes });
      },
    },
    {
      name: 'prepare_google_post',
      description:
        'Preview a Google Business Profile update or offer. Publish it after manual sign-in and confirmation in the owner console.',
      scope: writeScope,
      requiredScopes: [readScope],
      ownerOnly: true,
      inputSchema: schema(postInput),
      handler: (ctx, args) => {
        const input = postInput.parse(args);
        return prepareGoogleDraft(ctx, input, { kind: 'LOCAL_POST', data: input.post });
      },
    },
  ],
  mcpOperations: [
    {
      action: draftAction,
      scopes: [writeScope, readScope],
      ownerOnly: true,
      execute: async (tx, principal, stored, operationId) => {
        const { binding, payload } = command.parse(stored);
        const { businessId, subjectUserId } = principal;
        const current = await tx.googlePresenceBinding.findUnique({ where: { businessId } });
        requireCurrent(current?.version ?? null, binding);
        const expiresAt = new Date(Date.now() + draftLifetime);
        await tx.googlePresenceDraft.create({
          data: {
            id: operationId,
            businessId,
            ownerId: subjectUserId,
            binding,
            kind: payload.kind,
            payload: payload as Prisma.InputJsonObject,
            expiresAt,
          },
        });
        return {
          status: 'saved_draft',
          published: false,
          draft_id: operationId,
          expires_at: expiresAt.toISOString(),
          browser_url: handoff(businessId, '/draft', new URLSearchParams({ id: operationId })),
        };
      },
    },
  ],
};
