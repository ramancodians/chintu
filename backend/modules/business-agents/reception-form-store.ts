import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineForm,
  isFormChoiceSource,
  isFormFieldVisible,
  resolveFormChoices,
  validateFormAnswers,
  validateFormChoices,
  type FormAnswerIssue,
  type FormAnswers,
  type FormChoiceLists,
  type FormDefinition,
} from '../../../packages/core/src/form-definition';
import { chintuLanguages, type ChintuLanguage } from '../../../shared/locales';
import { businessHermesProfileVersion } from '../../config/business-agents';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { stableJson } from '../mcp/contracts';
import type { BusinessReceptionRoute } from './reception-route';
import type { BusinessAgentUseFence } from './runtime-demand';

type FormDb = Pick<PrismaClient, '$transaction'>;
type Tx = Prisma.TransactionClient;
type Owner = { businessId: string; ownerUserId: string };
type Call = { route: BusinessReceptionRoute; use: BusinessAgentUseFence };
type Localized = { definition: FormDefinition; choiceLists: FormChoiceLists };
type Revision = { id: string; variants: Prisma.JsonValue; choiceLists: Prisma.JsonValue };

export interface ReceptionFormSnapshot extends Localized {
  intakeId: string | null;
  formRevisionId: string;
  language: ChintuLanguage;
  revision: number;
  answers: FormAnswers;
  status: 'DRAFT' | 'SUBMITTED';
  receiptId: string | null;
}

type Mutation =
  | { status: 'updated' | 'submitted' | 'conflict'; form: ReceptionFormSnapshot }
  | { status: 'invalid'; issues: readonly FormAnswerIssue[] }
  | { status: 'unavailable' };
type Selection = { formRevisionId: string; formId: string; formVersion: number };
type SelectionResult = { status: 'selected'; selection: Selection | null } | { status: 'unavailable' };
type PublishResult =
  | ({ status: 'published'; selected: boolean } & Selection)
  | { status: 'invalid' | 'conflict' | 'unavailable' };

const text = (max: number) => z.string().trim().min(1).max(max);
const formId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const fieldId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const choice = z.strictObject({ id: formId, label: text(120), enabled: z.boolean().optional() });
const choices = z
  .array(choice)
  .min(1)
  .max(12)
  .refine(
    (items) =>
      items
        .filter(({ enabled }) => enabled !== false)
        .reduce((length, { label }) => length + label.length + 3, 0) <= 380,
  );
const fieldBase = z.strictObject({
  id: fieldId,
  label: text(120),
  prompt: text(500).optional(),
  required: z.boolean().optional(),
  visibleWhen: z.strictObject({ fieldId, equals: z.union([formId, z.literal(true)]) }).optional(),
});
const maxLength = z.number().int().min(1).max(600).optional();
const formSchema = z.strictObject({
  id: formId,
  version: z.number().int().min(1).max(2_147_483_647),
  title: text(120),
  description: text(500).optional(),
  fields: z
    .array(
      z.union([
        fieldBase.extend({
          kind: z.literal('text'),
          format: z.enum(['phone', 'email']).optional(),
          maxLength,
        }),
        fieldBase.extend({ kind: z.literal('longText'), maxLength }),
        fieldBase.extend({ kind: z.literal('number') }),
        fieldBase.extend({
          kind: z.literal('date'),
          minDate: z.string().length(10).optional(),
          maxDate: z.string().length(10).optional(),
        }),
        fieldBase.extend({
          kind: z.enum(['select', 'multiSelect']),
          choices: z.union([choices, z.strictObject({ source: fieldId, preview: choices })]),
        }),
        fieldBase.extend({ kind: z.literal('optIn') }),
      ]),
    )
    .min(1)
    .max(12),
});
const languages = z.enum(chintuLanguages);
const variantsSchema = z.record(languages, formSchema);
const choiceListSchema = z.record(fieldId, choices);
const choiceListsSchema = z.record(languages, choiceListSchema);
const nativeScript: Record<ChintuLanguage, RegExp> = {
  hi: /\p{Script=Devanagari}/u,
  kn: /\p{Script=Kannada}/u,
  ta: /\p{Script=Tamil}/u,
  te: /\p{Script=Telugu}/u,
  ml: /\p{Script=Malayalam}/u,
  mr: /\p{Script=Devanagari}/u,
  bn: /\p{Script=Bengali}/u,
  gu: /\p{Script=Gujarati}/u,
  pa: /\p{Script=Gurmukhi}/u,
  or: /\p{Script=Oriya}/u,
  as: /\p{Script=Bengali}/u,
  ur: /\p{Script=Arabic}/u,
  en: /\p{Script=Latin}/u,
};

