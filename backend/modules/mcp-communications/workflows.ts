import { z } from 'zod';
import type { CommunicationWorkflowRule, PrismaClient } from '../../generated/prisma/client';
import { localDateOf, startOfLocalDay, zonedParts } from '../business/time';
import {
  McpDomainError,
  type McpModuleContribution,
  type McpPrincipal,
  type McpScope,
} from '../mcp/contracts';
import { missedCallWhere } from './calling';
import {
  id,
  pageLimit,
  readTool,
  requireAssignableUser,
  stalePreview,
  writeOperation,
  writeTool,
} from './context';

const businessWrite = 'biz:business:write' as const;
const trigger = z.enum([
  'BOOKING_REMINDER',
  'WAITLIST_OFFER',
  'PAYMENT_CONFIRMATION',
  'MISSED_CALL_CALLBACK',
]);
const ruleStatus = z.enum(['DRAFT', 'ACTIVE', 'PAUSED']);
const settings = z
  .object({
    assigned_user_id: id,
    max_per_day: z.number().int().min(1).max(30),
    due_in_minutes: z
      .number()
      .int()
      .min(5)
      .max(7 * 1440),
    booking_notice_minutes: z
      .number()
      .int()
      .min(5)
      .max(7 * 1440)
      .nullable(),
    quiet_from_minute: z.number().int().min(0).max(1439).nullable(),
    quiet_to_minute: z.number().int().min(0).max(1439).nullable(),
    timezone: z.string(),
  })
  .strict();
const ruleInput = settings
  .omit({ timezone: true })
  .extend({ name: z.string().trim().min(1).max(120), trigger, status: ruleStatus });
const workflowCommand = ruleInput.extend({ version: z.number().int().nonnegative(), timezone: z.string() });

export function workflowWorkerEnabled() {
  return process.env.D10_LITE_MCP_WORKFLOW_WORKER === 'true';
}

function validateRule(input: z.output<typeof ruleInput>) {
  if ((input.trigger === 'BOOKING_REMINDER') !== (input.booking_notice_minutes !== null))
    throw new McpDomainError('INVALID_ARGUMENT', 'Set booking notice minutes only for booking reminders.');
  if (
    (input.quiet_from_minute === null) !== (input.quiet_to_minute === null) ||
    (input.quiet_from_minute !== null && input.quiet_from_minute === input.quiet_to_minute)
  )
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Provide two distinct quiet-hours endpoints or clear them both.',
    );
  if (input.status === 'ACTIVE' && !workflowWorkerEnabled())
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'The workflow worker is disabled. Save the rule as DRAFT or PAUSED.',
    );
}

function taskAssigneeScopes(event: z.output<typeof trigger>): McpScope[] {
  const scopes: McpScope[] = ['biz:customers:read'];
  if (event === 'BOOKING_REMINDER' || event === 'WAITLIST_OFFER') scopes.push('biz:bookings:read');
  if (event === 'PAYMENT_CONFIRMATION') scopes.push('biz:billing:read');
  return scopes;
}

function ruleView(row: CommunicationWorkflowRule) {
  return {
    rule_id: row.id,
    name: row.name,
    trigger: row.trigger,
    status: row.status,
    settings: row.settings,
    version: row.version,
    updated_at: row.updatedAt.toISOString(),
  };
}

const workflowAction = 'create_internal_review_task';

