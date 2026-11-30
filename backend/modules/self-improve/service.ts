/**
 * Self-Improving Agent service: one Claude Opus 5.5 run per business (nightly sweep or manual trigger), validated
 * edits (safe = applied, sensitive = PROPOSED for the owner), owner approve / reject / revert, and the learnings loop.
 * Tenancy: every function takes the businessId from the job / principal / authenticated user, never from the model.
 */
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient, SelfImprovementChange } from '../../generated/prisma/client';
import { runAgent } from '../ai/adk';
import type { KnowledgeStore } from '../knowledge-base';
import { ChangeError, currentValue, decodeFaq, materialise, writeValue, type RawChange } from './apply';
import { SELF_IMPROVE_CONFIG as C, SELF_IMPROVE_PATHS as P } from './config';
import { buildBundle, type Bundle } from './inputs';
import { appendLearnings } from './learnings';
import { createSelfImproveModel, estimateCostUsd, SELF_IMPROVE_MODEL_ID } from './model';
import {
  BUSINESS_SIDE_SOURCES,
  CHANGE_CATEGORIES,
  changedLines,
  sensitiveKinds,
  verifyEvidence,
  weakensSafety,
  type ChangeCategory,
  type EvidenceItem,
} from './policy';
import { renderBundle, SELF_IMPROVE_SYSTEM_PROMPT } from './prompt';

type Db = PrismaClient | Prisma.TransactionClient;

export class SelfImproveError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'CONFLICT' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'INVALID_ARGUMENT',
    message: string,
  ) {
    super(message);
  }
  get status() {
    return { NOT_FOUND: 404, CONFLICT: 409, RATE_LIMITED: 429, UNAVAILABLE: 503, INVALID_ARGUMENT: 400 }[this.code];
  }
}

export interface SelfImproveRuntime {
  prisma: PrismaClient;
  store: KnowledgeStore;
  /** Post the short "Chintu learned N things" note to the owner (INTERNAL thread). Optional. */
  notify?: (input: { businessId: string; ownerUserId: string; text: string }) => Promise<void>;
}

let runtime: SelfImproveRuntime | null = null;
export function configureSelfImprove(rt: SelfImproveRuntime) {
  runtime = rt;
}
function rt(): SelfImproveRuntime {
  if (!runtime) throw new SelfImproveError('UNAVAILABLE', 'The Self-Improving Agent is not configured.');
  return runtime;
}

/** Start of today in IST, as a UTC Date (budget day). */
export function istDayStart(now = new Date()): Date {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000);
}
const istDate = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export async function spentTodayUsd(prisma: PrismaClient, now = new Date()): Promise<number> {
  const agg = await prisma.selfImprovementRun.aggregate({
    where: { startedAt: { gte: istDayStart(now) } },
    _sum: { costUsd: true },
  });
  return agg._sum.costUsd ?? 0;
}

const fingerprint = (before: string | null, after: string) =>
  createHash('sha256')
    .update(
      changedLines(before ?? '', after)
        .added.map((l) => l.toLowerCase())
        .sort()
        .join('\n'),
    )
    .digest('hex');

function parseModelJson(text: string): { changes: unknown[]; learnings: string[] } {
  const cleaned = text.replace(/^```[a-z]*\s*|```\s*$/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { changes: [], learnings: [] };
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { changes?: unknown; learnings?: unknown };
    return {
      changes: Array.isArray(parsed.changes) ? parsed.changes : [],
      learnings: Array.isArray(parsed.learnings)
        ? parsed.learnings.filter((l): l is string => typeof l === 'string').slice(0, 8)
        : [],
    };
  } catch {
    return { changes: [], learnings: [] };
  }
}

