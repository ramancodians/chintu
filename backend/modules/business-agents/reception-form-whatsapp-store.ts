import { createHash, createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { validateFormAnswers, type FormAnswers } from '../../../packages/core/src/form-definition';
import { chintuLanguages, type ChintuLanguage } from '../../../shared/locales';
import { isMetaTemplateLanguage, metaTemplateLanguages } from '../../config/chintu-whatsapp-locales';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import { stableJson } from '../mcp/contracts';
import {
  localizeBusinessReceptionForm,
  lockBusinessReceptionFormCallIntake,
  persistBusinessReceptionFormSubmission,
  verifyBusinessReceptionFormOwner,
} from './reception-form-store';
import type { BusinessReceptionRoute } from './reception-route';
import type { BusinessAgentUseFence } from './runtime-demand';

type StoreDb = Pick<PrismaClient, '$transaction'>;
type Tx = Prisma.TransactionClient;
type AssetScope = { businessId: string; formRevisionId: string; language: ChintuLanguage };
type OwnerScope = { businessId: string; ownerUserId: string };
type AssetRow = Prisma.BusinessReceptionWhatsAppAssetGetPayload<object>;
type HandoffStatus = Prisma.BusinessReceptionWhatsAppHandoffGetPayload<object>['status'];
type QueueResult = { status: 'queued' | 'accepted' | 'uncertain' | 'unavailable' };
type AssetResult =
  | { status: 'configured'; asset: BusinessReceptionWhatsAppAsset | null }
  | { status: 'invalid' | 'unavailable' };

const grantAgeMs = 24 * 60 * 60_000;
const claimAgeMs = 90_000;
const maxResponseBytes = 16_384;
const languages = z.enum(chintuLanguages);
const safeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const providerId = z.string().regex(/^\d{1,30}$/);
const providerMessageId = z.string().regex(/^wamid\.[\x21-\x7e]{1,394}$/);
const flowToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const fingerprint = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const assetSchema = z.strictObject({
  accountId: safeId,
  wabaId: providerId,
  phoneNumberId: providerId,
  flowId: providerId,
  templateName: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
  templateLanguage: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/),
  approvalFingerprint: fingerprint,
  body: z
    .string()
    .min(1)
    .max(1024)
    .refine((body) => Boolean(body.trim())),
});

export type BusinessReceptionWhatsAppAsset = Omit<AssetRow, 'updatedAt' | 'language'> & {
  language: ChintuLanguage;
};

