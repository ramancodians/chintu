/**
 * image-maker: on-brand images with Nano Banana through OpenRouter.
 * - Every image is generated from the business's **brand kit** (name, colors, tone, …, optional logo as a reference
 *   image). Without a saved brand kit, generation is refused with BRAND_KIT_REQUIRED and the list of details to ask
 *   the user for, so MCP clients collect branding first (save_brand_kit).
 * - The image-maker agent turns a brief into one or more image prompts.
 */
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client';
import { createAiEngine, type AiRunResult, type ToolDefinition } from '../ai';
import { createOpenRouterClient, openRouterApiKey } from '../ai/openrouter-client';
import { runAccountedAi, type CreditAdmission } from '../ai-credits/integration';
import { recordAiSupplierCost } from '../ai-credits/metering';
import { AI_CREDIT_FEATURES } from '../ai-credits/pricing';
import { resolveMcpConfig } from '../mcp/config';
import type { JsonObject } from '../mcp/contracts';
import {
  ASPECT_RATIOS,
  IMAGE_MODEL,
  IMAGE_PRICE_USD,
  IMAGE_SIZES,
  IMAGE_TIMEOUT_MS,
  MAX_IMAGES_PER_BUSINESS,
  MAX_LOGO_BYTES,
  type AspectRatio,
  type ImageSize,
} from './config';
import { EXT_FOR, ImageGalleryFullError, imageStore, type BrandKit, type ImageRecord } from './store';

export class ImageMakerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'IMAGE_MAKER_ERROR',
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ImageMakerError';
  }
}

/** What MCP clients must ask the user for before the first image. */
export const BRAND_KIT_FIELDS = {
  name: 'Brand name exactly as it should appear (required)',
  colors: 'Brand colors as hex codes, primary first, e.g. ["#0F766E", "#F59E0B"] (required)',
  tone: 'Visual tone, e.g. "clean, modern, trustworthy" or "playful, bold" (required)',
  tagline: 'Short tagline, if any',
  fonts: 'Font style, e.g. "rounded sans-serif" or a font name',
  audience: 'Who the images are for, e.g. "families in Jaipur"',
  style_notes: 'Photography/illustration style, imagery to prefer',
  avoid: 'Anything to avoid (colors, imagery, words)',
  logo_base64: 'Logo image (PNG/JPEG/WebP, base64) used as a reference so it is reproduced faithfully',
} as const;

export interface BrandKitInput {
  name: string;
  colors: string[];
  tone: string;
  tagline?: string | null;
  fonts?: string | null;
  audience?: string | null;
  styleNotes?: string | null;
  avoid?: string | null;
  logoBase64?: string | null;
  logoMimeType?: string | null;
}

export interface ImageView extends ImageRecord {
  url: string;
}

interface ImageInput {
  prompt: string;
  purpose?: string;
  aspectRatio?: string;
  size?: string;
  signal?: AbortSignal;
}

interface ImageActor {
  businessId: string;
  userId: string;
  channel: 'web' | 'mcp';
  admission: CreditAdmission;
}

const imageUrl = (businessId: string, file: string) =>
  `${resolveMcpConfig().baseUrl}/api/images/${businessId}/${file}`;
const view = (businessId: string, r: ImageRecord): ImageView => ({ ...r, url: imageUrl(businessId, r.file) });

export function imageConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(openRouterApiKey(env));
}

export async function getBrandKit(businessId: string) {
  return imageStore.getBrand(businessId);
}

/** Business fields that can seed the brand kit conversation (never used without the user confirming). */
export async function brandSuggestions(prisma: PrismaClient, businessId: string) {
  const b = await prisma.business.findUnique({
    where: { id: businessId },
    select: { name: true, brandColor: true, industry: true, publicLogoUrl: true },
  });
  return b
    ? {
        name: b.name,
        colors: b.brandColor ? [b.brandColor] : [],
        industry: b.industry,
        logo_url: b.publicLogoUrl,
      }
    : null;
}