export interface RunResult {
  runId: string;
  status: 'OK' | 'SKIPPED' | 'ERROR';
  note?: string;
  applied: number;
  proposed: number;
  dropped: Array<{ summary: string; why: string }>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** One run for one business. `businessId` must come from the job / authenticated owner, never from a model. */
export async function runSelfImprovement(
  businessId: string,
  options: { trigger: 'schedule' | 'manual'; dryRun?: boolean; now?: Date } = { trigger: 'schedule' },
): Promise<RunResult> {
  const { prisma, store, notify } = rt();
  const now = options.now ?? new Date();

  const recent = await prisma.selfImprovementRun.findFirst({
    where: { businessId, status: { in: ['RUNNING', 'OK'] } },
    orderBy: { startedAt: 'desc' },
  });
  if (recent?.status === 'RUNNING' && now.getTime() - recent.startedAt.getTime() < 30 * 60_000)
    throw new SelfImproveError('CONFLICT', 'A self-improvement run is already in progress for this business.');
  if (
    options.trigger === 'manual' &&
    !options.dryRun &&
    recent &&
    now.getTime() - recent.startedAt.getTime() < C.manualCooldownHours * 3_600_000
  )
    throw new SelfImproveError('RATE_LIMITED', `Self-improvement runs at most once every ${C.manualCooldownHours} hours.`);
  if ((await spentTodayUsd(prisma, now)) >= C.dailyBudgetUsd)
    throw new SelfImproveError('RATE_LIMITED', 'The daily Self-Improving Agent budget is used up.');

  const run = await prisma.selfImprovementRun.create({
    data: { businessId, trigger: options.trigger, status: 'RUNNING', model: SELF_IMPROVE_MODEL_ID },
  });
  const result: RunResult = {
    runId: run.id,
    status: 'OK',
    applied: 0,
    proposed: 0,
    dropped: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };
  const finish = async (patch: Partial<RunResult> & { error?: string }) => {
    Object.assign(result, patch);
    await prisma.selfImprovementRun.update({
      where: { id: run.id },
      data: {
        status: result.status,
        note: result.note ?? null,
        error: patch.error ?? null,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.costUsd,
        changesApplied: result.applied,
        changesProposed: result.proposed,
        changesDropped: result.dropped.length,
        finishedAt: new Date(),
      },
    });
    console.log(
      `[self-improve] business=${businessId} run=${run.id} status=${result.status} model=${SELF_IMPROVE_MODEL_ID} ` +
        `in=${result.inputTokens} out=${result.outputTokens} cost=$${result.costUsd.toFixed(4)} ` +
        `applied=${result.applied} proposed=${result.proposed} dropped=${result.dropped.length}${result.note ? ` note="${result.note}"` : ''}`,
    );
    return result;
  };

  try {
    const bundle = await buildBundle(prisma, store, businessId, now);
    if (!bundle) return await finish({ status: 'ERROR', error: 'Business not found' });
    if (bundle.empty) return await finish({ status: 'SKIPPED', note: 'No customer, team, guardrail or memory activity.' });
    const model = createSelfImproveModel();
    if (model.name !== 'openrouter')
      return await finish({ status: 'SKIPPED', note: 'Offline: OPENROUTER_API_KEY is unset, Opus not called.' });

    const out = await runAgent({
      model,
      userId: `system:self-improve:${businessId}`,
      instruction: SELF_IMPROVE_SYSTEM_PROMPT,
      newMessage: { role: 'user', parts: [{ text: renderBundle(bundle, istDate(now)) }] },
      maxLlmCalls: 1,
      maxOutputTokens: C.maxOutputTokensPerBusiness,
      timeoutMs: C.modelTimeoutMs,
    });
    result.inputTokens = out.inputTokens;
    result.outputTokens = out.outputTokens;
    result.costUsd = out.costUsd ?? estimateCostUsd(out.inputTokens, out.outputTokens);

    const parsed = parseModelJson(out.text);
    const outcome = await processChanges(prisma, store, bundle, run.id, parsed.changes, !!options.dryRun);
    result.applied = outcome.applied.length;
    result.proposed = outcome.proposed.length;
    result.dropped = outcome.dropped;

    if (!options.dryRun) {
      await appendLearnings(store, businessId, `${istDate(now)} run (${options.trigger})`, [
        ...outcome.applied.map((s) => `APPLIED: ${s}`),
        ...outcome.proposed.map((s) => `PROPOSED to owner: ${s}`),
        ...outcome.dropped.map((d) => `DROPPED by policy (${d.why}): ${d.summary}`),
        ...parsed.learnings.map((l) => `Observed: ${l}`),
      ]).catch((e) => console.warn('[self-improve] learnings write failed', e instanceof Error ? e.message : e));
      const learned = outcome.applied.length + outcome.proposed.length;
      if (learned && notify) {
        const lines = [
          `Chintu learned ${learned} thing${learned === 1 ? '' : 's'} today.`,
          ...outcome.applied.map((s) => `- ${s}`),
          ...(outcome.proposed.length
            ? ['', `Waiting for your approval (${outcome.proposed.length}):`, ...outcome.proposed.map((s) => `- ${s}`)]
            : []),
          '',
          'Review, approve or undo any of these with list_self_improvements.',
        ];
        await notify({ businessId, ownerUserId: bundle.business.ownerUserId, text: lines.join('\n') }).catch((e) =>
          console.warn('[self-improve] notify failed', e instanceof Error ? e.message : e),
        );
      }
    }
    return await finish({ status: 'OK', note: options.dryRun ? 'dry run: nothing written' : undefined });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return await finish({ status: 'ERROR', error: message.slice(0, 500) });
  }
}

async function processChanges(
  prisma: PrismaClient,
  store: KnowledgeStore,
  bundle: Bundle,
  runId: string,
  changes: unknown[],
  dryRun: boolean,
) {
  const businessId = bundle.business.id;
  const sources = new Map(bundle.sources.map((s) => [s.id, { kind: s.kind, text: s.text }]));
  const since = new Date(Date.now() - C.rejectedMemoryDays * 86_400_000);
  const refused = await prisma.selfImprovementChange.findMany({
    where: { businessId, status: { in: ['REJECTED', 'REVERTED'] }, createdAt: { gte: since } },
    select: { target: true, targetRef: true, before: true, after: true },
  });
  const refusedPrints = new Set(refused.map((r) => `${r.target}|${r.targetRef}|${fingerprint(r.before, r.after)}`));

  const applied: string[] = [];
  const proposed: string[] = [];
  const dropped: Array<{ summary: string; why: string }> = [];
  for (const item of changes.slice(0, C.maxChangesPerRun)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as RawChange & {
      category?: string;
      summary?: string;
      reason?: string;
      evidence?: EvidenceItem[];
    };
    const summary = String(raw.summary ?? '').trim().slice(0, 240) || `${raw.target} change`;
    const category: ChangeCategory = (CHANGE_CATEGORIES as readonly string[]).includes(raw.category ?? '')
      ? (raw.category as ChangeCategory)
      : 'general';
    const drop = (why: string) => dropped.push({ summary, why });

    const evidence = verifyEvidence(Array.isArray(raw.evidence) ? raw.evidence.slice(0, 6) : [], sources);
    if (!evidence.length) {
      drop('no verifiable evidence');
      continue;
    }
    let m;
    try {
      m = await materialise(prisma, store, businessId, raw);
    } catch (error) {
      drop(error instanceof ChangeError ? error.message : 'could not prepare');
      continue;
    }
    if (m.before === m.after) {
      drop('no-op');
      continue;
    }
    const beforeText = m.target === 'FAQ' ? (decodeFaq(m.before)?.content ?? '') : (m.before ?? '');
    const afterText = m.target === 'FAQ' ? (decodeFaq(m.after)?.content ?? '') : m.after;
    if (weakensSafety(beforeText, afterText, category)) {
      drop('would weaken a safety instruction');
      continue;
    }
    if (refusedPrints.has(`${m.target}|${m.targetRef}|${fingerprint(m.before, m.after)}`)) {
      drop('owner already rejected or reverted this');
      continue;
    }
    const sensitive = sensitiveKinds(beforeText, afterText, category);
    const businessSide = evidence.some((e) => BUSINESS_SIDE_SOURCES.has(e.kind));
    if ((m.target === 'FAQ' || m.target === 'BUSINESS_DESCRIPTION') && !businessSide)
      sensitive.push('answer not stated by the business');
    const status = sensitive.length ? 'PROPOSED' : 'APPLIED';
    const label = `${summary} (${m.target === 'FAQ' ? `FAQ ${m.targetRef}` : m.targetRef})`;
    if (dryRun) {
      (status === 'APPLIED' ? applied : proposed).push(label);
      continue;
    }
    try {
      if (status === 'APPLIED') await writeValue(prisma, store, businessId, m.target, m.targetRef, m.after);
      await prisma.selfImprovementChange.create({
        data: {
          businessId,
          runId,
          target: m.target,
          targetRef: m.targetRef,
          before: m.before,
          after: m.after,
          summary,
          reason: String(raw.reason ?? '').slice(0, 2_000),
          evidence: evidence.map(({ source_id, quote, kind }) => ({ source_id, quote, kind })),
          category,
          sensitive,
          status,
          appliedAt: status === 'APPLIED' ? new Date() : null,
        },
      });
      (status === 'APPLIED' ? applied : proposed).push(label);
    } catch (error) {
      drop(`write failed: ${error instanceof Error ? error.message.slice(0, 120) : 'error'}`);
    }
  }
  return { applied, proposed, dropped };
}

// ── owner surface ─────────────────────────────────────────────────────────────

export function serializeChange(c: SelfImprovementChange) {
  return {
    id: c.id,
    run_id: c.runId,
    target: c.target,
    target_ref: c.targetRef,
    status: c.status,
    summary: c.summary,
    reason: c.reason,
    category: c.category,
    needs_owner_because: c.sensitive,
    evidence: c.evidence,
    before: c.before,
    after: c.after,
    created_at: c.createdAt.toISOString(),
    applied_at: c.appliedAt?.toISOString() ?? null,
    decided_at: c.decidedAt?.toISOString() ?? null,
  };
}

export async function listChanges(db: Db, businessId: string, options: { status?: string; limit?: number } = {}) {
  return db.selfImprovementChange.findMany({
    where: { businessId, ...(options.status ? { status: options.status } : {}) },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(options.limit ?? 20, 1), 50),
  });
}