export function createWorkflowContribution(): Required<McpModuleContribution> {
  return {
    mcpTools: [
      readTool({
        name: 'list_workflow_runs',
        title: 'List workflow policies and runs',
        description:
          'List communication workflow rules and verified run history from this business. A run creates a review task, and never sends messages by itself.',
        schema: z.object({ rule_id: id.optional(), limit: pageLimit }).strict(),
        handler: async ({ prisma, principal }, input) => {
          const businessId = principal.businessId;
          const [rules, rows] = await Promise.all([
            prisma.communicationWorkflowRule.findMany({
              where: { businessId, id: input.rule_id },
              orderBy: { trigger: 'asc' },
            }),
            prisma.communicationWorkflowRun.findMany({
              where: { businessId, ruleId: input.rule_id },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: input.limit + 1,
            }),
          ]);
          return {
            worker_enabled: workflowWorkerEnabled(),
            action: workflowAction,
            rules: rules.map(ruleView),
            runs: rows.slice(0, input.limit).map((row) => ({
              run_id: row.id,
              rule_id: row.ruleId,
              status: row.status,
              task_id: row.detail,
              created_at: row.createdAt.toISOString(),
              finished_at: row.finishedAt?.toISOString() ?? null,
            })),
            truncated: rows.length > input.limit,
          };
        },
      }),
      writeTool({
        name: 'prepare_workflow_rule',
        title: 'Prepare communication follow-up workflow',
        description:
          'Preview creating, activating, editing or pausing a workflow rule. The current worker creates internal tasks for an owner-approved audience and sends zero messages automatically.',
        ownerOnly: true,
        requiredScopes: [businessWrite],
        schema: ruleInput.extend({ idempotency_key: id }),
        handler: async ({ prisma, principal, prepareOperation }, { idempotency_key, ...input }) => {
          validateRule(input);
          const current = await prisma.communicationWorkflowRule.findUnique({
            where: { businessId_trigger: { businessId: principal.businessId, trigger: input.trigger } },
          });
          await requireAssignableUser(
            prisma,
            principal,
            input.assigned_user_id,
            taskAssigneeScopes(input.trigger),
          );
          return prepareOperation({
            action: 'COMMUNICATION_WORKFLOW_RULE',
            idempotencyKey: idempotency_key,
            command: { ...input, version: current?.version ?? 0, timezone: principal.timezone },
            preview: {
              action: workflowAction,
              previous: current ? ruleView(current) : null,
              next: input,
              timezone: principal.timezone,
              worker_enabled: workflowWorkerEnabled(),
              pause_effect:
                'Prevents future rule runs. Existing review tasks remain open until the team resolves them.',
            },
          });
        },
      }),
    ],
    mcpOperations: [
      writeOperation({
        action: 'COMMUNICATION_WORKFLOW_RULE',
        schema: workflowCommand,
        ownerOnly: true,
        requiredScopes: [businessWrite],
        execute: async (tx, principal, { version, name, trigger: eventTrigger, status, ...config }) => {
          validateRule({ name, trigger: eventTrigger, status, ...config });
          const key = { businessId: principal.businessId, trigger: eventTrigger };
          const previous = await tx.communicationWorkflowRule.findUnique({
            where: { businessId_trigger: key },
          });
          if ((previous?.version ?? 0) !== version || principal.timezone !== config.timezone)
            stalePreview('The workflow policy or timezone changed.');
          await requireAssignableUser(
            tx,
            principal,
            config.assigned_user_id,
            taskAssigneeScopes(eventTrigger),
          );
          const data = { name, status, settings: config, updatedBy: principal.subjectUserId };
          const row = await tx.communicationWorkflowRule.upsert({
            where: { businessId_trigger: key },
            create: { ...key, ...data },
            update: { ...data, version: { increment: 1 } },
          });
          return { rule: ruleView(row), action: workflowAction };
        },
      }),
    ],
  };
}

interface TaskEvent {
  key: string;
  title: string;
  details: string;
  bookingId?: string;
  customerId?: string;
  callId?: string;
}

export function inQuietHours(minute: number, start: number | null, end: number | null) {
  if (start === null || end === null) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

async function workflowEvents(
  prisma: PrismaClient,
  rule: CommunicationWorkflowRule,
  config: z.output<typeof settings>,
  now: Date,
): Promise<TaskEvent[]> {
  const businessId = rule.businessId;
  const eventFloor = new Date(Math.max(rule.updatedAt.getTime(), now.getTime() - 7 * 86_400_000));
  const seen = await prisma.communicationWorkflowRun.findMany({
    where: { businessId, ruleId: rule.id, createdAt: { gte: new Date(now.getTime() - 8 * 86_400_000) } },
    select: { eventKey: true },
  });
  const alreadyRun = new Set(seen.map((row) => row.eventKey));
  const limit = config.max_per_day + alreadyRun.size;
  if (rule.trigger === 'BOOKING_REMINDER' && config.booking_notice_minutes !== null) {
    const rows = await prisma.booking.findMany({
      where: {
        businessId,
        status: { in: ['SCHEDULED', 'CONFIRMED'] },
        startsAt: { gt: now, lte: new Date(now.getTime() + config.booking_notice_minutes * 60_000) },
      },
      orderBy: { startsAt: 'asc' },
      take: limit,
      select: { id: true, customerId: true, scheduleVersion: true, startsAt: true },
    });
    return rows
      .map((row) => ({
        key: `booking:${row.id}:${row.scheduleVersion}`,
        title: 'Review booking reminder',
        details: `Review the booking starting ${row.startsAt.toISOString()} and send a reminder if appropriate.`,
        bookingId: row.id,
        customerId: row.customerId,
      }))
      .filter((event) => !alreadyRun.has(event.key));
  }
  if (rule.trigger === 'WAITLIST_OFFER') {
    const rows = await prisma.booking.findMany({
      where: {
        businessId,
        status: 'CANCELLED',
        cancelledAt: { gte: eventFloor, lte: now },
        startsAt: { gt: now },
      },
      orderBy: { startsAt: 'asc' },
      take: limit,
      select: { id: true, serviceId: true, startsAt: true },
    });
    const upcoming = rows.filter((row) => !alreadyRun.has(`waitlist:${row.id}`));
    const queue: TaskEvent[] = [];
    for (const row of upcoming.slice(0, config.max_per_day)) {
      const day = localDateOf(row.startsAt, config.timezone);
      const match = await prisma.waitlistEntry.findFirst({
        where: {
          businessId,
          status: 'WAITING',
          fromLocal: { lte: day },
          toLocal: { gte: day },
          OR: [{ serviceId: null }, { serviceId: row.serviceId }],
        },
        select: { id: true },
      });
      if (match)
        queue.push({
          key: `waitlist:${row.id}`,
          title: 'Review a newly available slot',
          details: `Check current availability for ${row.startsAt.toISOString()} before offering it to an eligible waitlist customer.`,
          bookingId: row.id,
        });
    }
    return queue;
  }
  if (rule.trigger === 'PAYMENT_CONFIRMATION') {
    const rows = await prisma.payment.findMany({
      where: {
        businessId,
        status: 'PAID',
        providerPaymentId: { not: null },
        paidAt: { gte: eventFloor, lte: now },
      },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, receiptNumber: true },
    });
    return rows
      .map((row) => ({
        key: `payment:${row.id}`,
        title: 'Review confirmed payment',
        details: `Provider-confirmed receipt ${row.receiptNumber}. Review whether to notify the customer.`,
      }))
      .filter((event) => !alreadyRun.has(event.key));
  }
  if (rule.trigger === 'MISSED_CALL_CALLBACK') {
    const calls = await prisma.call.findMany({
      where: { ...missedCallWhere, businessId, completedAt: { gte: eventFloor, lte: now } },
      orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    });
    return calls
      .map((call) => ({
        key: `callback:${call.id}`,
        title: 'Return a verified missed call',
        details: 'Check the linked call for the customer’s number and call outcome.',
        callId: call.id,
      }))
      .filter((event) => !alreadyRun.has(event.key));
  }
  return [];
}

