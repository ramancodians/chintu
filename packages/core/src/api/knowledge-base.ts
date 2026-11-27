import { createHttpClient } from '../http';

/** Authenticated client for `/api/knowledge-base` (backend/modules/knowledge-base). Always the caller's own business. */
const client = createHttpClient({ basePath: '/api/knowledge-base', auth: true });

export interface KnowledgeNote {
  /** Vault-relative path, e.g. "Business Profile.md". */
  path: string;
  markdown: string;
  frontmatter: Record<string, unknown>;
  /** false = an unsaved preview (no business yet). */
  stored: boolean;
}

export interface KnowledgeNoteEntry {
  path: string;
  size: number;
  updatedAt: string;
}

/**
 * `GET /api/knowledge-base/business-profile` — the business's profile note. With `placeId` (onboarding) it returns
 * the stored note when the place is the business's own, else a preview rendered from the public profile.
 */
export async function getBusinessProfileNote(placeId?: string): Promise<KnowledgeNote> {
  const { data } = await client.get<{ note: KnowledgeNote }>('/business-profile', {
    params: placeId ? { placeId } : undefined,
  });
  return data.note;
}

/** `GET /api/knowledge-base/notes` — notes in the business's vault. */
export async function listKnowledgeNotes(): Promise<KnowledgeNoteEntry[]> {
  const { data } = await client.get<{ notes: KnowledgeNoteEntry[] }>('/notes');
  return data.notes;
}

/** `GET /api/knowledge-base/note?path=` — one note. */
export async function getKnowledgeNote(path: string): Promise<KnowledgeNote> {
  const { data } = await client.get<{ note: KnowledgeNote }>('/note', { params: { path } });
  return data.note;
}

export const knowledgeBaseApi = { getBusinessProfileNote, listKnowledgeNotes, getKnowledgeNote };