function hash(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

function usableSecret(value: string) {
  return typeof value === 'string' && Buffer.byteLength(value) >= 32;
}

function tokenForHandoff(secret: string, id: string) {
  return createHmac('sha256', secret).update('chintu-reception-whatsapp:v1\0').update(id).digest('base64url');
}

function assetView(row: AssetRow, language: ChintuLanguage): BusinessReceptionWhatsAppAsset {
  return {
    id: row.id,
    businessId: row.businessId,
    formRevisionId: row.formRevisionId,
    language,
    ownerUserId: row.ownerUserId,
    accountId: row.accountId,
    wabaId: row.wabaId,
    phoneNumberId: row.phoneNumberId,
    flowId: row.flowId,
    templateName: row.templateName,
    templateLanguage: row.templateLanguage,
    approvalFingerprint: row.approvalFingerprint,
    body: row.body,
    fingerprint: row.fingerprint,
  };
}

type Connection = { businessId: string; accountId: string; wabaId: string; phoneNumberId: string };

async function connectedAccount(tx: Tx, input: Connection, { lock = false, send = true } = {}) {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "WhatsAppAccount"
    WHERE "id" = ${input.accountId}
      AND "businessId" = ${input.businessId}
      AND "wabaId" = ${input.wabaId}
      AND "phoneNumberId" = ${input.phoneNumberId}
      AND "status" = 'CONNECTED'
      AND (
        NOT ${send} OR "tokenExpiresAt" IS NULL
        OR "tokenExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
      )
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
  `;
  return Boolean(row);
}

async function selectedAsset(tx: Tx, scope: AssetScope, ownerUserId?: string) {
  return tx.businessReceptionWhatsAppAsset.findUnique({
    where: {
      businessId_formRevisionId_language: {
        businessId: scope.businessId,
        formRevisionId: scope.formRevisionId,
        language: scope.language,
      },
      ...(ownerUserId === undefined ? {} : { ownerUserId }),
    },
  });
}

/** Read the pinned locale from a published form owned by the signed-in business owner. */
export async function readBusinessReceptionWhatsAppVariant(db: StoreDb, input: AssetScope & OwnerScope) {
  return db.$transaction(
    async (tx) => {
      if (!(await verifyBusinessReceptionFormOwner(tx, input))) return null;
      const revision = await tx.businessReceptionFormRevision.findUnique({
        where: { businessId_id: { businessId: input.businessId, id: input.formRevisionId } },
      });
      return revision ? localizeBusinessReceptionForm(revision, input.language) : null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** The asset proof comes from the trusted Meta verifier after checking exact Form and template approval. */
export async function setBusinessReceptionWhatsAppAsset(
  db: StoreDb,
  input: AssetScope & OwnerScope & { asset: unknown },
): Promise<AssetResult> {
  const parsed = assetSchema.nullable().safeParse(input.asset);
  if (!parsed.success || !languages.safeParse(input.language).success) return { status: 'invalid' };
  const asset = parsed.data;
  if (
    asset &&
    (!isMetaTemplateLanguage(input.language) ||
      !(metaTemplateLanguages[input.language] as readonly string[]).includes(asset.templateLanguage))
  )
    return { status: 'invalid' };

  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return { status: 'unavailable' };
    const { businessId, formRevisionId, language, ownerUserId } = input;
    const revision = await tx.businessReceptionFormRevision.findUnique({
      where: { businessId_id: { businessId, id: formRevisionId } },
    });
    if (!revision || !localizeBusinessReceptionForm(revision, language)) return { status: 'unavailable' };
    const key = { businessId, formRevisionId, language };
    if (!asset) {
      await tx.businessReceptionWhatsAppAsset.deleteMany({ where: key });
      return { status: 'configured', asset: null };
    }
    if (!(await connectedAccount(tx, { businessId, ...asset }, { lock: true })))
      return { status: 'unavailable' };
    const data = {
      ...asset,
      ownerUserId,
      fingerprint: hash(stableJson({ ...key, ...asset, ownerUserId })),
    };
    const row = await tx.businessReceptionWhatsAppAsset.upsert({
      where: { businessId_formRevisionId_language: key },
      create: { ...key, ...data },
      update: data,
    });
    return { status: 'configured', asset: assetView(row, language) };
  });
}

/** The broker reads the exact configured locale before asking for WhatsApp consent. */
export async function readBusinessReceptionWhatsAppAsset(
  db: StoreDb,
  input: AssetScope & { ownerUserId?: string },
): Promise<BusinessReceptionWhatsAppAsset | null> {
  return db.$transaction(
    async (tx) => {
      const asset = await selectedAsset(tx, input, input.ownerUserId);
      if (
        !asset ||
        !(await verifyBusinessReceptionFormOwner(tx, asset)) ||
        !(await connectedAccount(tx, asset))
      ) {
        return null;
      }
      return assetView(asset, input.language);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

function queueStatus(status: HandoffStatus): QueueResult {
  if (status === 'ACCEPTED') return { status: 'accepted' };
  if (status === 'UNCERTAIN') return { status: 'uncertain' };
  if (status === 'REJECTED') return { status: 'unavailable' };
  return { status: 'queued' };
}

/** Called only for a confirmed permission turn. No message or token is returned to the voice model. */
export async function queueBusinessReceptionWhatsAppHandoff(
  db: StoreDb,
  input: {
    route: BusinessReceptionRoute;
    use: BusinessAgentUseFence;
    expectedRevision: number;
    language: ChintuLanguage;
    callerNumber: string;
    assetFingerprint: string;
    tokenSecret: string;
  },
): Promise<QueueResult> {
  const recipient =
    typeof input.callerNumber === 'string' ? normalizePlivoCallerNumber(input.callerNumber) : null;
  if (
    !recipient ||
    !usableSecret(input.tokenSecret) ||
    !fingerprint.safeParse(input.assetFingerprint).success
  ) {
    return { status: 'unavailable' };
  }
  return db.$transaction(async (tx) => {
    const intake = await lockBusinessReceptionFormCallIntake(tx, input);
    if (!intake || intake.status !== 'DRAFT' || intake.revision !== input.expectedRevision) {
      return { status: 'unavailable' };
    }
    const scope = {
      businessId: intake.businessId,
      formRevisionId: intake.formRevisionId,
      language: input.language,
    };
    const asset = await selectedAsset(tx, scope, input.route.ownerUserId);
    if (
      !asset ||
      asset.fingerprint !== input.assetFingerprint ||
      !(await connectedAccount(tx, asset, { lock: true }))
    ) {
      return { status: 'unavailable' };
    }
    const existing = await tx.businessReceptionWhatsAppHandoff.findUnique({ where: { intakeId: intake.id } });
    if (existing) {
      return existing.expectedRevision === input.expectedRevision &&
        existing.ownerUserId === input.route.ownerUserId &&
        existing.language === input.language &&
        existing.assetId === asset.id &&
        existing.assetFingerprint === asset.fingerprint &&
        existing.recipient === recipient &&
        existing.expiresAt.getTime() > Date.now()
        ? queueStatus(
            existing.status === 'DISPATCHING' && (existing.claimExpiresAt?.getTime() ?? 0) <= Date.now()
              ? 'UNCERTAIN'
              : existing.status,
          )
        : { status: 'unavailable' };
    }
    const id = randomUUID();
    await tx.businessReceptionWhatsAppHandoff.create({
      data: {
        id,
        intakeId: intake.id,
        expectedRevision: intake.revision,
        ownerUserId: input.route.ownerUserId,
        language: input.language,
        assetId: asset.id,
        assetFingerprint: asset.fingerprint,
        accountId: asset.accountId,
        wabaId: asset.wabaId,
        phoneNumberId: asset.phoneNumberId,
        recipient,
        tokenHash: hash(tokenForHandoff(input.tokenSecret, id)),
        expiresAt: new Date(Date.now() + grantAgeMs),
      },
    });
    return { status: 'queued' };
  });
}

async function expireHandoffs(tx: Tx) {
  await tx.$executeRaw`
    UPDATE "BusinessReceptionWhatsAppHandoff" handoff
    SET "status" = CASE WHEN handoff."status" = 'DISPATCHING'
          THEN 'UNCERTAIN'::"BusinessReceptionWhatsAppStatus"
          ELSE 'REJECTED'::"BusinessReceptionWhatsAppStatus" END,
        "claimExpiresAt" = NULL,
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE handoff."id" IN (
      SELECT "id" FROM "BusinessReceptionWhatsAppHandoff"
      WHERE ("status" = 'DISPATCHING' AND "claimExpiresAt" <= clock_timestamp() AT TIME ZONE 'UTC')
         OR ("status" = 'PENDING' AND "expiresAt" <= clock_timestamp() AT TIME ZONE 'UTC')
      ORDER BY "createdAt", "id"
      LIMIT 32
      FOR UPDATE SKIP LOCKED
    )
  `;
}

async function rejectPendingHandoff(tx: Tx, id: string) {
  await tx.businessReceptionWhatsAppHandoff.updateMany({
    where: { id, status: 'PENDING' },
    data: { status: 'REJECTED' },
  });
  return null;
}

const handoffIntake = { intake: { select: { businessId: true, formRevisionId: true } } } as const;
type Handoff = Prisma.BusinessReceptionWhatsAppHandoffGetPayload<{ include: typeof handoffIntake }>;

async function currentDispatchDependencies(tx: Tx, handoff: Handoff, lock = false) {
  const { businessId, formRevisionId } = handoff.intake;
  const owner = { businessId, ownerUserId: handoff.ownerUserId };
  if (!(await verifyBusinessReceptionFormOwner(tx, owner, lock))) return null;

  const [draft] = await tx.$queryRaw<Array<{ answers: Prisma.JsonValue }>>`
    SELECT "answers" FROM "BusinessReceptionFormIntake"
    WHERE "id" = ${handoff.intakeId} AND "businessId" = ${businessId}
      AND "formRevisionId" = ${formRevisionId} AND "status" = 'DRAFT' AND "revision" = ${handoff.expectedRevision}
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
  `;
  const language = languages.safeParse(handoff.language);
  if (!draft || !language.success) return null;
  const asset = await selectedAsset(
    tx,
    { businessId, formRevisionId, language: language.data },
    handoff.ownerUserId,
  );
  if (
    !asset ||
    asset.id !== handoff.assetId ||
    asset.fingerprint !== handoff.assetFingerprint ||
    asset.accountId !== handoff.accountId ||
    asset.wabaId !== handoff.wabaId ||
    asset.phoneNumberId !== handoff.phoneNumberId ||
    !(await connectedAccount(tx, asset, { lock }))
  )
    return null;

  return { asset: assetView(asset, language.data), answers: draft.answers as FormAnswers };
}

async function claimHandoff(tx: Tx, id: string, tokenSecret: string) {
  const handoff = await tx.businessReceptionWhatsAppHandoff.findUnique({
    where: { id, status: 'PENDING' },
    include: handoffIntake,
  });
  if (!handoff) return null;
  const dependencies = await currentDispatchDependencies(tx, handoff, true);
  if (!dependencies) return rejectPendingHandoff(tx, id);
  const { businessId, formRevisionId } = handoff.intake;
  const { asset, answers } = dependencies;
  const revision = await tx.businessReceptionFormRevision.findUnique({
    where: { businessId_id: { businessId, id: formRevisionId } },
  });
  const localized = revision && localizeBusinessReceptionForm(revision, asset.language);
  const token = tokenForHandoff(tokenSecret, id);
  if (!localized || hash(token) !== handoff.tokenHash) return rejectPendingHandoff(tx, id);
  const attemptToken = randomUUID();
  const [claimed] = await tx.$queryRaw<Array<{ id: string }>>`
    UPDATE "BusinessReceptionWhatsAppHandoff" handoff
    SET "status" = 'DISPATCHING', "attemptToken" = ${attemptToken},
        "claimExpiresAt" = LEAST(
          handoff."expiresAt", (clock_timestamp() AT TIME ZONE 'UTC') + ${claimAgeMs} * INTERVAL '1 millisecond'
        ),
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE handoff."id" IN (
      SELECT "id" FROM "BusinessReceptionWhatsAppHandoff"
      WHERE "id" = ${id} AND "status" = 'PENDING' AND "expiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
      FOR UPDATE SKIP LOCKED
    )
    RETURNING handoff."id"
  `;
  if (!claimed) return null;
  return {
    id,
    attemptToken,
    recipient: handoff.recipient,
    flowToken: token,
    language: asset.language,
    asset,
    ...localized,
    answers,
  };
}

/** Lease at most one dispatch. A timed-out or ambiguous send is terminal and cannot be retried. */
export async function claimBusinessReceptionWhatsAppDispatch(
  db: StoreDb,
  { tokenSecret }: { tokenSecret: string },
) {
  if (!usableSecret(tokenSecret)) return null;
  const pending = await db.$transaction(async (tx) => {
    await expireHandoffs(tx);
    return tx.businessReceptionWhatsAppHandoff.findMany({
      where: { status: 'PENDING', expiresAt: { gt: new Date() } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 8,
      select: { id: true },
    });
  });
  for (const { id } of pending) {
    const claimed = await db.$transaction((tx) => claimHandoff(tx, id, tokenSecret));
    if (claimed) return claimed;
  }
  return null;
}

/** Recheck currently authorized dispatch immediately before the provider POST. */
export async function isBusinessReceptionWhatsAppDispatchCurrent(
  db: StoreDb,
  input: { id: string; attemptToken: string },
): Promise<boolean> {
  if (!safeId.safeParse(input.id).success || !safeId.safeParse(input.attemptToken).success) return false;
  return db.$transaction(
    async (tx) => {
      const handoff = await tx.businessReceptionWhatsAppHandoff.findUnique({
        where: { id: input.id, attemptToken: input.attemptToken, status: 'DISPATCHING' },
        include: handoffIntake,
      });
      if (!handoff || !(await currentDispatchDependencies(tx, handoff))) return false;
      const now = Date.now();
      return handoff.expiresAt.getTime() > now && (handoff.claimExpiresAt?.getTime() ?? 0) > now;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

type DispatchResult = { id: string; attemptToken: string } & (
  { outcome: 'accepted'; providerMessageId: string } | { outcome: 'uncertain' | 'rejected' }
);

export async function finishBusinessReceptionWhatsAppDispatch(db: StoreDb, input: DispatchResult) {
  if (!safeId.safeParse(input.id).success || !safeId.safeParse(input.attemptToken).success) return false;
  const accepted = input.outcome === 'accepted';
  if (accepted && !providerMessageId.safeParse(input.providerMessageId).success) return false;
  const status = accepted ? 'ACCEPTED' : input.outcome === 'uncertain' ? 'UNCERTAIN' : 'REJECTED';
  const messageId = accepted ? input.providerMessageId : null;
  try {
    return await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "BusinessReceptionWhatsAppHandoff"
        WHERE "id" = ${input.id} AND "attemptToken" = ${input.attemptToken}
        FOR UPDATE
      `;
      if (!locked) return false;
      const now = new Date();
      const { count } = await tx.businessReceptionWhatsAppHandoff.updateMany({
        where: {
          id: input.id,
          attemptToken: input.attemptToken,
          status: 'DISPATCHING',
          claimExpiresAt: { gt: now },
        },
        data: {
          status,
          providerMessageId: messageId,
          acceptedAt: accepted ? now : null,
          claimExpiresAt: null,
        },
      });
      if (count === 1) return true;
      return Boolean(
        await tx.businessReceptionWhatsAppHandoff.findUnique({
          where: {
            id: input.id,
            attemptToken: input.attemptToken,
            status,
            ...(messageId === null ? {} : { providerMessageId: messageId }),
          },
          select: { id: true },
        }),
      );
    });
  } catch (error) {
    if (!accepted || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
      throw error;
    await finishBusinessReceptionWhatsAppDispatch(db, {
      id: input.id,
      attemptToken: input.attemptToken,
      outcome: 'uncertain',
    });
    return false;
  }
}

