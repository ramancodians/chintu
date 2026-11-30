/**
 * Memory notes inside the business's knowledge-base vault (KnowledgeStore, so the path guards and atomic writes of
 * modules/knowledge-base apply):
 *   memory/MEMORY.md               index + "What to know now" (rebuilt from the notes on every run)
 *   memory/daily/YYYY-MM-DD.md     the day's organised summary (overwritten on re-run)
 *   memory/people/<name>.md        one note per customer/contact, one `<!-- day:… -->` block per day
 *   memory/topics/<topic>.md       one note per topic, same day blocks
 * Re-running a date replaces that date's daily note and day blocks (and removes blocks for people/topics that no
 * longer appear), so a (business, date) run is idempotent.
 */
import { DateValue, emitFrontmatter, parseNote } from '../knowledge-base/frontmatter';
import type { KnowledgeStore } from '../knowledge-base';
import { DAILY_MEMORY_CONFIG as CFG, memoryPaths } from './config';
import type { DayActivity } from './collect';
import type { DaySummary } from './summarise';

export type MemoryStore = Pick<KnowledgeStore, 'read' | 'write' | 'list' | 'delete'>;

const PREFIX = `${CFG.folder}/`;
const DAILY_DIR = `${CFG.folder}/daily/`;
const PEOPLE_DIR = `${CFG.folder}/people/`;
const TOPICS_DIR = `${CFG.folder}/topics/`;

/** A vault-safe file name (matches knowledge-base `normalizeNotePath` segment rules). */
export function slugify(name: string, fallback = 'Untitled'): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N} _\-().,&'+]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .slice(0, 80)
    .replace(/[\s.]+$/u, '');
  return cleaned || fallback;
}

const bullets = (items: string[], empty = '_None._') => (items.length ? items.map((i) => `- ${i}`).join('\n') : empty);
const firstSentence = (text: string) => {
  const m = /^(.{1,220}?[.!?])(\s|$)/.exec(text.trim());
  return (m ? m[1]! : text.trim().slice(0, 220)).replace(/[\r\n]+/g, ' ');
};
const noteName = (path: string) => path.split('/').pop()!.replace(/\.md$/, '');
const wikilink = (path: string, label?: string) => `[[${path.replace(/\.md$/, '')}${label ? `|${label}` : ''}]]`;

// ── day blocks ───────────────────────────────────────────────────────────────

const BLOCK_RE = /<!-- day:(\d{4}-\d{2}-\d{2}) -->\n([\s\S]*?)<!-- \/day -->\n?/g;

function splitBlocks(body: string): { head: string; blocks: Map<string, string> } {
  const blocks = new Map<string, string>();
  for (const m of body.matchAll(BLOCK_RE)) blocks.set(m[1]!, m[2]!);
  const first = body.search(/<!-- day:\d{4}-\d{2}-\d{2} -->/);
  return { head: (first >= 0 ? body.slice(0, first) : body).trimEnd(), blocks };
}

function renderEntityNote(
  kind: 'person' | 'topic',
  title: string,
  phone: string | null,
  head: string,
  blocks: Map<string, string>,
): string {
  const dates = [...blocks.keys()].sort().reverse();
  const fm = emitFrontmatter([
    ['type', kind === 'person' ? 'memory-person' : 'memory-topic'],
    ['name', title],
    ...(kind === 'person' ? [['phone', phone ?? ''] as [string, string]] : []),
    ['first_seen', new DateValue(dates[dates.length - 1]!)],
    ['last_seen', new DateValue(dates[0]!)],
    ['days', dates.length],
    ['tags', ['chintu-memory', kind]],
  ]);
  const body = dates.map((d) => `<!-- day:${d} -->\n${blocks.get(d)!.trimEnd()}\n<!-- /day -->`).join('\n\n');
  return `${fm}\n${head || `# ${title}`}\n\n${body}\n`;
}

async function readNote(store: MemoryStore, businessId: string, path: string) {
  const raw = await store.read(businessId, path);
  return raw === null ? null : { raw, ...parseNote(raw) };
}

// ── write one day ────────────────────────────────────────────────────────────