const choiceIdentity = ({ id, enabled }: { id: string; enabled?: boolean }) => ({ id, enabled });

function formStructure({ id, version, description, fields }: FormDefinition) {
  return stableJson({
    id,
    version,
    hasDescription: description !== undefined,
    fields: fields.map(({ label: _, prompt, ...field }) => {
      const displayed = { ...field, hasPrompt: prompt !== undefined };
      if (field.kind !== 'select' && field.kind !== 'multiSelect') return displayed;
      return {
        ...displayed,
        choices: isFormChoiceSource(field.choices)
          ? { source: field.choices.source, preview: field.choices.preview.map(choiceIdentity) }
          : field.choices.map(choiceIdentity),
      };
    }),
  });
}

function normalizePublication(input: { variants: unknown; choiceLists?: unknown }) {
  const variants = variantsSchema.parse(input.variants);
  const lists = input.choiceLists === undefined ? undefined : choiceListsSchema.parse(input.choiceLists);
  const structure = formStructure(variants.en);
  const sources = new Set<string>();
  for (const field of variants.en.fields) {
    if ((field.kind === 'select' || field.kind === 'multiSelect') && isFormChoiceSource(field.choices)) {
      sources.add(field.choices.source);
    }
  }
  if (sources.size && !lists) throw new Error('Missing published choice snapshots.');
  const localizedLists = {} as Record<ChintuLanguage, z.output<typeof choiceListSchema>>;
  for (const language of chintuLanguages) {
    const form = defineForm(variants[language]);
    const script = nativeScript[language];
    if (
      formStructure(form) !== structure ||
      !script.test(form.title) ||
      form.fields.some(
        (field) => !script.test(field.label) || (field.prompt && !script.test(field.prompt)),
      ) ||
      (form.description && !script.test(form.description))
    ) {
      throw new Error('Form structure and localized copy must match.');
    }
    const bySource = lists?.[language] ?? {};
    if (Object.keys(bySource).length !== sources.size)
      throw new Error('Unexpected or missing choice sources.');
    for (const source of sources) {
      const actual = Object.hasOwn(bySource, source) ? bySource[source] : undefined;
      if (!actual) throw new Error('Missing published choice snapshot.');
      validateFormChoices(actual, source);
      if (stableJson(actual.map(choiceIdentity)) !== stableJson(lists?.en[source]?.map(choiceIdentity))) {
        throw new Error('Choice snapshots must preserve IDs, order and availability.');
      }
    }
    for (const field of form.fields) {
      const condition = field.visibleWhen;
      if (!condition || typeof condition.equals !== 'string') continue;
      const parent = form.fields.find((other) => other.id === condition.fieldId);
      if (
        parent?.kind === 'select' &&
        !resolveFormChoices(parent, bySource)?.some(
          ({ id, enabled }) => id === condition.equals && enabled !== false,
        )
      ) {
        throw new Error('Conditional field references an unavailable choice.');
      }
    }
    localizedLists[language] = bySource;
  }
  return { variants, choiceLists: localizedLists };
}