export async function saveBrandKit(businessId: string, input: BrandKitInput): Promise<BrandKit> {
  const colors = (input.colors ?? []).map((c) => c.trim()).filter(Boolean);
  if (!input.name?.trim()) throw new ImageMakerError(400, 'Brand name is required.');
  if (!colors.length || colors.some((c) => !/^#[0-9A-Fa-f]{6}$/.test(c)))
    throw new ImageMakerError(400, 'Give at least one brand color as a 6-digit hex code, e.g. #0F766E.');
  if (!input.tone?.trim()) throw new ImageMakerError(400, 'Visual tone is required.');

  let logo: { bytes: Buffer; ext: string } | undefined;
  if (input.logoBase64) {
    const ext = EXT_FOR[input.logoMimeType ?? 'image/png'];
    if (!ext) throw new ImageMakerError(400, 'Logo must be PNG, JPEG or WebP.');
    const bytes = Buffer.from(input.logoBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_LOGO_BYTES)
      throw new ImageMakerError(400, 'Logo must be under 2 MB.');
    logo = { bytes, ext };
  }
  const previous = await imageStore.getBrand(businessId);
  const kit: BrandKit = {
    name: input.name.trim().slice(0, 120),
    tagline: input.tagline?.trim().slice(0, 200) || null,
    colors: colors.slice(0, 6),
    fonts: input.fonts?.trim().slice(0, 120) || null,
    tone: input.tone.trim().slice(0, 200),
    audience: input.audience?.trim().slice(0, 200) || null,
    styleNotes: input.styleNotes?.trim().slice(0, 600) || null,
    avoid: input.avoid?.trim().slice(0, 300) || null,
    logoFile: previous?.logoFile ?? null,
    updatedAt: new Date().toISOString(),
  };
  await imageStore.saveBrand(businessId, kit, logo);
  return kit;
}

function brandBrief(kit: BrandKit, hasLogo: boolean): string {
  return [
    `Brand: ${kit.name}.`,
    kit.tagline ? `Tagline: "${kit.tagline}".` : '',
    `Brand colors: ${kit.colors.join(', ')} (primary ${kit.colors[0]}); use them prominently.`,
    `Visual tone: ${kit.tone}.`,
    kit.fonts ? `Typography: ${kit.fonts}.` : '',
    kit.audience ? `Audience: ${kit.audience}.` : '',
    kit.styleNotes ? `Style: ${kit.styleNotes}.` : '',
    kit.avoid ? `Avoid: ${kit.avoid}.` : '',
    hasLogo
      ? 'The attached image is the brand logo: reproduce it faithfully where a logo appears; do not alter it.'
      : '',
    'Any text in the image must be spelled exactly as given. Do not invent prices, phone numbers, offers or claims.',
  ]
    .filter(Boolean)
    .join(' ');
}

interface ImageProviderResponse {
  data?: { b64_json?: unknown }[];
  usage?: { cost?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown };
}

function imageMimeType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
}

const meteredInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;

export async function makeImage(businessId: string, input: ImageInput): Promise<ImageView> {
  const kit = await imageStore.getBrand(businessId);
  if (!kit)
    throw new ImageMakerError(
      409,
      'No brand kit yet. Ask the user for their branding details, then save_brand_kit.',
      'BRAND_KIT_REQUIRED',
      {
        fields: BRAND_KIT_FIELDS,
      },
    );
  const prompt = input.prompt?.trim();
  if (!prompt || prompt.length > 4_000)
    throw new ImageMakerError(400, 'Prompt is required (max 4,000 characters).');
  const aspectRatio = (input.aspectRatio ?? '1:1') as AspectRatio;
  if (!ASPECT_RATIOS.includes(aspectRatio))
    throw new ImageMakerError(400, `Aspect ratio must be one of ${ASPECT_RATIOS.join(', ')}.`);
  const size = (input.size ?? '1K') as ImageSize;
  if (!IMAGE_SIZES.includes(size))
    throw new ImageMakerError(400, `Size must be one of ${IMAGE_SIZES.join(', ')}.`);
  if ((await imageStore.listImages(businessId)).length >= MAX_IMAGES_PER_BUSINESS)
    throw new ImageMakerError(409, 'Image limit reached. Delete old images first.');
  const apiKey = openRouterApiKey();
  if (!apiKey) throw new ImageMakerError(503, 'Image generation is not configured (OPENROUTER_API_KEY).');

  const logo = await imageStore.readLogo(businessId, kit);
  const text = `${prompt}\n\n${input.purpose ? `Purpose: ${input.purpose}. ` : ''}${brandBrief(kit, Boolean(logo))}`;
  const evidence = {
    attemptKey: `image-${randomBytes(12).toString('hex')}`,
    provider: 'openrouter',
    payer: 'd10' as const,
    source: 'openrouter_images',
    model: IMAGE_MODEL,
  };
  const recordUnknownCost = () => recordAiSupplierCost({ ...evidence, status: 'unknown' });
  let response: Response;
  try {
    response = await createOpenRouterClient({ apiKey }).post(
      'images',
      {
        model: IMAGE_MODEL,
        prompt: text,
        aspect_ratio: aspectRatio,
        resolution: size,
        response_format: 'b64_json',
        ...(logo
          ? {
              input_references: [
                {
                  type: 'image_url',
                  image_url: { url: `data:${logo.mimeType};base64,${logo.bytes.toString('base64')}` },
                },
              ],
            }
          : {}),
      },
      { signal: input.signal, timeoutMs: IMAGE_TIMEOUT_MS },
    );
  } catch {
    await recordUnknownCost();
    throw new ImageMakerError(502, 'Image generation could not be confirmed.', 'IMAGE_PROVIDER_UNCERTAIN');
  }
  if (!response.ok) {
    await recordUnknownCost();
    throw new ImageMakerError(
      502,
      `Image generation failed (HTTP ${response.status}).`,
      response.status >= 500 || [408, 425].includes(response.status)
        ? 'IMAGE_PROVIDER_UNCERTAIN'
        : 'IMAGE_MAKER_ERROR',
    );
  }
  let data: ImageProviderResponse | null;
  try {
    data = (await response.json()) as ImageProviderResponse | null;
  } catch {
    await recordUnknownCost();
    throw new ImageMakerError(
      502,
      'Image generation returned an unreadable response.',
      'IMAGE_PROVIDER_UNCERTAIN',
    );
  }
  const image = Array.isArray(data?.data) ? data.data[0] : undefined;
  const bytes = typeof image?.b64_json === 'string' ? Buffer.from(image.b64_json, 'base64') : null;
  const mimeType = bytes && imageMimeType(bytes);
  const costUsd = data?.usage?.cost;
  const reportedMicros = typeof costUsd === 'number' ? Math.round(costUsd * 1_000_000) : undefined;
  const hasReportedCost = typeof costUsd === 'number' && costUsd >= 0 && meteredInteger(reportedMicros);
  if (hasReportedCost || mimeType) {
    const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = data?.usage ?? {};
    await recordAiSupplierCost({
      ...evidence,
      status: hasReportedCost ? 'reported' : 'estimated',
      currency: 'USD',
      costMicros: hasReportedCost ? reportedMicros : Math.round(IMAGE_PRICE_USD[size] * 1_000_000),
      ...(meteredInteger(inputTokens) ? { inputTokens } : {}),
      ...(meteredInteger(outputTokens) ? { outputTokens } : {}),
      ...(mimeType ? { units: 1 } : {}),
    });
  } else {
    await recordUnknownCost();
  }
  if (!bytes || !mimeType)
    throw new ImageMakerError(502, 'The model returned no supported image.');

  const id = randomBytes(12).toString('base64url');
  const record: ImageRecord = {
    id,
    file: `${id}.${EXT_FOR[mimeType]}`,
    mimeType,
    prompt,
    purpose: input.purpose?.trim().slice(0, 200) || null,
    aspectRatio,
    size,
    costUsd: hasReportedCost ? costUsd : IMAGE_PRICE_USD[size],
    createdAt: new Date().toISOString(),
  };
  try {
    await imageStore.saveImage(businessId, record, bytes);
  } catch (error) {
    if (error instanceof ImageGalleryFullError)
      throw new ImageMakerError(409, 'Image limit reached. Delete old images first.');
    throw error;
  }
  return view(businessId, record);
}

export async function listImages(businessId: string): Promise<ImageView[]> {
  return (await imageStore.listImages(businessId)).map((r) => view(businessId, r)).reverse();
}

export async function deleteImage(businessId: string, id: string): Promise<void> {
  if (!(await imageStore.deleteImage(businessId, id))) throw new ImageMakerError(404, 'Image not found.');
}

// ── the image-maker agent ───────────────────────────────────────────────────

interface ImageBatch {
  size: ImageSize;
  remainingAttempts: number;
  images: ImageView[];
  inFlight: Set<Promise<ImageView>>;
  uncertain: ImageMakerError | null;
}

function imageBatch(size: ImageSize, max: number): ImageBatch {
  return { size, remainingAttempts: max, images: [], inFlight: new Set(), uncertain: null };
}

function uncertainImage(error: unknown): error is ImageMakerError {
  return error instanceof ImageMakerError && error.code === 'IMAGE_PROVIDER_UNCERTAIN';
}

function agentTools(batch: ImageBatch): ToolDefinition<any>[] {
  return [
    {
      name: 'get_brand_kit',
      description: "Return the business's saved brand kit, or null when none is saved yet.",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async handler(ctx) {
        if (!ctx.businessId) throw new Error('No business');
        const kit = await imageStore.getBrand(ctx.businessId);
        return kit
          ? { ...kit, logoFile: Boolean(kit.logoFile) }
          : { brandKit: null, needs: BRAND_KIT_FIELDS };
      },
    },
    {
      name: 'make_image',
      description:
        'Generate one on-brand image with Nano Banana. The brand kit is applied automatically; describe only the scene, layout and any exact text.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Scene, composition and exact on-image text.' },
          purpose: {
            type: 'string',
            description: 'e.g. "Instagram post", "Google Business photo", "website hero".',
          },
          aspectRatio: { type: 'string', enum: [...ASPECT_RATIOS] },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      async handler(ctx, args) {
        if (!ctx.businessId) throw new Error('No business');
        if (batch.uncertain || batch.remainingAttempts < 1)
          throw new Error('The approved image attempts have been used.');
        batch.remainingAttempts--;
        const work = makeImage(ctx.businessId, {
          prompt: args.prompt,
          purpose: args.purpose,
          aspectRatio: args.aspectRatio,
          size: batch.size,
        });
        batch.inFlight.add(work);
        try {
          const image = await work;
          batch.images.push(image);
          return { imageId: image.id, url: image.url, aspectRatio: image.aspectRatio };
        } catch (error) {
          if (uncertainImage(error)) batch.uncertain = error;
          throw error;
        } finally {
          batch.inFlight.delete(work);
        }
      },
    },
  ];
}