export async function writeDay(
  store: MemoryStore,
  businessId: string,
  activity: DayActivity,
  summary: DaySummary,
): Promise<{ daily: string; people: number; topics: number }> {
  const date = activity.date;
  const entries = (await store.list(businessId)).map((e) => e.path).filter((p) => p.startsWith(PREFIX));

  // People: match an existing note by phone first so a renamed contact keeps one note.
  const byPhone = new Map<string, string>();
  for (const path of entries.filter((p) => p.startsWith(PEOPLE_DIR))) {
    const note = await readNote(store, businessId, path);
    const phone = typeof note?.frontmatter.phone === 'string' ? note.frontmatter.phone : '';
    if (phone) byPhone.set(phone, path);
  }
  const touched = new Set<string>();
  const upsert = async (kind: 'person' | 'topic', path: string, title: string, phone: string | null, lines: string[]) => {
    const existing = await readNote(store, businessId, path);
    const { head, blocks } = splitBlocks(existing?.body ?? '');
    const prev = touched.has(path) ? (blocks.get(date) ?? '').replace(/^## .*\n/, '') : '';
    blocks.set(date, `## ${wikilink(memoryPaths.daily(date), date)}\n${prev}${bullets(lines)}\n`);
    const name = typeof existing?.frontmatter.name === 'string' ? existing.frontmatter.name : title;
    await store.write(businessId, path, renderEntityNote(kind, name, phone, head, blocks));
    touched.add(path);
  };

  const personLinks: string[] = [];
  for (const p of summary.people) {
    const phone = p.phone?.trim() || null;
    const path = (phone && byPhone.get(phone)) || memoryPaths.person(slugify(p.name, phone ? `Contact ${phone.replace(/\D/g, '').slice(-4)}` : 'Contact'));
    if (phone) byPhone.set(phone, path);
    await upsert('person', path, p.name, phone, p.notes.length ? p.notes : ['Talked to the business.']);
    personLinks.push(wikilink(path, p.name));
  }
  const topicLinks: string[] = [];
  for (const t of summary.topics) {
    const path = memoryPaths.topic(slugify(t.name, 'General'));
    await upsert('topic', path, t.name, null, t.notes);
    topicLinks.push(wikilink(path, t.name));
  }

  // Idempotency: drop this date's block from people/topics that no longer appear in the re-run.
  for (const path of entries.filter((p) => (p.startsWith(PEOPLE_DIR) || p.startsWith(TOPICS_DIR)) && !touched.has(p))) {
    const note = await readNote(store, businessId, path);
    if (!note || !note.body.includes(`<!-- day:${date} -->`)) continue;
    const { head, blocks } = splitBlocks(note.body);
    blocks.delete(date);
    if (!blocks.size) await store.delete(businessId, path);
    else {
      const kind = path.startsWith(PEOPLE_DIR) ? 'person' : 'topic';
      const phone = typeof note.frontmatter.phone === 'string' ? note.frontmatter.phone : null;
      const name = typeof note.frontmatter.name === 'string' ? note.frontmatter.name : noteName(path);
      await store.write(businessId, path, renderEntityNote(kind, name, phone, head, blocks));
    }
  }

  const daily = memoryPaths.daily(date);
  const fm = emitFrontmatter([
    ['type', 'memory-daily'],
    ['date', new DateValue(date)],
    ['business_id', businessId],
    ['headline', firstSentence(summary.summary || 'No summary.')],
    ['conversations', activity.counts.conversations],
    ['messages', activity.counts.messages],
    ['calls', activity.counts.calls],
    ['open_items', summary.follow_ups],
    ['people', summary.people.map((p) => p.name)],
    ['topics', summary.topics.map((t) => t.name)],
    ['model', summary.model],
    ['fallback', summary.fallback],
    ['generated_at', new Date().toISOString()],
    ['tags', ['chintu-memory', 'daily']],
  ]);
  const body = [
    `# ${date} — conversations`,
    '',
    summary.summary || '_No summary._',
    '',
    `**Activity:** ${activity.counts.messages} messages in ${activity.counts.conversations} conversations, ${activity.counts.calls} calls.`,
    '',
    '## Follow-ups and open items',
    bullets(summary.follow_ups),
    '',
    '## Requests',
    bullets(summary.requests),
    '',
    '## Complaints',
    bullets(summary.complaints),
    '',
    '## Decisions',
    bullets(summary.decisions),
    '',
    '## People',
    bullets(personLinks),
    '',
    '## Topics',
    bullets(
      summary.topics.map((t, i) => `${topicLinks[i]}${t.notes.length ? `: ${t.notes.slice(0, 3).join('; ')}` : ''}`),
    ),
    '',
  ].join('\n');
  await store.write(businessId, daily, `${fm}\n${body}`);
  await rebuildIndex(store, businessId);
  return { daily, people: summary.people.length, topics: summary.topics.length };
}

// ── MEMORY.md ────────────────────────────────────────────────────────────────

const dateOf = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v : '');
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export async function rebuildIndex(store: MemoryStore, businessId: string): Promise<string> {
  const entries = (await store.list(businessId)).map((e) => e.path);
  const dailies = entries.filter((p) => p.startsWith(DAILY_DIR)).sort().reverse();
  const readMeta = async (paths: string[]) =>
    (
      await Promise.all(
        paths.map(async (path) => ({ path, fm: (await readNote(store, businessId, path))?.frontmatter ?? {} })),
      )
    ).filter((n) => n.fm);

  const daily = await readMeta(dailies.slice(0, CFG.indexDays));
  const lookbackFrom = new Date(Date.now() - CFG.openItemsLookbackDays * 86_400_000).toISOString().slice(0, 10);
  const open = daily
    .filter((d) => dateOf(d.fm.date) >= lookbackFrom)
    .flatMap((d) => strList(d.fm.open_items).map((item) => `${item} (${dateOf(d.fm.date)})`));

  const byLastSeen = (a: { fm: Record<string, unknown> }, b: { fm: Record<string, unknown> }) =>
    dateOf(b.fm.last_seen).localeCompare(dateOf(a.fm.last_seen));
  const people = (await readMeta(entries.filter((p) => p.startsWith(PEOPLE_DIR)).slice(0, 500))).sort(byLastSeen);
  const topics = (await readMeta(entries.filter((p) => p.startsWith(TOPICS_DIR)).slice(0, 500))).sort(byLastSeen);
  const recurring = people.filter((p) => Number(p.fm.days) >= 2);
  const label = (n: { path: string; fm: Record<string, unknown> }) =>
    typeof n.fm.name === 'string' ? n.fm.name : noteName(n.path);
  const entityLine = (n: { path: string; fm: Record<string, unknown> }) =>
    `- ${wikilink(n.path, label(n))} — last ${dateOf(n.fm.last_seen)}, ${Number(n.fm.days) || 1} day(s)`;

  const fm = emitFrontmatter([
    ['type', 'memory-index'],
    ['business_id', businessId],
    ['updated', new DateValue(new Date().toISOString().slice(0, 10))],
    ['days_covered', dailies.length],
    ['tags', ['chintu-memory']],
  ]);
  const body = [
    '# Conversation memory',
    '',
    'Organised nightly from WhatsApp, SMS, web chat and calls. Read this before searching raw messages.',
    '',
    '## What to know now',
    '',
    `### Open follow-ups (last ${CFG.openItemsLookbackDays} days)`,
    bullets(open.slice(0, 25)),
    '',
    '### Recurring customers',
    bullets(recurring.slice(0, 15).map((p) => `${wikilink(p.path, label(p))} (${Number(p.fm.days)} days, last ${dateOf(p.fm.last_seen)})`)),
    '',
    '## Days',
    bullets(daily.map((d) => `${wikilink(d.path, dateOf(d.fm.date))} — ${typeof d.fm.headline === 'string' ? d.fm.headline : ''}`)),
    '',
    '## People',
    people.length ? people.slice(0, CFG.indexPeople).map(entityLine).join('\n') : '_None._',
    '',
    '## Topics',
    topics.length ? topics.slice(0, CFG.indexTopics).map(entityLine).join('\n') : '_None._',
    '',
  ].join('\n');
  const content = `${fm}\n${body}`;
  await store.write(businessId, memoryPaths.index, content);
  return content;
}

