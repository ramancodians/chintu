/**
 * File store: backend/data/images/<businessId>/
 *   brand.json      brand kit          logo.<ext>   optional logo (reference image)
 *   images.json     image index        images/<id>.<ext>
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IMAGE_ROOT, MAX_IMAGES_PER_BUSINESS } from './config';

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const isSafeId = (id: string) => SAFE_ID.test(id);

export const EXT_FOR: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
export const MIME_FOR: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

export interface BrandKit {
  name: string;
  tagline: string | null;
  /** Hex colors, primary first. */
  colors: string[];
  fonts: string | null;
  tone: string;
  audience: string | null;
  styleNotes: string | null;
  avoid: string | null;
  logoFile: string | null;
  updatedAt: string;
}

export interface ImageRecord {
  id: string;
  file: string;
  mimeType: string;
  prompt: string;
  purpose: string | null;
  aspectRatio: string;
  size: string;
  costUsd: number;
  createdAt: string;
}

function dirFor(businessId: string): string {
  if (!SAFE_ID.test(businessId)) throw new Error('Invalid business id');
  return path.join(IMAGE_ROOT, businessId);
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

const galleryWrites = new Map<string, Promise<void>>();

async function updateGallery<T>(businessId: string, update: () => Promise<T>): Promise<T> {
  const work = (galleryWrites.get(businessId) ?? Promise.resolve()).then(update);
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  galleryWrites.set(businessId, settled);
  try {
    return await work;
  } finally {
    if (galleryWrites.get(businessId) === settled) galleryWrites.delete(businessId);
  }
}

async function readGallery(businessId: string): Promise<ImageRecord[]> {
  try {
    return JSON.parse(await readFile(path.join(dirFor(businessId), 'images.json'), 'utf8')) as ImageRecord[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export class ImageGalleryFullError extends Error {}

export const imageStore = {
  getBrand(businessId: string) {
    return readJson<BrandKit | null>(path.join(dirFor(businessId), 'brand.json'), null);
  },
  async saveBrand(businessId: string, kit: BrandKit, logo?: { bytes: Buffer; ext: string }) {
    const dir = dirFor(businessId);
    if (logo) {
      await mkdir(dir, { recursive: true });
      kit.logoFile = `logo.${logo.ext}`;
      await writeFile(path.join(dir, kit.logoFile), logo.bytes);
    }
    await writeJson(path.join(dir, 'brand.json'), kit);
  },
  async readLogo(businessId: string, kit: BrandKit): Promise<{ bytes: Buffer; mimeType: string } | null> {
    if (!kit.logoFile || !/^logo\.(png|jpg|webp)$/.test(kit.logoFile)) return null;
    try {
      const bytes = await readFile(path.join(dirFor(businessId), kit.logoFile));
      return { bytes, mimeType: MIME_FOR[kit.logoFile.split('.')[1]!]! };
    } catch {
      return null;
    }
  },
  listImages: readGallery,
  async saveImage(businessId: string, record: ImageRecord, bytes: Buffer) {
    await updateGallery(businessId, async () => {
      const list = await readGallery(businessId);
      if (list.length >= MAX_IMAGES_PER_BUSINESS) throw new ImageGalleryFullError();
      const dir = dirFor(businessId);
      const file = path.join(dir, 'images', record.file);
      await mkdir(path.dirname(file), { recursive: true });
      try {
        await writeFile(file, bytes, { flag: 'wx' });
        await writeJson(path.join(dir, 'images.json'), [...list, record]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          await rm(file, { force: true }).catch(() => {});
        throw error;
      }
    });
  },
  async deleteImage(businessId: string, id: string): Promise<boolean> {
    return updateGallery(businessId, async () => {
      const list = await readGallery(businessId);
      const record = list.find((r) => r.id === id);
      if (!record) return false;
      const dir = dirFor(businessId);
      await writeJson(
        path.join(dir, 'images.json'),
        list.filter((r) => r.id !== id),
      );
      await rm(path.join(dir, 'images', record.file), { force: true });
      return true;
    });
  },
  async readImage(businessId: string, file: string): Promise<Buffer | null> {
    if (!/^[A-Za-z0-9_-]{1,64}\.(png|jpg|webp)$/.test(file)) return null;
    try {
      return await readFile(path.join(dirFor(businessId), 'images', file));
    } catch {
      return null;
    }
  },
};