export async function getChange(db: Db, businessId: string, changeId: string) {
  const change = await db.selfImprovementChange.findFirst({ where: { id: changeId, businessId } });
  if (!change) throw new SelfImproveError('NOT_FOUND', 'Self-improvement change not found.');
  return change;
}

/** Owner approves (applies) or rejects a PROPOSED change. */
export async function decideChange(
  db: Db,
  businessId: string,
  changeId: string,
  decision: 'approve' | 'reject',
  actorUserId: string,
) {
  const { store } = rt();
  const change = await getChange(db, businessId, changeId);
  if (change.status !== 'PROPOSED') throw new SelfImproveError('CONFLICT', `This change is ${change.status}, not PROPOSED.`);
  let status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
  if (decision === 'approve') {
    const current = await currentValue(db, store, businessId, change.target, change.targetRef);
    if (current !== change.before) status = 'CONFLICT';
    else await writeValue(db, store, businessId, change.target, change.targetRef, change.after);
  }
  const updated = await db.selfImprovementChange.update({
    where: { id: change.id },
    data: {
      status,
      decidedAt: new Date(),
      decidedBy: actorUserId,
      ...(status === 'APPROVED' ? { appliedAt: new Date() } : {}),
    },
  });
  await appendLearnings(store, businessId, `${istDate()} owner decision`, [
    status === 'APPROVED'
      ? `Owner APPROVED: ${change.summary} (${change.targetRef}). This kind of change is welcome.`
      : status === 'REJECTED'
        ? `Owner REJECTED: ${change.summary} (${change.targetRef}). Do not propose this again.`
        : `Could not apply approved change (target changed since): ${change.summary}.`,
  ]).catch(() => {});
  // status CONFLICT is returned (not thrown) so the row records it: the target changed, nothing was overwritten.
  return updated;
}

