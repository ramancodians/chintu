/**
 * Per-business vault storage. One directory per business: `<root>/<businessId>/`, laid out as an Obsidian vault.
 * Everything goes through `KnowledgeStore` so production can swap the local disk for object storage or a mounted
 * volume without touching the service. Every path is validated by `normalizeNotePath` before any I/O, and the
 * filesystem store re-checks the real (symlink-resolved) path against the vault directory.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export class KnowledgeBaseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface NoteEntry {
  /** Vault-relative path with forward slashes, e.g. "Business Profile.md". */
  path: string;
  size: number;
  updatedAt: string;
}

/** Storage boundary. `businessId` must come from the server-side principal, never from a request. */
export interface KnowledgeStore {
  read(businessId: string, notePath: string): Promise<string | null>;
  write(
    businessId: string,
    notePath: string,
    content: string,
    options?: { createOnly?: boolean },
  ): Promise<void>;
  list(businessId: string): Promise<NoteEntry[]>;
  delete(businessId: string, notePath: string): Promise<boolean>;
}

export const NOTE_EXTENSIONS = ['.md', '.base'] as const;
const BUSINESS_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Letters (any script), digits, space and a few punctuation marks. No dots at segment start, no separators. */
const SEGMENT_PATTERN = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} _\-().,&'+]|\u200c|\u200d)*$/u;
const MAX_PATH = 300;
const MAX_SEGMENT = 120;
const MAX_NOTE_BYTES = 1_000_000;
const MAX_LIST = 2_000;

export function assertBusinessId(businessId: unknown): string {
  if (typeof businessId !== 'string' || !BUSINESS_ID_PATTERN.test(businessId))
    throw new KnowledgeBaseError(403, 'No business for this account.');
  return businessId;
}

/**
 * Validate a vault-relative note path and return it normalised ("a/b.md"). Refuses absolute paths, drive letters,
 * backslashes, `.`/`..` and hidden segments, control characters and any extension other than .md / .base.
 */
export function normalizeNotePath(input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > MAX_PATH)
    throw new KnowledgeBaseError(400, 'Invalid note path.');
  if (input.includes('\\') || input.includes('\0') || input.startsWith('/') || /^[A-Za-z]:/.test(input))
    throw new KnowledgeBaseError(400, 'Invalid note path.');
  const segments = input.split('/');
  for (const segment of segments) {
    const name = segment.normalize('NFC');
    if (!name || name.length > MAX_SEGMENT || name === '.' || name === '..' || !SEGMENT_PATTERN.test(name))
      throw new KnowledgeBaseError(400, 'Invalid note path.');
  }
  const ext = path.posix.extname(input).toLowerCase();
  if (!(NOTE_EXTENSIONS as readonly string[]).includes(ext))
    throw new KnowledgeBaseError(400, 'Only .md and .base notes are allowed.');
  return segments.map((s) => s.normalize('NFC')).join('/');
}

const isInside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const isMissing = (error: unknown) =>
  !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Local-disk store. Production must put `root` on a persistent, backed-up volume. */
export class FsKnowledgeStore implements KnowledgeStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Real path of the business vault, created on first use. */
  private async vaultDir(businessId: string, create: boolean): Promise<string | null> {
    const id = assertBusinessId(businessId);
    const dir = path.join(this.root, id);
    if (create) await fs.mkdir(dir, { recursive: true });
    try {
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new KnowledgeBaseError(500, 'Knowledge base is unavailable.');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    return fs.realpath(dir);
  }

  /** Resolve `notePath` inside the vault; the real path of its existing parts must stay inside the vault. */
  private async resolve(businessId: string, notePath: string, create: boolean) {
    const rel = normalizeNotePath(notePath);
    const vault = await this.vaultDir(businessId, create);
    if (!vault) return null;
    const target = path.resolve(vault, ...rel.split('/'));
    if (!isInside(vault, target) || target === vault) throw new KnowledgeBaseError(400, 'Invalid note path.');
    const parent = path.dirname(target);
    if (create) {
      let cursor = vault;
      for (const segment of rel.split('/').slice(0, -1)) {
        cursor = path.join(cursor, segment);
        try {
          await fs.mkdir(cursor);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const entry = await fs.lstat(cursor);
        if (!entry.isDirectory()) throw new KnowledgeBaseError(400, 'Invalid note path.');
      }
    }
    let realParent: string;
    try {
      realParent = await fs.realpath(parent);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (!isInside(vault, realParent) || (create && realParent !== parent))
      throw new KnowledgeBaseError(400, 'Invalid note path.');
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new KnowledgeBaseError(400, 'Invalid note path.');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return path.join(realParent, path.basename(target));
  }

  async read(businessId: string, notePath: string): Promise<string | null> {
    const file = await this.resolve(businessId, notePath, false);
    if (!file) return null;
    try {
      const stat = await fs.stat(file);
      if (stat.size > MAX_NOTE_BYTES) throw new KnowledgeBaseError(413, 'Note is too large.');
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async write(
    businessId: string,
    notePath: string,
    content: string,
    { createOnly = false }: { createOnly?: boolean } = {},
  ): Promise<void> {
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES)
      throw new KnowledgeBaseError(413, 'Note is too large.');
    const file = await this.resolve(businessId, notePath, true);
    if (!file) throw new KnowledgeBaseError(500, 'Knowledge base is unavailable.');
    // Write to a temp file in the same directory, then rename: readers never see a half-written note.
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
      if (createOnly) await fs.link(temp, file);
      else await fs.rename(temp, file);
    } catch (error) {
      if (createOnly && (error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new KnowledgeBaseError(409, 'This note already exists. Reload it before saving.');
      throw error;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async list(businessId: string): Promise<NoteEntry[]> {
    const vault = await this.vaultDir(businessId, false);
    if (!vault) return [];
    const out: NoteEntry[] = [];
    const walk = async (dir: string, prefix: string) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (out.length >= MAX_LIST || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, rel);
        else if (
          entry.isFile() &&
          (NOTE_EXTENSIONS as readonly string[]).includes(path.extname(entry.name).toLowerCase())
        ) {
          const stat = await fs.stat(full);
          out.push({ path: rel, size: stat.size, updatedAt: stat.mtime.toISOString() });
        }
      }
    };
    await walk(vault, '');
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async delete(businessId: string, notePath: string): Promise<boolean> {
    const file = await this.resolve(businessId, notePath, false);
    if (!file) return false;
    try {
      await fs.unlink(file);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
}