// ── read back ────────────────────────────────────────────────────────────────

/** MEMORY.md body (no frontmatter), capped, for the Assistant's system prompt. Null when there is no memory yet. */
export async function memoryExcerpt(store: MemoryStore, businessId: string, maxChars = CFG.promptExcerptChars) {
  const raw = await store.read(businessId, memoryPaths.index).catch(() => null);
  if (!raw) return null;
  const body = parseNote(raw).body.trim();
  return body.length > maxChars ? `${body.slice(0, maxChars)}\n…(truncated; call memory_recall for more)` : body;
}

export interface RecallResult {
  index: string | null;
  notes: Array<{ path: string; content: string; truncated: boolean }>;
  hint?: string;
}

export async function recallMemory(
  store: MemoryStore,
  businessId: string,
  input: { query?: string; date?: string },
): Promise<RecallResult> {
  const indexRaw = await store.read(businessId, memoryPaths.index);
  if (!indexRaw)
    return { index: null, notes: [], hint: 'No conversation memory yet. It is built nightly at 03:00 IST from the previous day.' };
  const entries = (await store.list(businessId)).map((e) => e.path).filter((p) => p.startsWith(PREFIX) && p !== memoryPaths.index);
  const picked: string[] = [];
  if (input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) && entries.includes(memoryPaths.daily(input.date)))
    picked.push(memoryPaths.daily(input.date));

  const terms = (input.query ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}+]+/u)
    .filter((t) => t.length >= 3);
  if (terms.length) {
    const scored: Array<{ path: string; score: number }> = [];
    for (const path of entries) {
      const raw = (await store.read(businessId, path)) ?? '';
      const name = path.toLowerCase();
      const text = raw.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (name.includes(t)) score += 5;
        score += Math.min(5, text.split(t).length - 1);
      }
      if (score) scored.push({ path, score });
    }
    scored.sort((a, b) => b.score - a.score || b.path.localeCompare(a.path));
    for (const s of scored) if (!picked.includes(s.path)) picked.push(s.path);
  }
  if (!picked.length) picked.push(...entries.filter((p) => p.startsWith(DAILY_DIR)).sort().reverse().slice(0, 2));

  const notes = [];
  for (const path of picked.slice(0, CFG.recallMaxNotes)) {
    const raw = (await store.read(businessId, path)) ?? '';
    notes.push({ path, content: raw.slice(0, CFG.recallNoteChars), truncated: raw.length > CFG.recallNoteChars });
  }
  return { index: parseNote(indexRaw).body.trim(), notes };
}
