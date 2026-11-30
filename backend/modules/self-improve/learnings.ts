/**
 * The agent's own notes per business: `self-improve/LEARNINGS.md` in the vault. Read first on every run; runs append
 * what they applied/proposed and the model's observations; owner reverts, rejections and approvals are appended
 * too, so the agent stops repeating changes the owner did not want.
 */
import type { KnowledgeStore } from '../knowledge-base';
import { SELF_IMPROVE_PATHS as P } from './config';

const HEADER = `---\ntype: "self-improve-learnings"\nmanaged_by: "self-improve"\n---\n\n# Self-Improving Agent learnings\n\nWhat worked, and what the owner reverted or rejected. Read before every run.\n`;
/** Keep the file bounded: when it grows past this, the oldest entries (after the header) are dropped. */
const MAX_CHARS = 20_000;

export async function appendLearnings(store: KnowledgeStore, businessId: string, heading: string, lines: string[]) {
  if (!lines.length) return;
  const current = (await store.read(businessId, P.learnings).catch(() => null)) ?? HEADER;
  let next = `${current.replace(/\s+$/, '')}\n\n## ${heading}\n${lines.map((l) => `- ${l.replace(/\s+/g, ' ').trim()}`).join('\n')}\n`;
  if (next.length > MAX_CHARS) {
    const body = next.slice(HEADER.length);
    const sections = body.split(/\n(?=## )/);
    while (sections.length > 1 && HEADER.length + sections.join('\n').length > MAX_CHARS) sections.shift();
    next = HEADER + sections.join('\n');
  }
  await store.write(businessId, P.learnings, next);
}