export async function runWorkflowTasks(prisma: PrismaClient, now = new Date()) {
  if (!workflowWorkerEnabled()) return;
  const rules = await prisma.communicationWorkflowRule.findMany({
    where: { status: 'ACTIVE' },
    orderBy: { id: 'asc' },
  });
  for (const rule of rules) {
    try {
      const parsed = settings.safeParse(rule.settings);
      const event = trigger.safeParse(rule.trigger);
      if (!parsed.success || !event.success) continue;
      const config = parsed.data;
      const time = zonedParts(now, config.timezone);
      if (inQuietHours(time.hour * 60 + time.minute, config.quiet_from_minute, config.quiet_to_minute))
        continue;
      const events = await workflowEvents(prisma, rule, config, now);
      if (!events.length) continue;

      await prisma.$transaction(async (tx) => {
        const [current, business, businessSettings] = await Promise.all([
          tx.communicationWorkflowRule.findFirst({
            where: { id: rule.id, businessId: rule.businessId, status: 'ACTIVE', version: rule.version },
          }),
          tx.business.findUnique({ where: { id: rule.businessId }, select: { userId: true } }),
          tx.businessSettings.findUnique({
            where: { businessId: rule.businessId },
            select: { timezone: true },
          }),
        ]);
        if (
          !current ||
          business?.userId !== rule.updatedBy ||
          (businessSettings?.timezone && config.timezone !== businessSettings.timezone)
        )
          return;
        const principal: McpPrincipal = {
          businessId: rule.businessId,
          businessOwnerUserId: business.userId,
          subjectUserId: business.userId,
          clientId: 'workflow_worker',
          grantId: 'workflow_worker',
          scopes: [],
          timezone: config.timezone,
        };
        await requireAssignableUser(tx, principal, config.assigned_user_id, taskAssigneeScopes(event.data));
        const key = { businessId: rule.businessId, ruleId: rule.id };
        const count = await tx.communicationWorkflowRun.count({
          where: {
            ...key,
            createdAt: { gte: startOfLocalDay(localDateOf(now, config.timezone), config.timezone) },
          },
        });
        for (const event of events.slice(0, Math.max(config.max_per_day - count, 0))) {
          const runKey = { ...key, eventKey: event.key };
          if (
            await tx.communicationWorkflowRun.findUnique({
              where: { businessId_ruleId_eventKey: runKey },
              select: { id: true },
            })
          )
            continue;
          const taskData = {
            businessId: rule.businessId,
            title: event.title,
            details: event.details,
            assignedUserId: config.assigned_user_id,
            dueAt: new Date(now.getTime() + config.due_in_minutes * 60_000),
            bookingId: event.bookingId,
            customerId: event.customerId,
            callId: event.callId,
            createdBy: rule.updatedBy,
            updatedBy: rule.updatedBy,
          };
          const task = event.callId
            ? await tx.salesTask.upsert({
                where: { businessId_callId: { businessId: rule.businessId, callId: event.callId } },
                update: {},
                create: taskData,
              })
            : await tx.salesTask.create({ data: taskData });
          await tx.communicationWorkflowRun.create({
            data: { ...runKey, status: 'TASK_READY_FOR_REVIEW', detail: task.id, finishedAt: now },
          });
        }
      });
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error ? error.code : 'TEMPORARILY_UNAVAILABLE';
      console.warn('[communications] workflow scan deferred', { ruleId: rule.id, code });
    }
  }
}