export async function verifyBusinessReceptionFormOwner(tx: Tx, owner: Owner, lock = false) {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>`
    WITH verified_user AS MATERIALIZED (
      SELECT "id" FROM "User" WHERE "id" = ${owner.ownerUserId} AND "isVerified"
      ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
    )
    SELECT business."id"
    FROM "Business" business
    JOIN verified_user ON verified_user."id" = business."userId"
    JOIN "BusinessAgent" agent ON agent."businessId" = business."id" AND agent."ownerUserId" = business."userId"
    WHERE business."id" = ${owner.businessId} AND business."onboardedAt" IS NOT NULL
    ${lock ? Prisma.sql`FOR UPDATE OF business` : Prisma.empty}
  `;
  return Boolean(row);
}

const selectedFields = { id: true, formId: true, formVersion: true } as const;

function selectionView(row: { id: string; formId: string; formVersion: number }): Selection {
  return { formRevisionId: row.id, formId: row.formId, formVersion: row.formVersion };
}

async function selectRevision(tx: Tx, owner: Owner, formRevisionId: string) {
  return tx.businessReceptionFormSelection.upsert({
    where: { businessId: owner.businessId },
    create: { businessId: owner.businessId, formRevisionId, selectedByUserId: owner.ownerUserId },
    update: { formRevisionId, selectedByUserId: owner.ownerUserId },
  });
}

/** Publish immutable localized content. Taking receptionist calls remains a separate policy. */
export async function publishBusinessReceptionForm(
  db: FormDb,
  input: Owner & { variants: unknown; choiceLists?: unknown; selectForReception?: boolean },
): Promise<PublishResult> {
  let content: ReturnType<typeof normalizePublication>;
  try {
    content = normalizePublication(input);
  } catch {
    return { status: 'invalid' };
  }
  const { id: formId, version: formVersion } = content.variants.en;
  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return { status: 'unavailable' };
    const key = { businessId: input.businessId, formId, formVersion };
    const current = await tx.businessReceptionFormRevision.findUnique({
      where: { businessId_formId_formVersion: key },
    });
    if (
      current &&
      (stableJson(current.variants) !== stableJson(content.variants) ||
        stableJson(current.choiceLists) !== stableJson(content.choiceLists))
    )
      return { status: 'conflict' };

    const revision =
      current ??
      (await tx.businessReceptionFormRevision.create({
        data: { ...key, ...content, publishedByUserId: input.ownerUserId },
      }));
    const selection =
      input.selectForReception === true
        ? await selectRevision(tx, input, revision.id)
        : await tx.businessReceptionFormSelection.findUnique({ where: { businessId: input.businessId } });
    return {
      status: 'published',
      ...selectionView(revision),
      selected: selection?.formRevisionId === revision.id && selection.selectedByUserId === input.ownerUserId,
    };
  });
}

