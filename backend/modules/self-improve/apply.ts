/**
 * Materialise, apply and revert one change. Every target is read fresh, the full before/after is stored on the
 * SelfImprovementChange row, and a revert only restores `before` when the target still equals `after` (otherwise
 * the row becomes CONFLICT and nothing is overwritten).
 *
 * Targets:
 *   SKILL                -> vault skills/SKILLS.md
 *   MEMORY               -> vault memory/people/*.md | memory/topics/*.md (MEMORY.md is daily-memory's, read-only)
 *   FAQ                  -> BusinessKnowledgeEntry (+ BusinessKnowledgeRevision, actor agent:self-improve)
 *   BUSINESS_DESCRIPTION -> Business.about
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { normalizeNotePath, type KnowledgeStore } from '../knowledge-base';
import { SELF_IMPROVE_ACTOR, SELF_IMPROVE_CONFIG as C, SELF_IMPROVE_PATHS as P } from './config';
import { isEditableMemoryPath } from './inputs';

type Db = PrismaClient | Prisma.TransactionClient;

export type Target = 'SKILL' | 'MEMORY' | 'FAQ' | 'BUSINESS_DESCRIPTION';

export interface FaqValue {
  key: string;
  kind: string;
  title: string;
  content: string;
  visibility: string;
  active: boolean;
}

/** FAQ before/after are stored as JSON strings of FaqValue (before = null when the entry did not exist). */
export const encodeFaq = (value: FaqValue | null) => (value ? JSON.stringify(value) : null);
export const decodeFaq = (text: string | null): FaqValue | null => (text ? (JSON.parse(text) as FaqValue) : null);

export interface RawChange {
  target: string;
  path?: string;
  op?: string;
  find?: string;
  text?: string;
  faq_key?: string;
  faq_title?: string;
}

export class ChangeError extends Error {}

const SKILLS_HEADER = `---\ntype: "skills"\nmanaged_by: "self-improve"\n---\n\n# Chintu skills for this business\n\nInstructions Chintu learned from real conversations. The owner can edit or revert any of them.\n`;

function editNote(current: string | null, raw: RawChange, header = ''): string {
  const text = (raw.text ?? '').trim();
  if (!text) throw new ChangeError('empty text');
  if (raw.op === 'append') {
    const base = current ?? header;
    return `${base.replace(/\s+$/, '')}\n\n${text}\n`;
  }
  if (raw.op === 'replace') {
    const find = raw.find ?? '';
    if (!current || !find) throw new ChangeError('replace needs an existing note and find text');
    const first = current.indexOf(find);
    if (first < 0 || current.indexOf(find, first + 1) >= 0) throw new ChangeError('find text must occur exactly once');
    return current.slice(0, first) + text + current.slice(first + find.length);
  }
  throw new ChangeError(`unsupported op ${raw.op}`);
}

