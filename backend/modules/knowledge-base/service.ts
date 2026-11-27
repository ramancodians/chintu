/**
 * Knowledge base: a per-business, Obsidian-compatible vault of Markdown notes.
 * The only writer today is server-side generation (`syncBusinessProfile`), fed by the business-profiler.
 * Tenancy: every method takes a businessId that the caller resolved from the authenticated principal.
 */
import path from 'node:path';
import type { PrismaClient } from '../../lib/prisma';
import type { BusinessProfileView } from '../business-profiler';
import { KNOWLEDGE_BASE_PATH, knowledgeBaseFile } from './bases';
import { DateValue, parseNote } from './frontmatter';
import { FsKnowledgeStore, KnowledgeBaseError, normalizeNotePath, type KnowledgeStore } from './storage';
import {
  BUSINESS_PROFILE_PATH,
  GENERATED_END,
  NOTE_TYPES,
  renderBusinessProfile,
  templateFile,
  templatePath,
} from './templates';

/** Reads profiler results (the business-profiler service satisfies this). */
export interface ProfileSource {
  get(placeId: string): Promise<BusinessProfileView | null>;
}

export interface NoteView {
  path: string;
  markdown: string;
  frontmatter: Record<string, unknown>;
  /** false = rendered on the fly for a business that does not exist yet (nothing was written). */
  stored: boolean;
}

/** KNOWLEDGE_BASE_ROOT, else backend/data/knowledge (gitignored). */
export function knowledgeBaseRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.KNOWLEDGE_BASE_ROOT?.trim() || path.join(import.meta.dir, '../../data/knowledge');
}

export class KnowledgeBaseService {
  constructor(
    private prisma: PrismaClient,
    private profiles: ProfileSource,
    readonly store: KnowledgeStore = new FsKnowledgeStore(knowledgeBaseRoot()),
  ) {}

  /** The business a signed-in user acts for (their primary business), or null before onboarding. */
  async businessIdForUser(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    return user?.businessId ?? null;
  }

  /** Write the `.base` file and type templates when missing (never overwrites the user's edits). */
  async ensureScaffold(businessId: string): Promise<void> {
    const files: Array<[string, string]> = [
      [KNOWLEDGE_BASE_PATH, knowledgeBaseFile()],
      ...NOTE_TYPES.map((t): [string, string] => [templatePath(t), templateFile(t)]),
    ];
    for (const [notePath, content] of files)
      if ((await this.store.read(businessId, notePath)) === null)
        await this.store.write(businessId, notePath, content);
  }

  /**
   * (Re)generate `Business Profile.md` from the profile of the business's own Google place. Idempotent: the file is
   * only rewritten when its content changes; `created` and everything after the generated marker are kept.
   * Returns false when there is nothing to write yet (no place, or the profile is not DONE).
   */
  async syncBusinessProfile(businessId: string): Promise<boolean> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, placeId: true },
    });
    if (!business) return false;
    await this.ensureScaffold(business.id);
    if (!business.placeId) return false;
    const profile = await this.profiles.get(business.placeId);
    if (!profile || profile.status !== 'DONE') return false;

    const existing = await this.store.read(business.id, BUSINESS_PROFILE_PATH);
    const markdown = this.render(profile, business.id, existing);
    if (markdown !== existing) await this.store.write(business.id, BUSINESS_PROFILE_PATH, markdown);
    return true;
  }

  private render(profile: BusinessProfileView, businessId: string | null, existing: string | null) {
    let created: DateValue | null = null;
    let userSection: string | null = null;
    if (existing) {
      const value = parseNote(existing).frontmatter.created;
      const date =
        value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === 'string' ? value : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) created = new DateValue(date);
      const marker = existing.indexOf(GENERATED_END);
      if (marker >= 0) userSection = existing.slice(marker + GENERATED_END.length);
    }
    return renderBusinessProfile({ profile, businessId, created, userSection });
  }

  /** The business's stored profile note, or null when it has not been generated. */
  async getBusinessProfileNote(businessId: string): Promise<NoteView | null> {
    return this.getNote(businessId, BUSINESS_PROFILE_PATH);
  }

  /**
   * Profile note for a place the caller is looking at (onboarding). If it is their own business's place the stored
   * note is synced and returned; otherwise the note is rendered without being written (the profile is public data
   * and there may be no business yet).
   */
  async businessProfileForPlace(userId: string, placeId: string): Promise<NoteView | null> {
    const businessId = await this.businessIdForUser(userId);
    if (businessId) {
      const business = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { placeId: true },
      });
      if (business?.placeId === placeId && (await this.syncBusinessProfile(businessId)))
        return this.getBusinessProfileNote(businessId);
    }
    const profile = await this.profiles.get(placeId);
    if (!profile || profile.status !== 'DONE') return null;
    const markdown = this.render(profile, null, null);
    return {
      path: BUSINESS_PROFILE_PATH,
      markdown,
      frontmatter: parseNote(markdown).frontmatter,
      stored: false,
    };
  }

  async listNotes(businessId: string) {
    return this.store.list(businessId);
  }

  async getNote(businessId: string, notePath: unknown): Promise<NoteView | null> {
    const normalized = normalizeNotePath(notePath);
    const markdown = await this.store.read(businessId, normalized);
    if (markdown === null) return null;
    const frontmatter = normalized.endsWith('.md') ? parseNote(markdown).frontmatter : {};
    return { path: normalized, markdown, frontmatter, stored: true };
  }
}

export { KnowledgeBaseError };

const instances = new WeakMap<PrismaClient, KnowledgeBaseService>();
/** One shared service per Prisma client (REST and MCP use the same store). Call `configureKnowledgeBase` first. */
export function getKnowledgeBase(prisma: PrismaClient): KnowledgeBaseService {
  const service = instances.get(prisma);
  if (!service) throw new Error('Knowledge base is not configured.');
  return service;
}

export function configureKnowledgeBase(
  prisma: PrismaClient,
  profiles: ProfileSource,
  store?: KnowledgeStore,
): KnowledgeBaseService {
  const service = new KnowledgeBaseService(prisma, profiles, store);
  instances.set(prisma, service);
  return service;
}