export async function getBusinessReceptionFormSelection(db: FormDb, owner: Owner): Promise<SelectionResult> {
  return db.$transaction(
    async (tx) => {
      if (!(await verifyBusinessReceptionFormOwner(tx, owner))) return { status: 'unavailable' };
      const selected = await tx.businessReceptionFormSelection.findFirst({
        where: { businessId: owner.businessId, selectedByUserId: owner.ownerUserId },
        select: { formRevision: { select: selectedFields } },
      });
      return { status: 'selected', selection: selected ? selectionView(selected.formRevision) : null };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

export async function setBusinessReceptionFormSelection(
  db: FormDb,
  input: Owner & { formRevisionId: string | null },
): Promise<SelectionResult> {
  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return { status: 'unavailable' };
    if (input.formRevisionId === null) {
      await tx.businessReceptionFormSelection.deleteMany({ where: { businessId: input.businessId } });
      return { status: 'selected', selection: null };
    }
    const revision = await tx.businessReceptionFormRevision.findUnique({
      where: { businessId_id: { businessId: input.businessId, id: input.formRevisionId } },
      select: selectedFields,
    });
    if (!revision) return { status: 'unavailable' };
    await selectRevision(tx, input, revision.id);
    return { status: 'selected', selection: selectionView(revision) };
  });
}

// Match the current rental, owner, policy, runtime and exact activated call in the same snapshot.
// Writes lock in owner → business → agent order before taking the use, rental and policy locks.
async function callBinding(tx: Tx, { route, use }: Call, lock = false) {
  const runtime = route.runtimeLeaseToken;
  if (
    !runtime ||
    !use.id ||
    !use.useToken ||
    route.businessId !== use.businessId ||
    route.generation !== use.generation ||
    runtime !== use.runtimeLeaseToken
  )
    return null;

  const [authorized] = await tx.$queryRaw<Array<{ id: string }>>`
    WITH verified_owner AS MATERIALIZED (
      SELECT "id" FROM "User" WHERE "id" = ${route.ownerUserId} AND "isVerified"
      ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
    ), owned_business AS MATERIALIZED (
      SELECT business."id"
      FROM "Business" business
      JOIN verified_owner ON verified_owner."id" = business."userId"
      WHERE business."id" = ${route.businessId} AND business."onboardedAt" IS NOT NULL
      ${lock ? Prisma.sql`FOR SHARE OF business` : Prisma.empty}
    ), live_agent AS MATERIALIZED (
      SELECT agent."businessId"
      FROM "BusinessAgent" agent
      JOIN owned_business ON owned_business."id" = agent."businessId"
      WHERE agent."ownerUserId" = ${route.ownerUserId}
        AND agent."profileName" = ${route.profileName}
        AND agent."profileVersion" = ${businessHermesProfileVersion}
        AND agent."generation" = ${route.generation}
        AND agent."leaseToken" = ${runtime}
        AND agent."status" = 'READY' AND agent."readyAt" IS NOT NULL
      ${lock ? Prisma.sql`FOR SHARE OF agent` : Prisma.empty}
    ), bound_call AS MATERIALIZED (
      SELECT call_use."id", call_use."expiresAt"
      FROM live_agent agent
      JOIN "BusinessPhoneNumber" rental ON rental."businessId" = agent."businessId"
        AND rental."id" = ${route.phoneNumberId} AND rental."status" = 'ACTIVE' AND rental."provider" = 'plivo'
      JOIN "ReceptionRule" rule ON rule."businessId" = agent."businessId"
        AND rule."enabled" AND rule."updatedBy" = ${route.ownerUserId} AND rule."version" = ${route.policyVersion}
      JOIN "BusinessAgentUse" call_use ON call_use."businessId" = agent."businessId"
        AND call_use."id" = ${use.id} AND call_use."kind" = 'CALL' AND call_use."status" = 'ACTIVE'
        AND call_use."generation" = ${route.generation}
        AND call_use."useToken" = ${use.useToken} AND call_use."runtimeLeaseToken" = ${runtime}
      ${lock ? Prisma.sql`FOR SHARE OF rental, rule, call_use` : Prisma.empty}
    )
    SELECT "id" FROM bound_call WHERE "expiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
  `;
  return authorized ? businessReceptionCallBindingHash({ route, use }) : null;
}

/** Stable identity for a server-issued call binding without storing its runtime tokens. */
export function businessReceptionCallBindingHash({ route, use }: Call) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        route.businessId,
        route.phoneNumberId,
        route.ownerUserId,
        route.profileName,
        route.generation,
        route.policyVersion,
        route.runtimeLeaseToken,
        use.id,
        use.useToken,
      ]),
    )
    .digest('hex');
}

/** Verify the activated call and lock the live authority for a tenant mutation. */
export function verifyBusinessReceptionCallBinding(tx: Tx, input: Call) {
  return callBinding(tx, input, true);
}

async function loadIntake(tx: Tx, useId: string) {
  return tx.businessReceptionFormIntake.findUnique({
    where: { callUseId: useId },
    include: { formRevision: true },
  });
}

type Intake = NonNullable<Awaited<ReturnType<typeof loadIntake>>>;