export async function runImageMakerAgent(
  prisma: PrismaClient,
  input: {
    userId: string;
    businessId: string;
    brief: string;
    maxImages?: number;
    channel?: string;
    size?: ImageSize;
  },
): Promise<AiRunResult> {
  const maxImages = Math.min(Math.max(1, input.maxImages ?? 1), 4);
  return runImageBatch(prisma, input, imageBatch(input.size ?? '1K', maxImages));
}

async function runImageBatch(
  prisma: PrismaClient,
  input: { userId: string; businessId: string; brief: string; channel?: string },
  batch: ImageBatch,
): Promise<AiRunResult> {
  const maxImages = batch.remainingAttempts;
  const engine = createAiEngine({ prisma, tools: agentTools(batch), maxSteps: maxImages + 4 });
  return engine.run({
    userId: input.userId,
    businessId: input.businessId,
    channel: input.channel ?? 'image-maker',
    system: buildImageMakerPrompt(maxImages, batch.size),
    messages: [{ role: 'user', content: input.brief }],
  });
}

/** Pure prompt builder (also shown on the dev /agents page). */
export function buildImageMakerPrompt(maxImages: number, size: ImageSize): string {
  return [
    'You are image-maker, the brand designer for this business. First call get_brand_kit.',
    'If there is no brand kit, do NOT make images: reply asking the user for the missing branding details',
    `(${Object.keys(BRAND_KIT_FIELDS).join(', ')}).`,
    `Otherwise turn the brief into at most ${maxImages} ${size} image(s) with make_image: write a precise scene and layout,`,
    'put any on-image text in quotes, pick the aspect ratio for the purpose (1:1 or 4:5 social, 9:16 stories,',
    '16:9 banners). Never invent prices, offers, phone numbers or claims that are not in the brief.',
    'Finish with a short summary listing each image URL.',
  ].join(' ');
}

