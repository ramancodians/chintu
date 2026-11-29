import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import type { PrismaClient } from '../../lib/prisma';
import { toWhatsAppRecipient } from './channels/whatsapp-meta';
import type { WhatsAppProviders } from './channels/whatsapp';
import { WhatsAppFlowError, WhatsAppFlowManager } from './whatsapp-flows';

const jobKind = 'chintu_details_form';
const intervalMs = 5_000;
const retryDelayMs = 30_000;
const maxAttempts = 3;
const maxAgeMs = 24 * 60 * 60 * 1_000;
const providerId = z.string().regex(/^\d{1,30}$/);
const configSchema = z.object({
  businessId: z.string().min(1).max(255),
  phoneNumberId: providerId,
  flowId: providerId,
  templateName: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
  templateLanguage: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/),
  graphApiVersion: z.string().regex(/^v\d{1,3}\.\d{1,3}$/),
});
const handoffInput = z.object({
  callerNumber: z.string().min(1).max(64),
  callId: z.string().min(1).max(128),
  intakeId: z.string().min(1).max(128),
});
const token = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const jobSchema = z.object({
  kind: z.literal(jobKind),
  phase: z.enum(['pending', 'dispatching', 'accepted', 'rejected', 'unknown']),
  callId: handoffInput.shape.callId,
  intakeId: handoffInput.shape.intakeId,
  flowToken: token,
  routeKey: z.string(),
  phoneNumberId: providerId,
  attempts: z.number().int().nonnegative(),
  nextAttempt: z.number().int().nonnegative(),
});
const templates = z.object({
  data: z.array(
    z.object({
      name: z.string(),
      language: z.string(),
      status: z.string(),
      components: z.array(
        z.object({
          type: z.string(),
          text: z.string().optional(),
          format: z.string().optional(),
          buttons: z.array(z.object({ type: z.string(), flow_id: providerId.optional() })).optional(),
        }),
      ),
    }),
  ),
});
const sendResponse = z.object({
  messages: z.tuple([z.object({ id: z.string().startsWith('wamid.').max(400) })]),
});

type HandoffResult = 'queued' | 'sent' | 'unavailable' | 'unknown';
type Job = z.infer<typeof jobSchema>;
type JobRow = Prisma.MessageGetPayload<{ include: { conversation: true } }>;
type MetaAccounts = Pick<NonNullable<WhatsAppProviders['meta']>, 'status' | 'credentialsFor'>;
type Credentials = NonNullable<Awaited<ReturnType<MetaAccounts['credentialsFor']>>> & { wabaId: string };

type Config = z.input<typeof configSchema> & {
  http?: (url: URL, options: RequestInit) => Promise<Response>;
};