function matchesIntake(intake: Intake, { route }: Call, bindingHash: string) {
  return intake.businessId === route.businessId && intake.callBindingHash === bindingHash;
}

async function loadSelection(tx: Tx, route: BusinessReceptionRoute) {
  const selection = await tx.businessReceptionFormSelection.findFirst({
    where: { businessId: route.businessId, selectedByUserId: route.ownerUserId },
    include: { formRevision: true },
  });
  return selection?.formRevision ?? null;
}

export function localizeBusinessReceptionForm(row: Revision, language: ChintuLanguage): Localized | null {
  const definition = (row.variants as unknown as Record<ChintuLanguage, FormDefinition>)[language];
  const choiceLists = (row.choiceLists as unknown as Record<ChintuLanguage, FormChoiceLists>)[language];
  if (!definition || !choiceLists) return null;
  return { definition, choiceLists };
}

/** Lock the pinned intake after proving the exact active caller binding. */
export async function lockBusinessReceptionFormCallIntake(tx: Tx, input: Call) {
  const hash = await callBinding(tx, input, true);
  if (!hash) return null;
  const [row] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "BusinessReceptionFormIntake"
    WHERE "callUseId" = ${input.use.id} AND "businessId" = ${input.route.businessId} AND "callBindingHash" = ${hash}
    FOR UPDATE
  `;
  return row ? loadIntake(tx, input.use.id) : null;
}

function formSnapshot(
  row: Revision,
  language: ChintuLanguage,
  intake?: Intake,
): ReceptionFormSnapshot | null {
  const localized = localizeBusinessReceptionForm(row, language);
  if (!localized) return null;
  return {
    ...localized,
    formRevisionId: row.id,
    intakeId: intake?.id ?? null,
    language,
    revision: intake?.revision ?? 0,
    answers: (intake?.answers ?? {}) as FormAnswers,
    status: intake?.status ?? 'DRAFT',
    receiptId: intake?.receiptId ?? null,
  };
}

/** Both channels commit validated answers through the same revision fence and receipt. */
export function persistBusinessReceptionFormSubmission(
  tx: Tx,
  { id, revision }: { id: string; revision: number },
  answers: FormAnswers,
) {
  return tx.businessReceptionFormIntake.updateMany({
    where: { id, revision, status: 'DRAFT' },
    data: {
      revision: { increment: 1 },
      answers,
      status: 'SUBMITTED',
      receiptId: randomUUID(),
      submittedAt: new Date(),
    },
  });
}

/** Read the pinned revision when a draft exists, or preview the current selection without taking locks. */
export async function readBusinessReceptionFormOptions(
  db: FormDb,
  input: Call & { language: ChintuLanguage },
): Promise<ReceptionFormSnapshot | null> {
  return db.$transaction(
    async (tx) => {
      const hash = await callBinding(tx, input);
      if (!hash) return null;
      const intake = await loadIntake(tx, input.use.id);
      if (intake && !matchesIntake(intake, input, hash)) return null;
      const revision = intake?.formRevision ?? (await loadSelection(tx, input.route));
      return revision ? formSnapshot(revision, input.language, intake ?? undefined) : null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Open a single draft only for the exact revision the caller was offered. */
export async function openBusinessReceptionForm(
  db: FormDb,
  input: Call & { language: ChintuLanguage; formRevisionId: string },
): Promise<ReceptionFormSnapshot | null> {
  return db.$transaction(async (tx) => {
    const hash = await callBinding(tx, input, true);
    if (!hash) return null;
    const previous = await loadIntake(tx, input.use.id);
    if (previous) {
      return previous.formRevisionId === input.formRevisionId && matchesIntake(previous, input, hash)
        ? formSnapshot(previous.formRevision, input.language, previous)
        : null;
    }
    const revision = await loadSelection(tx, input.route);
    if (!revision || revision.id !== input.formRevisionId || !formSnapshot(revision, input.language))
      return null;
    await tx.businessReceptionFormIntake.createMany({
      data: {
        businessId: input.route.businessId,
        formRevisionId: revision.id,
        callUseId: input.use.id,
        callBindingHash: hash,
        language: input.language,
        answers: {},
      },
      skipDuplicates: true,
    });
    const intake = await loadIntake(tx, input.use.id);
    return intake?.formRevisionId === revision.id && matchesIntake(intake, input, hash)
      ? formSnapshot(revision, input.language, intake)
      : null;
  });
}

type RevisionChange = Call & { expectedRevision: number; language?: ChintuLanguage };

async function readMutationSnapshot(tx: Tx, input: RevisionChange, hash: string) {
  const intake = await loadIntake(tx, input.use.id);
  if (!intake || !matchesIntake(intake, input, hash)) return null;
  const pinned = languages.safeParse(intake.language);
  if (!pinned.success) return null;
  const form = formSnapshot(intake.formRevision, input.language ?? pinned.data, intake);
  return form ? { intake, form } : null;
}

async function changeIntake(
  db: FormDb,
  input: RevisionChange,
  change: { fieldId: string; value: unknown } | null,
): Promise<Mutation> {
  return db.$transaction(async (tx) => {
    const hash = await callBinding(tx, input, true);
    const current = hash ? await readMutationSnapshot(tx, input, hash) : null;
    if (!hash || !current) return { status: 'unavailable' };
    const { intake, form } = current;
    if (
      !change &&
      form.status === 'SUBMITTED' &&
      form.receiptId &&
      form.revision === input.expectedRevision + 1
    )
      return { status: 'submitted', form };
    if (form.status !== 'DRAFT' || form.revision !== input.expectedRevision) {
      return { status: 'conflict', form };
    }

    const field = change ? form.definition.fields.find(({ id }) => id === change.fieldId) : undefined;
    if (change && (!field || !isFormFieldVisible(field, form.answers))) {
      return { status: 'invalid', issues: [{ fieldId: change.fieldId, code: 'invalid' }] };
    }
    const validated = validateFormAnswers(
      form.definition,
      change ? { ...form.answers, [change.fieldId]: change.value } : form.answers,
      form.choiceLists,
    );
    const issues = change
      ? validated.issues.filter(({ fieldId }) => fieldId === change.fieldId)
      : validated.issues;
    if (issues.length) return { status: 'invalid', issues };
    const clearingOptional = change?.value === null && field && !field.required;
    if (change && !clearingOptional && !Object.hasOwn(validated.answers, change.fieldId)) {
      return { status: 'invalid', issues: [{ fieldId: change.fieldId, code: 'invalid' }] };
    }

    const { count } = change
      ? await tx.businessReceptionFormIntake.updateMany({
          where: { id: intake.id, revision: input.expectedRevision, status: 'DRAFT' },
          data: { revision: { increment: 1 }, answers: validated.answers },
        })
      : await persistBusinessReceptionFormSubmission(tx, intake, validated.answers);
    const latest = await readMutationSnapshot(tx, input, hash);
    if (!latest) return { status: 'unavailable' };
    if (count === 1) return { status: change ? 'updated' : 'submitted', form: latest.form };
    if (
      !change &&
      latest.form.status === 'SUBMITTED' &&
      latest.form.receiptId &&
      latest.form.revision === input.expectedRevision + 1
    )
      return { status: 'submitted', form: latest.form };
    return { status: 'conflict', form: latest.form };
  });
}

/** Apply a field the caller already confirmed, using the canonical validator. */
export async function updateBusinessReceptionForm(
  db: FormDb,
  input: RevisionChange & { fieldId: string; value: unknown },
) {
  return changeIntake(db, input, { fieldId: input.fieldId, value: input.value });
}

/** Apply final confirmed submission once, returning the winner's receipt on an exact retry. */
export async function submitBusinessReceptionForm(db: FormDb, input: RevisionChange) {
  return changeIntake(db, input, null);
}
