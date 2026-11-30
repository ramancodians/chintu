/**
 * Builds the evidence bundle for one business. Every item gets a `source_id` the model must cite; the same ids are
 * used by `verifyEvidence` to check quotes. Everything is bounded (counts, chars, and a total token estimate), so
 * the Opus input never exceeds SELF_IMPROVE_CONFIG.maxInputTokensPerBusiness.
 *
 * Works whether or not the daily-memory vault files exist yet (they are optional inputs).
 */
import type { PrismaClient } from '../../generated/prisma/client';
import type { KnowledgeStore } from '../knowledge-base';
import { SELF_IMPROVE_CONFIG as C, SELF_IMPROVE_PATHS as P, SELF_IMPROVE_THREAD_PREFIX } from './config';

export interface SourceItem {
  id: string;
  /** customer_message | team_message | ai_message | memory | business | guardrail | call | faq | skills */
  kind: string;
  label: string;
  text: string;
}

export interface FaqEntry {
  key: string;
  kind: string;
  title: string;
  content: string;
  visibility: string;
  version: number;
}

export interface Bundle {
  business: { id: string; name: string; industry: string; about: string | null; ownerUserId: string };
  skills: string | null;
  learnings: string | null;
  /** Editable memory notes (path -> content). */
  memoryNotes: Map<string, string>;
  faq: FaqEntry[];
  sources: SourceItem[];
  signals: string[];
  /** Nothing new to learn from (skip the Opus call). */
  empty: boolean;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}...` : text);
const approxTokens = (text: string) => Math.ceil(text.length / 4);

const UNANSWERED =
  /(i don'?t know|i do not know|not sure|i('m| am) not able|i can'?t (help|answer|find)|unable to|no information|let me (check|ask)|someone will (call|get back)|पता नहीं|मालूम नहीं|जानकारी नहीं)/i;
const COMPLAINT =
  /(complain|worst|bad service|rude|angry|disappointed|not happy|refund|cheat|fraud|never again|late again|शिकायत|बेकार|गुस्सा)/i;

async function readOptional(store: KnowledgeStore, businessId: string, notePath: string) {
  return store.read(businessId, notePath).catch(() => null);
}

export async function loadVaultTargets(store: KnowledgeStore, businessId: string) {
  const [skills, learnings] = await Promise.all([
    readOptional(store, businessId, P.skills),
    readOptional(store, businessId, P.learnings),
  ]);
  const paths = (await store.list(businessId).catch(() => [])).map((e) => e.path);
  const memoryPaths = paths
    .filter((p) => p.endsWith('.md') && isEditableMemoryPath(p))
    .sort((a, b) => (a === P.memoryIndex ? -1 : b === P.memoryIndex ? 1 : a.localeCompare(b)))
    .slice(0, C.maxMemoryNotes);
  const dailyPaths = paths
    .filter((p) => p.startsWith(P.memoryDaily) && p.endsWith('.md'))
    .sort()
    .slice(-2);
  const memoryNotes = new Map<string, string>();
  for (const p of memoryPaths) {
    const text = await readOptional(store, businessId, p);
    if (text !== null) memoryNotes.set(p, text);
  }
  const daily = new Map<string, string>();
  for (const p of dailyPaths) {
    const text = await readOptional(store, businessId, p);
    if (text !== null) daily.set(p, text);
  }
  return { skills, learnings, memoryNotes, daily };
}

/** Editable: memory/people/*.md, memory/topics/*.md. MEMORY.md (rebuilt nightly by daily-memory) and daily files are read-only. */
export function isEditableMemoryPath(notePath: string) {
  return (
    notePath.endsWith('.md') &&
    P.memoryEditable.some((prefix) => notePath === prefix || (prefix.endsWith('/') && notePath.startsWith(prefix)))
  );
}

export async function buildBundle(
  prisma: PrismaClient,
  store: KnowledgeStore,
  businessId: string,
  now = new Date(),
): Promise<Bundle | null> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { id: true, name: true, industry: true, about: true, userId: true },
  });
  if (!business) return null;
  const since = new Date(now.getTime() - C.activityWindowHours * 3_600_000);
  const sources: SourceItem[] = [];
  const signals: string[] = [];

  const { skills, learnings, memoryNotes, daily } = await loadVaultTargets(store, businessId);

  // Business facts (a business-side source for answers).
  const services = await prisma.service.findMany({
    where: { businessId, active: true },
    select: { name: true, description: true },
    orderBy: { sortOrder: 'asc' },
    take: 40,
  });
  sources.push({
    id: 'business:profile',
    kind: 'business',
    label: 'Business profile (database)',
    text: [
      `Name: ${business.name}`,
      `Industry: ${business.industry}`,
      `About: ${business.about ?? '(empty)'}`,
      services.length
        ? `Services: ${services.map((s) => s.name + (s.description ? ` (${s.description})` : '')).join('; ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
  });

  for (const [notePath, text] of daily)
    sources.push({ id: `memory:${notePath}`, kind: 'memory', label: `Daily memory ${notePath}`, text: clip(text, C.maxNoteChars) });
  for (const [notePath, text] of memoryNotes)
    sources.push({ id: `memory:${notePath}`, kind: 'memory', label: `Memory ${notePath}`, text: clip(text, C.maxNoteChars) });

  // Conversations in the window (self-improve notes excluded).
  const messages = await prisma.message.findMany({
    where: {
      createdAt: { gte: since },
      conversation: { businessId, NOT: { contactPhone: { startsWith: SELF_IMPROVE_THREAD_PREFIX } } },
    },
    select: {
      id: true,
      author: true,
      body: true,
      createdAt: true,
      conversationId: true,
      conversation: { select: { channel: true, contactName: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: C.maxMessages,
  });
  messages.reverse();
  const lastAuthor = new Map<string, string>();
  let unanswered = 0;
  let complaints = 0;
  let escalations = 0;
  let customerMessages = 0;
  let teamMessages = 0;
  for (const m of messages) {
    const kind = m.author === 'CONTACT' ? 'customer_message' : m.author === 'STAFF' ? 'team_message' : 'ai_message';
    const flags: string[] = [];
    if (m.author === 'AI' && UNANSWERED.test(m.body)) {
      flags.push('UNANSWERED');
      unanswered++;
    }
    if (m.author === 'CONTACT') {
      customerMessages++;
      if (COMPLAINT.test(m.body)) {
        flags.push('COMPLAINT');
        complaints++;
      }
    }
    if (m.author === 'STAFF') {
      teamMessages++;
      if (lastAuthor.get(m.conversationId) === 'AI') {
        flags.push('ESCALATED_TO_TEAM');
        escalations++;
      }
    }
    lastAuthor.set(m.conversationId, m.author);
    sources.push({
      id: `msg:${m.id}`,
      kind,
      label: `${m.conversation.channel} ${m.author}${m.conversation.contactName ? ` (${m.conversation.contactName})` : ''} ${m.createdAt.toISOString().slice(0, 16)}${flags.length ? ` [${flags.join(', ')}]` : ''}`,
      text: clip(m.body, C.maxMessageChars),
    });
  }
  if (unanswered) signals.push(`${unanswered} AI replies look like Chintu could not answer.`);
  if (complaints) signals.push(`${complaints} customer messages look like complaints.`);
  if (escalations) signals.push(`${escalations} times a team member stepped in after an AI reply.`);

  // Guardrail refusals and warnings.
  const guard = await prisma.guardrailEvent.findMany({
    where: { businessId, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });
  for (const g of guard)
    sources.push({
      id: `guardrail:${g.id}`,
      kind: 'guardrail',
      label: `Guardrail ${g.verdict} at ${g.stage} (${g.categories.join(', ')})`,
      text: `${g.reason}\nExcerpt: ${g.excerpt}`,
    });
  const blocks = guard.filter((g) => g.verdict === 'block').length;
  if (blocks) signals.push(`${blocks} guardrail refusals.`);

  // Calls: metadata only (transcripts are not stored; call content reaches us through daily memory).
  const calls = await prisma.call.findMany({
    where: { businessId, createdAt: { gte: since } },
    select: {
      direction: true,
      status: true,
      durationSeconds: true,
      disconnectReason: true,
      failureReason: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 40,
  });
  if (calls.length) {
    const failed = calls.filter((c) => c.status === 'FAILED' || c.failureReason).length;
    sources.push({
      id: 'calls:summary',
      kind: 'call',
      label: 'Calls in the last 24h (metadata only)',
      text: calls
        .map(
          (c) =>
            `${c.createdAt.toISOString().slice(11, 16)} ${c.direction} ${c.status} ${c.durationSeconds ?? 0}s` +
            `${c.disconnectReason ? ` ${c.disconnectReason}` : ''}${c.failureReason ? ` failure: ${clip(c.failureReason, 120)}` : ''}`,
        )
        .join('\n'),
    });
    if (failed) signals.push(`${failed} of ${calls.length} calls failed.`);
  }

  const aiErrors = await prisma.aiRun.count({
    where: { businessId, createdAt: { gte: since }, status: { not: 'ok' } },
  });
  if (aiErrors) signals.push(`${aiErrors} assistant runs ended in an error or step limit.`);

  const faq = await prisma.businessKnowledgeEntry.findMany({
    where: { businessId, active: true },
    select: { key: true, kind: true, title: true, content: true, visibility: true, version: true },
    orderBy: { updatedAt: 'desc' },
    take: C.maxFaqEntries,
  });
  for (const f of faq)
    sources.push({ id: `faq:${f.key}`, kind: 'faq', label: `FAQ ${f.kind} ${f.title}`, text: clip(f.content, 1_500) });
  if (skills) sources.push({ id: 'skills', kind: 'skills', label: P.skills, text: clip(skills, C.maxNoteChars) });

  // Token budget: drop the oldest items of the least valuable kinds first until the bundle fits.
  const budget = C.maxInputTokensPerBusiness - 4_000; // headroom for instructions + learnings
  const total = () =>
    sources.reduce((sum, s) => sum + approxTokens(s.label + s.text) + 8, 0) + approxTokens(learnings ?? '');
  for (const kind of ['ai_message', 'customer_message', 'team_message', 'memory', 'faq']) {
    while (total() > budget) {
      const index = sources.findIndex((s) => s.kind === kind);
      if (index < 0) break;
      sources.splice(index, 1);
    }
  }

  const empty = customerMessages === 0 && teamMessages === 0 && guard.length === 0 && daily.size === 0;
  return {
    business: {
      id: business.id,
      name: business.name,
      industry: business.industry,
      about: business.about,
      ownerUserId: business.userId,
    },
    skills,
    learnings,
    memoryNotes,
    faq,
    sources,
    signals,
    empty,
  };
}

/** Businesses with real activity in the window (messages, calls or assistant runs). */
export async function activeBusinessIds(prisma: PrismaClient, now = new Date()): Promise<string[]> {
  const since = new Date(now.getTime() - C.activityWindowHours * 3_600_000);
  const [conversations, calls, runs] = await Promise.all([
    prisma.conversation.findMany({
      where: {
        lastMessageAt: { gte: since },
        NOT: { contactPhone: { startsWith: SELF_IMPROVE_THREAD_PREFIX } },
      },
      select: { businessId: true },
      orderBy: { lastMessageAt: 'desc' },
      take: 2_000,
    }),
    prisma.call.findMany({
      where: { createdAt: { gte: since } },
      select: { businessId: true },
      distinct: ['businessId'],
      take: 2_000,
    }),
    prisma.aiRun.findMany({
      where: { createdAt: { gte: since }, businessId: { not: null } },
      select: { businessId: true },
      distinct: ['businessId'],
      take: 2_000,
    }),
  ]);
  const ids = new Set<string>();
  for (const c of conversations) ids.add(c.businessId);
  for (const c of calls) ids.add(c.businessId);
  for (const r of runs) if (r.businessId) ids.add(r.businessId);
  return [...ids].slice(0, C.maxBusinessesPerSweep);
}
