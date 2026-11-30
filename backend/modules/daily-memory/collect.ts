/**
 * Gathers one business's conversations for one India calendar day:
 *   - messages module: WhatsApp / SMS / WEB conversations, inbound and outbound (INTERNAL threads are Chintu's own
 *     organiser / data-gatherer notes, so they are skipped);
 *   - calling module: Call rows (direction, party, status, duration) plus, when the Calling Service read bridge is
 *     bound for the business, its stored call summary.
 * The in-app Assistant chat is not persisted server-side (the client sends history on every /api/ai/run), so it is
 * not a source. Every query is scoped by businessId, which only ever comes from the scheduler or an operator.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { DAILY_MEMORY_CONFIG as CFG } from './config';

export type CallSummaryReader = (
  prisma: PrismaClient,
  businessId: string,
  callId: string,
) => Promise<{ summary_status: string; summary?: string | null }>;

export interface DayWindow {
  date: string;
  start: Date;
  end: Date;
}

export interface DayThread {
  kind: 'conversation' | 'call';
  /** Display name or number of the other party. */
  party: string;
  phone: string | null;
  channel: string;
  lines: string[];
}

export interface DayActivity {
  businessId: string;
  businessName: string;
  date: string;
  threads: DayThread[];
  counts: { conversations: number; messages: number; calls: number };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function dayWindow(date: string): DayWindow {
  if (!DATE_RE.test(date)) throw new Error(`Invalid date (want YYYY-MM-DD): ${date}`);
  const start = new Date(`${date}T00:00:00${CFG.dayUtcOffset}`);
  if (!Number.isFinite(start.getTime())) throw new Error(`Invalid date: ${date}`);
  return { date, start, end: new Date(start.getTime() + 24 * 3_600_000) };
}

/** Yesterday's date (YYYY-MM-DD) in the configured timezone. */
export function yesterday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CFG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now.getTime() - 24 * 3_600_000));
  return parts;
}

const hhmm = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: CFG.timezone, hour: '2-digit', minute: '2-digit' }).format(d);

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** Business ids with any customer-facing message or call in the window. */
export async function activeBusinessIds(prisma: PrismaClient, window: DayWindow): Promise<string[]> {
  const [conversations, calls] = await Promise.all([
    prisma.conversation.findMany({
      where: {
        channel: { not: 'INTERNAL' },
        messages: { some: { createdAt: { gte: window.start, lt: window.end } } },
      },
      select: { businessId: true },
      distinct: ['businessId'],
    }),
    prisma.call.findMany({
      where: { createdAt: { gte: window.start, lt: window.end }, status: { not: 'PREPARED' } },
      select: { businessId: true },
      distinct: ['businessId'],
    }),
  ]);
  return [...new Set([...conversations, ...calls].map((r) => r.businessId))];
}

export async function collectDay(
  prisma: PrismaClient,
  businessId: string,
  window: DayWindow,
  readCallSummary?: CallSummaryReader,
): Promise<DayActivity | null> {
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { id: true, name: true } });
  if (!business) return null;

  const messages = await prisma.message.findMany({
    where: {
      createdAt: { gte: window.start, lt: window.end },
      conversation: { businessId, channel: { not: 'INTERNAL' } },
    },
    orderBy: { createdAt: 'asc' },
    take: CFG.maxMessagesPerDay,
    select: {
      conversationId: true,
      direction: true,
      author: true,
      body: true,
      status: true,
      createdAt: true,
      conversation: { select: { channel: true, contactPhone: true, contactName: true } },
    },
  });

  const byConversation = new Map<string, DayThread>();
  for (const m of messages) {
    let thread = byConversation.get(m.conversationId);
    if (!thread) {
      const c = m.conversation;
      thread = {
        kind: 'conversation',
        party: c.contactName?.trim() || c.contactPhone,
        phone: c.channel === 'WEB' ? null : c.contactPhone,
        channel: c.channel,
        lines: [],
      };
      byConversation.set(m.conversationId, thread);
    }
    const who =
      m.direction === 'INBOUND' ? thread.party : m.author === 'AI' ? 'Chintu (AI)' : m.author === 'STAFF' ? 'Staff' : 'Business';
    const failed = m.status === 'FAILED' ? ' [not delivered]' : '';
    thread.lines.push(`[${hhmm(m.createdAt)}] ${who}: ${clip(m.body, CFG.maxMessageChars)}${failed}`);
  }

  const calls = await prisma.call.findMany({
    where: { businessId, createdAt: { gte: window.start, lt: window.end }, status: { not: 'PREPARED' } },
    orderBy: { createdAt: 'asc' },
    take: CFG.maxCallsPerDay,
    select: {
      id: true,
      direction: true,
      displayName: true,
      remoteNumber: true,
      toNumber: true,
      fromNumber: true,
      status: true,
      durationSeconds: true,
      disconnectReason: true,
      failureReason: true,
      createdAt: true,
    },
  });

  const callThreads: DayThread[] = [];
  for (const call of calls) {
    const number = call.remoteNumber ?? (call.direction === 'INBOUND' ? call.fromNumber : call.toNumber) ?? null;
    const party = number ?? call.displayName ?? 'Unknown caller';
    const outcome =
      call.status === 'COMPLETED'
        ? `completed${call.durationSeconds ? `, ${call.durationSeconds}s` : ''}`
        : `${call.status.toLowerCase()}${call.disconnectReason ? ` (${call.disconnectReason.toLowerCase()})` : ''}`;
    const lines = [
      `[${hhmm(call.createdAt)}] ${call.direction === 'INBOUND' ? 'Inbound' : 'Outbound'} call ${outcome}` +
        (call.displayName ? ` — "${clip(call.displayName, 200)}"` : ''),
    ];
    if (call.failureReason) lines.push(`Failure: ${clip(call.failureReason, 200)}`);
    if (readCallSummary && call.status === 'COMPLETED') {
      try {
        const summary = await readCallSummary(prisma, businessId, call.id);
        if (summary.summary_status === 'available' && summary.summary)
          lines.push(`Call summary: ${clip(summary.summary, CFG.maxCallSummaryChars)}`);
      } catch {
        // A missing summary never fails the day.
      }
    }
    callThreads.push({ kind: 'call', party, phone: number, channel: 'CALL', lines });
  }

  const threads = [...byConversation.values(), ...callThreads];
  return {
    businessId,
    businessName: business.name,
    date: window.date,
    threads,
    counts: { conversations: byConversation.size, messages: messages.length, calls: calls.length },
  };
}

/** Render threads as plain text and split into LLM-sized chunks on thread boundaries. */
export function chunkTranscript(activity: DayActivity): string[] {
  const blocks = activity.threads.map((t) => {
    const header = `### ${t.kind === 'call' ? 'Call' : t.channel} with ${t.party}${t.phone && t.phone !== t.party ? ` (${t.phone})` : ''}`;
    return [header, ...t.lines].join('\n');
  });
  const chunks: string[] = [];
  let current = '';
  for (let block of blocks) {
    if (block.length > CFG.chunkChars) block = `${block.slice(0, CFG.chunkChars)}\n[…thread truncated]`;
    if (current && current.length + block.length + 2 > CFG.chunkChars) {
      chunks.push(current);
      current = '';
    }
    current = current ? `${current}\n\n${block}` : block;
  }
  if (current) chunks.push(current);
  return chunks.slice(0, CFG.maxChunks);
}