/** Owner reverts an APPLIED / APPROVED change: restores `before` if the target still equals `after`. */
export async function revertChange(db: Db, businessId: string, changeId: string, actorUserId: string) {
  const { store } = rt();
  const change = await getChange(db, businessId, changeId);
  if (change.status !== 'APPLIED' && change.status !== 'APPROVED')
    throw new SelfImproveError('CONFLICT', `Only applied changes can be reverted (this one is ${change.status}).`);
  const current = await currentValue(db, store, businessId, change.target, change.targetRef);
  if (current !== change.after)
    throw new SelfImproveError(
      'CONFLICT',
      'This was edited again after Chintu changed it, so it cannot be reverted automatically. Edit it by hand.',
    );
  await writeValue(db, store, businessId, change.target, change.targetRef, change.before);
  const updated = await db.selfImprovementChange.update({
    where: { id: change.id },
    data: { status: 'REVERTED', decidedAt: new Date(), decidedBy: actorUserId },
  });
  await appendLearnings(store, businessId, `${istDate()} owner decision`, [
    `Owner REVERTED: ${change.summary} (${change.targetRef}). Do not make this change again.`,
  ]).catch(() => {});
  return updated;
}

/** Skills text for the Assistant system prompt (frontmatter stripped, bounded). */
export async function readSkillsForPrompt(businessId: string): Promise<string | null> {
  if (!runtime) return null;
  const text = await runtime.store.read(businessId, P.skills).catch(() => null);
  if (!text) return null;
  const body = text.replace(/^---[\s\S]*?---\s*/, '').trim();
  return body ? body.slice(0, 4_000) : null;
}