/** Agent-internal tools (name + description only), for the dev /agents page. */
export function describeImageMakerAgentTools() {
  return agentTools(imageBatch('1K', 1)).map(({ name, description }) => ({ name, description }));
}

const imageFeature = (size: ImageSize) =>
  size === '2K' ? AI_CREDIT_FEATURES.IMAGE_2K : AI_CREDIT_FEATURES.IMAGE_1K;
const classifyImageFailure = (error: unknown) =>
  uncertainImage(error) ? ('uncertain' as const) : ('failed' as const);

async function requireImageBrand(prisma: PrismaClient, actor: ImageActor) {
  if (await getBrandKit(actor.businessId)) return;
  throw new ImageMakerError(
    409,
    'Save the business brand kit before generating images.',
    'BRAND_KIT_REQUIRED',
    {
      fields: BRAND_KIT_FIELDS,
      ...(actor.channel === 'mcp' ? { suggestions: await brandSuggestions(prisma, actor.businessId) } : {}),
    },
  );
}

async function checkImageReadiness(prisma: PrismaClient, actor: ImageActor) {
  await requireImageBrand(prisma, actor);
  if (!imageConfigured()) throw new ImageMakerError(503, 'Image generation is unavailable.');
  return null;
}

export async function makeAccountedImage(
  prisma: PrismaClient,
  actor: ImageActor,
  { signal, ...input }: ImageInput & { size?: ImageSize },
  present: (image: ImageView) => JsonObject,
) {
  const size = input.size ?? '1K';
  return runAccountedAi(prisma, {
    businessId: actor.businessId,
    actorId: actor.userId,
    channel: actor.channel,
    admission: actor.admission,
    feature: imageFeature(size),
    requestedUnits: 1,
    request: { kind: 'single_image', ...input, size, aspectRatio: input.aspectRatio ?? '1:1' },
    classifyFailure: classifyImageFailure,
    useCached: () => checkImageReadiness(prisma, actor),
    execute: async () => {
      const image = await makeImage(actor.businessId, { ...input, size, signal });
      return {
        value: present(image),
        deliveredUnits: 1,
        resultRef: { kind: 'image_batch', ids: [image.id] },
      };
    },
  });
}

