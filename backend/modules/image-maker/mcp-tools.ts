/**
 * MCP tools for image-maker (Nano Banana). Images are always on-brand: before the first image the MCP client must
 * collect the user's branding details and call `save_brand_kit`. `make_image` / `run_image_maker` answer
 * BRAND_KIT_REQUIRED (with the list of fields to ask for) until then.
 */
import { z } from 'zod';
import { creditAdmissionFields, throwMcpAiCreditFailure } from '../ai-credits/integration';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpToolDefinition,
} from '../mcp/contracts';
import { ASPECT_RATIOS, IMAGE_SIZES } from './config';
import {
  BRAND_KIT_FIELDS,
  brandSuggestions,
  getBrandKit,
  ImageMakerError,
  listImages,
  makeAccountedImage,
  runAccountedImageAgent,
  saveBrandKit,
} from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const schemas = {
  get_brand_kit: z.object({}).strict(),
  save_brand_kit: z
    .object({
      name: z.string().min(1).max(120).describe(BRAND_KIT_FIELDS.name),
      colors: z
        .array(z.string().regex(/^#[0-9A-Fa-f]{6}$/))
        .min(1)
        .max(6)
        .describe(BRAND_KIT_FIELDS.colors),
      tone: z.string().min(1).max(200).describe(BRAND_KIT_FIELDS.tone),
      tagline: z.string().max(200).optional().describe(BRAND_KIT_FIELDS.tagline),
      fonts: z.string().max(120).optional().describe(BRAND_KIT_FIELDS.fonts),
      audience: z.string().max(200).optional().describe(BRAND_KIT_FIELDS.audience),
      style_notes: z.string().max(600).optional().describe(BRAND_KIT_FIELDS.style_notes),
      avoid: z.string().max(300).optional().describe(BRAND_KIT_FIELDS.avoid),
      logo_base64: z.string().max(3_000_000).optional().describe(BRAND_KIT_FIELDS.logo_base64),
      logo_mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']).optional(),
    })
    .strict(),
  make_image: z
    .object({
      prompt: z
        .string()
        .min(3)
        .max(4_000)
        .describe('Scene, layout and exact on-image text (brand is applied automatically).'),
      purpose: z
        .string()
        .max(200)
        .optional()
        .describe('e.g. "Instagram post", "website hero", "Google Business photo".'),
      aspect_ratio: z.enum(ASPECT_RATIOS).optional(),
      size: z.enum(IMAGE_SIZES).optional(),
      ...creditAdmissionFields,
    })
    .strict(),
  run_image_maker: z
    .object({
      brief: z
        .string()
        .min(3)
        .max(4_000)
        .describe('What the images are for, e.g. "Diwali offer post: 20% off facials".'),
      max_images: z.number().int().min(1).max(4).default(1),
      size: z.enum(IMAGE_SIZES).optional().describe('Size for every image in the batch. Defaults to 1K.'),
      ...creditAdmissionFields,
    })
    .strict(),
  list_images: z.object({}).strict(),
};

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ImageMakerError)
      throw new McpDomainError(
        error.code === 'BRAND_KIT_REQUIRED'
          ? 'BRAND_KIT_REQUIRED'
          : error.status === 400
            ? 'INVALID_ARGUMENT'
            : error.status === 404
              ? 'NOT_FOUND'
              : 'UNAVAILABLE',
        error.message,
        error.details,
      );
    throwMcpAiCreditFailure(error);
  }
}