function statusFor(row: JobRow, job: Job): HandoffResult {
  if (job.phase === 'unknown' || job.phase === 'dispatching') return 'unknown';
  if (row.status === 'FAILED' || job.phase === 'rejected') return 'unavailable';
  if (job.phase === 'accepted') return 'sent';
  return 'queued';
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function approvedFlowTemplate(raw: unknown, config: z.output<typeof configSchema>): string | undefined {
  const parsed = templates.safeParse(raw);
  if (!parsed.success) return;
  const approved = parsed.data.data.filter(
    ({ name, language, status }) =>
      name === config.templateName && language === config.templateLanguage && status === 'APPROVED',
  );
  const components = approved.length === 1 ? approved[0]?.components : undefined;
  if (!components) return;
  const body = components.find(({ type }) => type === 'BODY')?.text;
  const buttons = components.find(({ type }) => type === 'BUTTONS')?.buttons;
  const hasStaticTextOnly = components.every(
    ({ type, text, format }) =>
      type === 'BUTTONS' ||
      (['BODY', 'HEADER', 'FOOTER'].includes(type) &&
        (!format || format === 'TEXT') &&
        Boolean(text?.trim()) &&
        !/\{\{|\}\}/.test(text ?? '')),
  );
  if (
    hasStaticTextOnly &&
    body &&
    buttons?.length === 1 &&
    buttons[0]?.type === 'FLOW' &&
    buttons[0].flow_id === config.flowId
  )
    return body;
}

/** Uses the existing Message table as a durable outbox and Meta's wamid for delivery status webhooks. */
export function createChintuWhatsAppHandoff(prisma: PrismaClient, meta: MetaAccounts, options: Config) {
  const config = configSchema.parse(options);
  const http = options.http ?? fetch;
  const routeKey = digest(JSON.stringify(config));
  const scope = {
    businessId: config.businessId,
    channel: 'WHATSAPP' as const,
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<void> | undefined;
  let closed = false;

  function graphUrl(path: string) {
    return new URL(`https://graph.facebook.com/${config.graphApiVersion}/${path}`);
  }

  async function accountCredentials(): Promise<Credentials | null> {
    const account = await meta.status(config.businessId);
    if (
      account?.status !== 'CONNECTED' ||
      account.phoneNumberId !== config.phoneNumberId ||
      !providerId.safeParse(account.wabaId).success ||
      (account.tokenExpiresAt && account.tokenExpiresAt <= new Date())
    )
      return null;
    const sharedWaba = await prisma.whatsAppAccount.findFirst({
      where: { wabaId: account.wabaId, businessId: { not: config.businessId }, status: 'CONNECTED' },
      select: { id: true },
    });
    if (sharedWaba) return null;
    const credentials = await meta.credentialsFor(config.businessId);
    return credentials?.phoneNumberId === account.phoneNumberId && credentials.wabaId === account.wabaId
      ? { ...credentials, wabaId: account.wabaId }
      : null;
  }

  async function checkAssets(credentials: Credentials) {
    const manager = new WhatsAppFlowManager({
      wabaId: credentials.wabaId,
      accessToken: credentials.accessToken,
      graphApiVersion: config.graphApiVersion,
      http,
    });
    const url = graphUrl(`${credentials.wabaId}/message_templates`);
    url.searchParams.set('name', config.templateName);
    url.searchParams.set('language', config.templateLanguage);
    url.searchParams.set('fields', 'name,language,status,components');
    url.searchParams.set('limit', '25');
    const [flow, response] = await Promise.all([
      manager.get(config.flowId),
      http(url, {
        headers: { Authorization: `Bearer ${credentials.accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(7_000),
      }),
    ]);
    if (flow.status !== 'PUBLISHED') return;
    if (response.status === 429 || response.status >= 500) throw new Error('template_check_unavailable');
    if (!response.ok) return;
    return approvedFlowTemplate(await response.json(), config);
  }

  function updatePending(row: JobRow, data: Prisma.MessageUpdateManyMutationInput) {
    return prisma.message.updateMany({
      where: {
        id: row.id,
        status: 'QUEUED',
        updatedAt: row.updatedAt,
        metadata: { path: ['phase'], equals: 'pending' },
      },
      data,
    });
  }

  function reject(row: JobRow, job: Job, reason: string) {
    return updatePending(row, {
      status: 'FAILED',
      failedAt: new Date(),
      failureMessage: reason,
      metadata: { ...job, phase: 'rejected' },
    });
  }

  async function send(row: JobRow, job: Job) {
    if (job.routeKey !== routeKey || Date.now() - row.createdAt.getTime() >= maxAgeMs) {
      await reject(row, job, 'form_handoff_expired_or_reconfigured');
      return;
    }
    if (job.nextAttempt > Date.now()) return;
    let credentials: Credentials | null;
    let body: string | undefined;
    try {
      credentials = await accountCredentials();
      body = credentials ? await checkAssets(credentials) : undefined;
    } catch (error) {
      if (
        (error instanceof WhatsAppFlowError && [400, 404].includes(error.status)) ||
        job.attempts + 1 >= maxAttempts
      ) {
        await reject(row, job, 'form_handoff_asset_check_failed');
      } else {
        await updatePending(row, {
          metadata: { ...job, attempts: job.attempts + 1, nextAttempt: Date.now() + retryDelayMs },
        });
      }
      return;
    }
    if (!credentials || !body) {
      await reject(row, job, 'form_handoff_sender_or_asset_unavailable');
      return;
    }
    // Persist the claim before the external POST. A crash after the claim is an unknown send
    // and must never trigger a second POST, even if no provider response made it to the database.
    const claimed = await updatePending(row, { body, metadata: { ...job, phase: 'dispatching' } });
    if (!claimed.count) return;
    let receipt: string | undefined;
    let rejection: string | undefined;
    try {
      const response = await http(graphUrl(`${credentials.phoneNumberId}/messages`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${credentials.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toWhatsAppRecipient(row.conversation.contactPhone),
          type: 'template',
          template: {
            name: config.templateName,
            language: { code: config.templateLanguage },
            components: [
              {
                type: 'button',
                sub_type: 'flow',
                index: '0',
                parameters: [{ type: 'action', action: { flow_token: job.flowToken } }],
              },
            ],
          },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const parsed = sendResponse.safeParse(await response.json());
        if (parsed.success) receipt = parsed.data.messages[0].id;
      } else if (
        response.status >= 400 &&
        response.status < 500 &&
        ![408, 409, 425].includes(response.status)
      ) {
        rejection = `meta_http_${response.status}`;
      }
    } catch {
      // Transport failure is ambiguous. Persist the outcome without retrying the POST.
    }
    const finished = new Date();
    await prisma.$transaction([
      prisma.message.update({
        where: { id: row.id },
        data: {
          status: receipt ? 'SENT' : 'FAILED',
          providerMessageId: receipt,
          sentAt: receipt ? finished : undefined,
          failedAt: receipt ? undefined : finished,
          failureMessage: receipt ? undefined : (rejection ?? 'meta_receipt_unconfirmed'),
          metadata: { ...job, phase: receipt ? 'accepted' : rejection ? 'rejected' : 'unknown' },
        },
      }),
      prisma.conversation.updateMany({
        where: { id: row.conversationId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: finished } }] },
        data: { lastMessageAt: finished },
      }),
    ]);
  }

  async function drain() {
    const rows = await prisma.message.findMany({
      where: {
        status: 'QUEUED',
        direction: 'OUTBOUND',
        conversation: scope,
        AND: [
          { metadata: { path: ['kind'], equals: jobKind } },
          { metadata: { path: ['phase'], equals: 'pending' } },
          { metadata: { path: ['nextAttempt'], lte: Date.now() } },
        ],
      },
      include: { conversation: true },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });
    const results = await Promise.allSettled(
      rows.map(async (row) => {
        const job = jobSchema.safeParse(row.metadata);
        if (job.success) await send(row, job.data);
      }),
    );
    if (results.some((result) => result.status === 'rejected')) throw new Error('outbox_drain_failed');
  }

  function runPending(): Promise<void> {
    if (closed) return Promise.resolve();
    active ??= drain().finally(() => {
      active = undefined;
    });
    return active;
  }

  function kick() {
    void runPending().catch(() => console.warn('[chintu:whatsapp-handoff] outbox_drain_failed'));
  }

  function start(): void {
    if (timer || closed) return;
    timer = setInterval(kick, intervalMs);
    timer.unref();
    kick();
  }

  async function close(): Promise<void> {
    closed = true;
    if (timer) clearInterval(timer);
    await active?.catch(() => undefined);
  }

  async function queueDetailsForm(input: z.input<typeof handoffInput>): Promise<HandoffResult> {
    const value = handoffInput.safeParse(input);
    if (!value.success) return 'unavailable';
    const { callerNumber, callId, intakeId } = value.data;
    const phone = normalizePlivoCallerNumber(callerNumber);
    if (!phone) return 'unavailable';
    const id = `chintu_details_${digest(JSON.stringify([config.businessId, intakeId]))}`;
    const existing = await prisma.message.findUnique({ where: { id }, include: { conversation: true } });
    if (existing) {
      const job = jobSchema.safeParse(existing.metadata);
      return job.success &&
        existing.conversation.businessId === config.businessId &&
        existing.conversation.contactPhone === phone &&
        job.data.intakeId === intakeId
        ? statusFor(existing, job.data)
        : 'unavailable';
    }
    if (!(await accountCredentials())) return 'unavailable';
    const job: Job = {
      kind: jobKind,
      phase: 'pending',
      callId,
      intakeId,
      phoneNumberId: config.phoneNumberId,
      flowToken: randomBytes(24).toString('base64url'),
      routeKey,
      attempts: 0,
      nextAttempt: 0,
    };
    const queued = await prisma.$transaction(async (tx) => {
      const contact = { ...scope, contactPhone: phone };
      await tx.conversation.createMany({ data: contact, skipDuplicates: true });
      const conversation = await tx.conversation.findUniqueOrThrow({
        where: { businessId_channel_contactPhone: contact },
        select: { id: true },
      });
      const created = await tx.message.createMany({
        data: {
          id,
          conversationId: conversation.id,
          author: 'SYSTEM',
          direction: 'OUTBOUND',
          status: 'QUEUED',
          body: 'Chintu details form',
          metadata: job,
        },
        skipDuplicates: true,
      });
      if (created.count) {
        const queuedAt = new Date();
        await tx.conversation.updateMany({
          where: { id: conversation.id, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: queuedAt } }] },
          data: { lastMessageAt: queuedAt, status: 'OPEN', closedAt: null },
        });
        return 'queued';
      }
      const row = await tx.message.findUniqueOrThrow({ where: { id }, include: { conversation: true } });
      const saved = jobSchema.safeParse(row.metadata);
      return row.conversationId === conversation.id && saved.success
        ? statusFor(row, saved.data)
        : 'unavailable';
    });
    if (queued === 'queued' && timer) kick();
    return queued;
  }

  async function findDetailsFormRequest(input: {
    businessId: string;
    phoneNumberId: string;
    callerNumber: string;
    flowToken: string;
  }): Promise<{ messageId: string; conversationId: string; intakeId: string } | null> {
    const phone = normalizePlivoCallerNumber(input.callerNumber);
    if (
      !phone ||
      input.businessId !== config.businessId ||
      input.phoneNumberId !== config.phoneNumberId ||
      !token.safeParse(input.flowToken).success
    )
      return null;
    const row = await prisma.message.findFirst({
      where: {
        direction: 'OUTBOUND',
        conversation: { ...scope, contactPhone: phone },
        AND: [
          { metadata: { path: ['kind'], equals: jobKind } },
          { metadata: { path: ['flowToken'], equals: input.flowToken } },
        ],
      },
      select: { id: true, conversationId: true, metadata: true },
    });
    const job = jobSchema.safeParse(row?.metadata);
    if (
      !row ||
      !job.success ||
      job.data.phoneNumberId !== input.phoneNumberId ||
      ['pending', 'rejected'].includes(job.data.phase)
    )
      return null;
    return { messageId: row.id, conversationId: row.conversationId, intakeId: job.data.intakeId };
  }

  return { queueDetailsForm, findDetailsFormRequest, runPending, start, close };
}