/** Resolve a model change into { target, targetRef, before, after } against the current state. */
export async function materialise(
  db: Db,
  store: KnowledgeStore,
  businessId: string,
  raw: RawChange,
): Promise<{ target: Target; targetRef: string; before: string | null; after: string }> {
  switch (raw.target) {
    case 'skill': {
      const before = await store.read(businessId, P.skills);
      return { target: 'SKILL', targetRef: P.skills, before, after: editNote(before, raw, SKILLS_HEADER) };
    }
    case 'memory': {
      let notePath: string;
      try {
        notePath = normalizeNotePath(raw.path ?? '');
      } catch {
        throw new ChangeError('invalid memory path');
      }
      if (!isEditableMemoryPath(notePath)) throw new ChangeError('memory path not editable');
      const before = await store.read(businessId, notePath);
      return { target: 'MEMORY', targetRef: notePath, before, after: editNote(before, raw) };
    }
    case 'business_description': {
      const business = await db.business.findUnique({ where: { id: businessId }, select: { about: true } });
      const after = (raw.text ?? '').trim();
      if (!after || after.length > C.maxBusinessDescriptionChars) throw new ChangeError('description empty or too long');
      return { target: 'BUSINESS_DESCRIPTION', targetRef: 'about', before: business?.about ?? null, after };
    }
    case 'faq': {
      const key = (raw.faq_key ?? '').trim().toLowerCase();
      const title = (raw.faq_title ?? '').trim().slice(0, 160);
      const content = (raw.text ?? '').trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key) || !title || !content || content.length > C.maxFaqChars)
        throw new ChangeError('invalid faq');
      const existing = await db.businessKnowledgeEntry.findUnique({
        where: { businessId_key: { businessId, key } },
      });
      const before: FaqValue | null = existing
        ? {
            key,
            kind: existing.kind,
            title: existing.title,
            content: existing.content,
            visibility: existing.visibility,
            active: existing.active,
          }
        : null;
      // Self-improve only writes FAQ entries; price/policy/service-area kinds stay owner-authored.
      if (before && before.kind !== 'FAQ') throw new ChangeError('only FAQ-kind entries are editable');
      const after: FaqValue = { key, kind: 'FAQ', title, content, visibility: before?.visibility ?? 'SHAREABLE', active: true };
      return { target: 'FAQ', targetRef: key, before: encodeFaq(before), after: encodeFaq(after)! };
    }
    default:
      throw new ChangeError(`unknown target ${raw.target}`);
  }
}

/** Current value of a target, in the same encoding as before/after. */
export async function currentValue(db: Db, store: KnowledgeStore, businessId: string, target: string, ref: string) {
  if (target === 'SKILL' || target === 'MEMORY') return store.read(businessId, ref);
  if (target === 'BUSINESS_DESCRIPTION')
    return (await db.business.findUnique({ where: { id: businessId }, select: { about: true } }))?.about ?? null;
  const e = await db.businessKnowledgeEntry.findUnique({ where: { businessId_key: { businessId, key: ref } } });
  return e
    ? encodeFaq({ key: ref, kind: e.kind, title: e.title, content: e.content, visibility: e.visibility, active: e.active })
    : null;
}

/** Write `value` to the target. `value` null = remove (vault note deleted / FAQ deactivated / about cleared). */
export async function writeValue(
  db: Db,
  store: KnowledgeStore,
  businessId: string,
  target: string,
  ref: string,
  value: string | null,
) {
  if (target === 'SKILL' || target === 'MEMORY') {
    if (value === null) await store.delete(businessId, ref);
    else await store.write(businessId, ref, value);
    return;
  }
  if (target === 'BUSINESS_DESCRIPTION') {
    await db.business.update({ where: { id: businessId }, data: { about: value } });
    return;
  }
  const where = { businessId_key: { businessId, key: ref } };
  const previous = await db.businessKnowledgeEntry.findUnique({ where });
  const faq = decodeFaq(value);
  let entry;
  if (previous) {
    const data = faq
      ? { kind: faq.kind, title: faq.title, content: faq.content, visibility: faq.visibility, active: faq.active }
      : { active: false };
    entry = await db.businessKnowledgeEntry.update({ where, data: { ...data, version: { increment: 1 } } });
  } else {
    if (!faq) return;
    entry = await db.businessKnowledgeEntry.create({
      data: {
        businessId,
        key: ref,
        kind: faq.kind,
        title: faq.title,
        content: faq.content,
        visibility: faq.visibility,
        active: faq.active,
      },
    });
  }
  await db.businessKnowledgeRevision.create({
    data: {
      businessId,
      entryId: entry.id,
      actorId: SELF_IMPROVE_ACTOR,
      version: entry.version,
      snapshot: {
        key: entry.key,
        kind: entry.kind,
        title: entry.title,
        content: entry.content,
        visibility: entry.visibility,
        active: entry.active,
        version: entry.version,
      },
    },
  });
}