const imageOut = (i: Awaited<ReturnType<typeof listImages>>[number]) => ({
  image_id: i.id,
  url: i.url,
  prompt: i.prompt,
  purpose: i.purpose,
  aspect_ratio: i.aspectRatio,
  size: i.size,
  created_at: i.createdAt,
});

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'get_brand_kit',
    description:
      "Return the business's brand kit used for every generated image, or null plus `ask_user_for` (the branding details to collect) and `suggestions` from the business profile for the user to confirm.",
    scope: 'biz:website:read',
    inputSchema: inputSchema(schemas.get_brand_kit),
    annotations: { title: 'Get brand kit', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:website:read');
      schemas.get_brand_kit.parse(args);
      const kit = await getBrandKit(ctx.principal.businessId);
      if (kit) return { brand_kit: { ...kit, logoFile: Boolean(kit.logoFile) } };
      return {
        brand_kit: null,
        ask_user_for: BRAND_KIT_FIELDS,
        suggestions: await brandSuggestions(ctx.prisma, ctx.principal.businessId),
        next: 'Ask the user for these branding details (confirm any suggestion), then call save_brand_kit.',
      } as JsonObject;
    },
  },
  {
    name: 'save_brand_kit',
    description:
      "Save the business's branding details (name, colors, tone, optional tagline/fonts/audience/style/avoid and logo) used by image-maker. Only send details the user gave or confirmed.",
    scope: 'biz:website:write',
    inputSchema: inputSchema(schemas.save_brand_kit),
    annotations: {
      title: 'Save brand kit',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:website:write');
      const i = schemas.save_brand_kit.parse(args);
      return asDomain(async () => {
        const kit = await saveBrandKit(ctx.principal.businessId, {
          name: i.name,
          colors: i.colors,
          tone: i.tone,
          tagline: i.tagline,
          fonts: i.fonts,
          audience: i.audience,
          styleNotes: i.style_notes,
          avoid: i.avoid,
          logoBase64: i.logo_base64,
          logoMimeType: i.logo_mime_type,
        });
        return { brand_kit: { ...kit, logoFile: Boolean(kit.logoFile) } } as JsonObject;
      });
    },
  },
  {
    name: 'make_image',
    description:
      'Generate one on-brand image with Nano Banana (Gemini) and return its URL. Requires a saved brand kit. Estimate image credits and show the maximum to the user before submitting a pilot job.',
    scope: 'biz:ai:use',
    requiredScopes: ['biz:website:write'],
    inputSchema: inputSchema(schemas.make_image),
    annotations: {
      title: 'Make image',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:ai:use');
      requireMcpScope(ctx.principal, 'biz:website:write');
      const { idempotency_key, max_credits, aspect_ratio, ...input } = schemas.make_image.parse(args);
      return asDomain(() =>
        makeAccountedImage(
          ctx.prisma,
          {
            businessId: ctx.principal.businessId,
            userId: ctx.principal.subjectUserId,
            channel: 'mcp',
            admission: { idempotency_key, max_credits },
          },
          { ...input, aspectRatio: aspect_ratio },
          (image) => ({ image: imageOut(image) }),
        ),
      );
    },
  },
  {
    name: 'run_image_maker',
    description:
      'Plan and generate up to max_images on-brand images of a single size. Requires a saved brand kit. Estimate the maximum credits for this batch and confirm with the user before a pilot job.',
    scope: 'biz:ai:use',
    requiredScopes: ['biz:website:write'],
    inputSchema: inputSchema(schemas.run_image_maker),
    annotations: {
      title: 'Run image-maker',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:ai:use');
      requireMcpScope(ctx.principal, 'biz:website:write');
      const { idempotency_key, max_credits, brief, max_images, size } = schemas.run_image_maker.parse(args);
      return asDomain(() =>
        runAccountedImageAgent(
          ctx.prisma,
          {
            businessId: ctx.principal.businessId,
            userId: ctx.principal.subjectUserId,
            channel: 'mcp',
            admission: { idempotency_key, max_credits },
          },
          { brief, maxImages: max_images, size },
          (result, images) => ({
            summary:
              !result || (result.status !== 'ok' && images.length)
                ? 'The agent saved the images shown before it stopped.'
                : result.content,
            status: result?.status ?? 'partial',
            images: [
              ...images.map((image) => ({
                imageId: image.id,
                url: image.url,
                aspectRatio: image.aspectRatio,
              })),
              ...(result?.toolCalls
                .filter((call) => call.name === 'make_image' && call.status !== 'ok')
                .map((call) => ({ error: call.error })) ?? []),
            ],
          }),
        ),
      );
    },
  },
  {
    name: 'list_images',
    description: "List the business's generated images (newest first) with URLs and prompts.",
    scope: 'biz:website:read',
    inputSchema: inputSchema(schemas.list_images),
    annotations: { title: 'List images', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:website:read');
      schemas.list_images.parse(args);
      return { images: (await listImages(ctx.principal.businessId)).map(imageOut) };
    },
  },
];
