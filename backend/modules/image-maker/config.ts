/** image-maker configuration: Nano Banana image generation (Gemini API). Hardcoded; env is only GEMINI_API_KEY. */
import path from 'node:path';

/**
 * Gemini Nano Banana 2.1 (update to Nano Banana 2 / Gemini 3.1 Flash Image): accurate text rendering, up to 14
 * reference images, 1K/2K/4K. Paid tier only. Called through the Interactions API.
 * Source: ai.google.dev/gemini-api/docs/image-generation and /pricing (checked 2026-11-20).
 */
export const IMAGE_MODEL = 'gemini-nano-banana-2.1';
export const IMAGE_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const IMAGE_TIMEOUT_MS = 120_000;

export const ASPECT_RATIOS = [
  '1:1',
  '4:5',
  '3:4',
  '2:3',
  '9:16',
  '16:9',
  '3:2',
  '4:3',
  '5:4',
  '21:9',
] as const;
export const IMAGE_SIZES = ['1K', '2K'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];
export type ImageSize = (typeof IMAGE_SIZES)[number];

/** Paid-tier list price per output image (standard): 1K $0.0336, 2K $0.0504; input text is negligible. */
export const IMAGE_PRICE_USD: Record<ImageSize, number> = { '1K': 0.0336, '2K': 0.0504 };

export const MAX_IMAGES_PER_BUSINESS = 500;
export const MAX_LOGO_BYTES = 2_000_000;

/** Brand kit and images live on disk under backend/data/images/<businessId>/ (gitignored). */
export const IMAGE_ROOT = path.join(import.meta.dir, '../../data/images');