type Reply = {
  businessId: string;
  wabaId: string;
  phoneNumberId: string;
  callerNumber: string;
  providerMessageId: string;
  inReplyToProviderMessageId?: string;
  responseJson: string;
};
type ReplyResult =
  { status: 'submitted'; receiptId: string } | { status: 'ignored' | 'stale' | 'invalid' | 'retry' };

function parseReply(input: Reply) {
  if (
    typeof input.responseJson !== 'string' ||
    Buffer.byteLength(input.responseJson) > maxResponseBytes ||
    !providerMessageId.safeParse(input.providerMessageId).success ||
    !providerMessageId.safeParse(input.inReplyToProviderMessageId).success
  )
    return null;
  try {
    const reply: unknown = JSON.parse(input.responseJson);
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
    const { flow_token: token, ...answers } = reply as Record<string, unknown>;
    return flowToken.safeParse(token).success ? { token: token as string, answers } : null;
  } catch {
    return null;
  }
}

/** Apply only after the native Meta webhook has verified the signature over the original body. */
export async function applyVerifiedBusinessReceptionWhatsAppReply(
  db: StoreDb,
  input: Reply,
): Promise<ReplyResult> {
  const reply = parseReply(input);
  const recipient =
    typeof input.callerNumber === 'string' ? normalizePlivoCallerNumber(input.callerNumber) : null;
  if (!reply || !recipient) return { status: 'ignored' };

  return db.$transaction(async (tx) => {
    const grant = await tx.businessReceptionWhatsAppHandoff.findUnique({
      where: { tokenHash: hash(reply.token) },
      include: { intake: { select: { businessId: true } } },
    });
    if (
      !grant ||
      grant.intake.businessId !== input.businessId ||
      grant.wabaId !== input.wabaId ||
      grant.phoneNumberId !== input.phoneNumberId ||
      grant.recipient !== recipient ||
      grant.expiresAt.getTime() <= Date.now()
    )
      return { status: 'ignored' };
    if (
      !(await verifyBusinessReceptionFormOwner(
        tx,
        { businessId: input.businessId, ownerUserId: grant.ownerUserId },
        true,
      )) ||
      !(await connectedAccount(tx, { businessId: input.businessId, ...grant }, { lock: true, send: false }))
    )
      return { status: 'ignored' };

    const state = await tx.businessReceptionWhatsAppHandoff.findUnique({
      where: { id: grant.id },
      select: { status: true, providerMessageId: true, claimExpiresAt: true, expiresAt: true },
    });
    if (!state || state.expiresAt.getTime() <= Date.now()) return { status: 'ignored' };
    if (state?.status === 'DISPATCHING' && (state.claimExpiresAt?.getTime() ?? 0) > Date.now()) {
      return { status: 'retry' };
    }
    if (state?.status !== 'ACCEPTED' || state.providerMessageId !== input.inReplyToProviderMessageId) {
      return { status: 'ignored' };
    }
    const intake = await tx.businessReceptionFormIntake.findUnique({
      where: { id: grant.intakeId, businessId: input.businessId },
      include: { formRevision: true },
    });
    if (!intake) return { status: 'ignored' };
    if (intake.status === 'SUBMITTED' && intake.receiptId)
      return { status: 'submitted', receiptId: intake.receiptId };
    if (intake.revision !== grant.expectedRevision || intake.status !== 'DRAFT') return { status: 'stale' };
    const language = languages.safeParse(grant.language);
    const localized = language.success
      ? localizeBusinessReceptionForm(intake.formRevision, language.data)
      : null;
    if (!localized) return { status: 'invalid' };
    // The native Complete action carries each field. Only the fresh submission can supply
    // consents and their dependents which were deliberately excluded from voice prefill.
    const validated = validateFormAnswers(localized.definition, reply.answers, localized.choiceLists);
    if (validated.issues.length) return { status: 'invalid' };

    await persistBusinessReceptionFormSubmission(tx, intake, validated.answers);
    const latest = await tx.businessReceptionFormIntake.findUnique({
      where: { id: intake.id },
      select: { status: true, receiptId: true },
    });
    return latest?.status === 'SUBMITTED' && latest.receiptId
      ? { status: 'submitted', receiptId: latest.receiptId }
      : { status: 'stale' };
  });
}
