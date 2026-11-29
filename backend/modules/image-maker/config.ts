/** Image maker limits. Model and provider policy live in backend/config/ai-models.ts. */
import path from 'node:path';
import { openRouterModels } from '../../config/ai-models';

export const IMAGE_MODEL = openRouterModels.image;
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

/** Output-only fallback estimate for Nano Banana 2.1 when OpenRouter omits usage.cost. */
export const IMAGE_PRICE_USD: Record<ImageSize, number> = { '1K': 0.0336, '2K': 0.0504 };

export const MAX_IMAGES_PER_BUSINESS = 500;
export const MAX_LOGO_BYTES = 2_000_000;

/** Brand kit and images live on disk under backend/data/images/<businessId>/ (gitignored). */
export const IMAGE_ROOT = path.join(import.meta.dir, '../../data/images');