export async function runAccountedImageAgent(
  prisma: PrismaClient,
  actor: ImageActor,
  input: { brief: string; maxImages?: number; size?: ImageSize },
  present: (result: AiRunResult | null, images: ImageView[]) => JsonObject,
) {
  const size = input.size ?? '1K';
  const requestedUnits = input.maxImages ?? 1;
  return runAccountedAi(prisma, {
    businessId: actor.businessId,
    actorId: actor.userId,
    channel: actor.channel,
    admission: actor.admission,
    feature: imageFeature(size),
    requestedUnits,
    request: { kind: 'image_agent', brief: input.brief, size, requestedUnits },
    classifyFailure: classifyImageFailure,
    useCached: () => checkImageReadiness(prisma, actor),
    execute: async () => {
      const batch = imageBatch(size, requestedUnits);
      let result: AiRunResult | null = null;
      let failure: unknown;
      try {
        result = await runImageBatch(prisma, { ...actor, brief: input.brief }, batch);
      } catch (error) {
        failure = error;
      }
      await Promise.allSettled([...batch.inFlight]);
      const { images } = batch;
      if (!images.length && batch.uncertain) throw batch.uncertain;
      if (!images.length && failure) throw failure;
      const value = present(result, images);
      return {
        value:
          batch.uncertain && images.length
            ? {
                ...value,
                partial: true,
                note: 'Some image requests could not be confirmed. Only saved images count toward credits.',
              }
            : value,
        deliveredUnits: images.length,
        ...(images.length
          ? { resultRef: { kind: 'image_batch' as const, ids: images.map((image) => image.id) } }
          : {}),
      };
    },
  });
}
