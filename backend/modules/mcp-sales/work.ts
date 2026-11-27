import { z } from 'zod';
import type { SalesLead, SalesTask } from '../../generated/prisma/client';
import {
  McpDomainError,
  requireMcpScope,
  stableJson,
  type McpDb,
  type McpModuleContribution,
  type McpOperationHandler,
  type McpPrincipal,
} from '../mcp/contracts';
import {
  afterCursor,
  dateField,
  found,
  id,
  idempotencyKey,
  iso,
  newestFirst,
  noteText,
  page,
  pageRows,
  requireAssignee,
  resolveCustomerLinks,
  salesTool,
  shortText,
  stale,
  timestamp,
  version,
} from './shared';

const leadStage = z.enum(['NEW', 'CONTACTED', 'BOOKED', 'WON', 'CLOSED']);
const taskStatus = z.enum(['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']);
const sourceName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{0,39}$/);
const nullableId = id.nullable();
const leadFields = z
  .object({
    title: shortText,
    contact_name: shortText.nullable(),
    customer_id: nullableId,
    service_id: nullableId,
    source: sourceName,
    booking_id: nullableId,
    assigned_user_id: nullableId,
    next_step: noteText.nullable(),
    follow_up_at: timestamp.nullable(),
  })
  .strict();
const leadData = leadFields.extend({
  conversation_id: nullableId,
  message_id: nullableId,
  website_inquiry_id: nullableId.default(null),
  stage: leadStage,
});
const leadCreate = leadFields
  .partial()
  .extend({
    title: shortText,
    conversation_id: id.optional(),
    message_id: id.optional(),
    website_inquiry_id: id.optional(),
    ...idempotencyKey,
  })
  .strict();
const leadUpdate = z
  .object({
    lead_id: id,
    expected_version: version,
    changes: leadFields.partial().extend({ stage: leadStage.optional() }).strict(),
    ...idempotencyKey,
  })
  .strict();
const leadCommand = z
  .object({
    existing: z.object({ id, version }).strict().nullable(),
    lead: leadData,
  })
  .strict();
const leadList = z
  .object({
    stage: leadStage.optional(),
    source: sourceName.optional(),
    customer_id: id.optional(),
    assigned_user_id: id.optional(),
    follow_up_before: timestamp.optional(),
    ...page,
  })
  .strict();

const taskFields = z
  .object({
    title: shortText,
    details: noteText.nullable(),
    assigned_user_id: nullableId,
    due_at: timestamp.nullable(),
    customer_id: nullableId,
    conversation_id: nullableId,
    booking_id: nullableId,
    lead_id: nullableId,
  })
  .strict();
const taskData = taskFields.extend({ call_id: nullableId, status: taskStatus });
const taskCreate = taskFields
  .partial()
  .extend({
    title: shortText,
    call_id: nullableId.optional(),
    ...idempotencyKey,
  })
  .strict();
const taskUpdate = z
  .object({
    task_id: id,
    expected_version: version,
    changes: taskFields.partial().extend({ status: taskStatus.optional() }).strict(),
    ...idempotencyKey,
  })
  .strict();
const taskCommand = z
  .object({
    existing: z.object({ id, version }).strict().nullable(),
    task: taskData,
  })
  .strict();
const taskList = z
  .object({
    status: taskStatus.optional(),
    customer_id: id.optional(),
    assigned_user_id: id.optional(),
    due_before: timestamp.optional(),
    ...page,
  })
  .strict();

type LeadData = z.infer<typeof leadData>;
type TaskData = z.infer<typeof taskData>;

function leadFieldsFromRow(row: SalesLead): LeadData {
  return {
    title: row.title,
    contact_name: row.contactName,
    customer_id: row.customerId,
    conversation_id: row.conversationId,
    message_id: row.messageId,
    website_inquiry_id: row.websiteInquiryId,
    service_id: row.serviceId,
    source: row.source,
    stage: row.stage,
    booking_id: row.bookingId,
    assigned_user_id: row.assignedUserId,
    next_step: row.nextStep,
    follow_up_at: iso(row.followUpAt),
  };
}

function taskFieldsFromRow(row: SalesTask): TaskData {
  return {
    title: row.title,
    details: row.details,
    assigned_user_id: row.assignedUserId,
    status: row.status,
    due_at: iso(row.dueAt),
    lead_id: row.leadId,
    customer_id: row.customerId,
    conversation_id: row.conversationId,
    booking_id: row.bookingId,
    call_id: row.callId,
  };
}

function leadView(row: SalesLead, principal: McpPrincipal) {
  const fields = leadFieldsFromRow(row);
  if (!principal.scopes.includes('biz:communications:read')) {
    fields.conversation_id = null;
    fields.message_id = null;
  }
  if (!principal.scopes.includes('biz:website:read')) fields.website_inquiry_id = null;
  if (!principal.scopes.includes('biz:bookings:read')) fields.booking_id = null;
  return {
    id: row.id,
    ...fields,
    version: row.version,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

function taskView(row: SalesTask, principal: McpPrincipal) {
  const fields = taskFieldsFromRow(row);
  if (!principal.scopes.includes('biz:communications:read')) {
    fields.conversation_id = null;
    fields.call_id = null;
  }
  if (!principal.scopes.includes('biz:bookings:read')) fields.booking_id = null;
  return {
    id: row.id,
    ...fields,
    version: row.version,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

async function canManage(db: McpDb, principal: McpPrincipal) {
  return (
    principal.subjectUserId === principal.businessOwnerUserId ||
    Boolean(
      await db.businessMembership.findFirst({
        where: {
          businessId: principal.businessId,
          userId: principal.subjectUserId,
          status: 'ACTIVE',
          role: 'MANAGER',
        },
        select: { id: true },
      }),
    )
  );
}

async function requireTaskAccess(db: McpDb, principal: McpPrincipal, task: SalesTask) {
  if (task.assignedUserId === principal.subjectUserId || task.createdBy === principal.subjectUserId) return;
  if (!(await canManage(db, principal)))
    throw new McpDomainError('NOT_FOUND', 'Task not found in this business.');
}

async function websiteInquiry(db: McpDb, principal: McpPrincipal, inquiryId?: string | null) {
  if (!inquiryId) return null;
  requireMcpScope(principal, 'biz:website:read');
  return found(
    await db.websiteInquiry.findFirst({
      where: { id: inquiryId, businessId: principal.businessId },
      select: { id: true, name: true, serviceId: true, source: true, campaign: true, createdAt: true },
    }),
    'Website inquiry',
  );
}

function websiteAttribution(inquiry: Awaited<ReturnType<typeof websiteInquiry>>) {
  return inquiry
    ? {
        inquiry_id: inquiry.id,
        source: inquiry.source,
        campaign: inquiry.campaign,
        received_at: iso(inquiry.createdAt),
      }
    : null;
}

async function prepareLeadData(
  db: McpDb,
  principal: McpPrincipal,
  fields: LeadData,
  changesAssignee: boolean,
) {
  const contacts = await resolveCustomerLinks(db, principal, fields);
  const inquiry = await websiteInquiry(db, principal, fields.website_inquiry_id);
  if (inquiry && (fields.conversation_id || fields.message_id)) {
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Choose the website inquiry or the conversation as the original source.',
    );
  }
  if (fields.service_id) {
    requireMcpScope(principal, 'biz:business:read');
    found(
      await db.service.findFirst({
        where: { businessId: principal.businessId, id: fields.service_id },
        select: { id: true },
      }),
      'Service',
    );
  }
  if (fields.message_id) {
    if (!contacts.conversation)
      throw new McpDomainError('INVALID_ARGUMENT', 'Select the conversation for this message.');
    found(
      await db.message.findFirst({
        where: { id: fields.message_id, conversationId: contacts.conversation.id, direction: 'INBOUND' },
        select: { id: true },
      }),
      'Inbound message',
    );
  }
  if (fields.stage === 'BOOKED' && !contacts.booking) {
    throw new McpDomainError('INVALID_ARGUMENT', 'Link the booking when marking a lead as booked.');
  }
  if (fields.service_id && contacts.booking?.serviceId && fields.service_id !== contacts.booking.serviceId) {
    throw new McpDomainError('INVALID_ARGUMENT', 'Select the same service as the linked booking.');
  }
  if (changesAssignee) await requireAssignee(db, principal, fields.assigned_user_id);
  return {
    ...fields,
    customer_id: contacts.customer?.id ?? null,
    contact_name:
      contacts.customer?.name ??
      fields.contact_name ??
      contacts.conversation?.contactName ??
      inquiry?.name ??
      null,
    source: inquiry?.source ?? fields.source,
    service_id: fields.service_id ?? contacts.booking?.serviceId ?? null,
  };
}

async function duplicateLead(db: McpDb, businessId: string, data: LeadData) {
  if (data.website_inquiry_id) {
    return db.salesLead.findUnique({
      where: { businessId_websiteInquiryId: { businessId, websiteInquiryId: data.website_inquiry_id } },
    });
  }
  if (!data.conversation_id) return null;
  return db.salesLead.findFirst({
    where: {
      businessId,
      OR: [
        ...(data.message_id ? [{ messageId: data.message_id }] : []),
        { conversationId: data.conversation_id, stage: { in: ['NEW', 'CONTACTED', 'BOOKED'] } },
      ],
    },
    orderBy: newestFirst,
  });
}

async function prepareTaskData(
  db: McpDb,
  principal: McpPrincipal,
  fields: TaskData,
  changesAssignee: boolean,
) {
  const contacts = await resolveCustomerLinks(db, principal, fields);
  if (fields.call_id) {
    requireMcpScope(principal, 'biz:communications:read');
    found(
      await db.call.findFirst({
        where: { businessId: principal.businessId, id: fields.call_id },
        select: { id: true },
      }),
      'Call',
    );
  }
  if (changesAssignee) await requireAssignee(db, principal, fields.assigned_user_id);
  return { ...fields, customer_id: contacts.customer?.id ?? null };
}

const leadAction = 'SALES_LEAD_SAVE';
const taskAction = 'SALES_TASK_SAVE';
const writeScopes = ['biz:customers:read', 'biz:customers:write'] satisfies McpOperationHandler['scopes'];

export const workMcp: McpModuleContribution = {
  mcpTools: [
    salesTool(leadList, {
      name: 'list_leads',
      description:
        'List recorded sales inquiries and next steps, filtered by stage, source, assignee, customer or follow-up time. Returns IDs and versions for updates.',
      scope: 'biz:customers:read',
      handler: async ({ prisma, principal }, args) => {
        const input = leadList.parse(args);
        const rows = await prisma.salesLead.findMany({
          where: {
            businessId: principal.businessId,
            stage: input.stage,
            source: input.source,
            customerId: input.customer_id,
            assignedUserId: input.assigned_user_id,
            followUpAt: input.follow_up_before ? { lte: new Date(input.follow_up_before) } : undefined,
            ...afterCursor(input.cursor),
          },
          orderBy: newestFirst,
          take: input.limit + 1,
        });
        const result = pageRows(rows, input.limit);
        const inquiryIds = result.rows.flatMap((row) => (row.websiteInquiryId ? [row.websiteInquiryId] : []));
        const inquiries =
          principal.scopes.includes('biz:website:read') && inquiryIds.length
            ? await prisma.websiteInquiry.findMany({
                where: { businessId: principal.businessId, id: { in: inquiryIds } },
                select: {
                  id: true,
                  name: true,
                  serviceId: true,
                  source: true,
                  campaign: true,
                  createdAt: true,
                },
              })
            : [];
        const byId = new Map(inquiries.map((inquiry) => [inquiry.id, inquiry]));
        return {
          leads: result.rows.map((row) => ({
            ...leadView(row, principal),
            website_attribution: websiteAttribution(byId.get(row.websiteInquiryId ?? '') ?? null),
          })),
          next_cursor: result.next_cursor,
        };
      },
    }),
    salesTool(leadCreate, {
      name: 'prepare_lead_creation',
      description:
        'Preview a new sales lead from a website inquiry ID, an inbound conversation (optional message ID), or manual input. Reuse an existing lead from that inquiry or active conversation.',
      scope: 'biz:customers:write',
      requiredScopes: ['biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = leadCreate.parse(args);
        if (input.message_id && !input.conversation_id) {
          throw new McpDomainError('INVALID_ARGUMENT', 'Provide the conversation ID for this message.');
        }
        const inquiry = await websiteInquiry(prisma, principal, input.website_inquiry_id);
        const links = await resolveCustomerLinks(prisma, principal, {
          customer_id: input.customer_id ?? null,
          conversation_id: input.conversation_id,
          booking_id: input.booking_id,
        });
        const message =
          links.conversation && !input.message_id
            ? found(
                await prisma.message.findFirst({
                  where: { conversationId: links.conversation.id, direction: 'INBOUND' },
                  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                  select: { id: true },
                }),
                'Inbound message',
              )
            : null;
        const lead = await prepareLeadData(
          prisma,
          principal,
          {
            title: input.title,
            contact_name: input.contact_name ?? null,
            customer_id: links.customer?.id ?? null,
            conversation_id: links.conversation?.id ?? null,
            message_id: input.message_id ?? message?.id ?? null,
            website_inquiry_id: inquiry?.id ?? null,
            service_id: input.service_id ?? inquiry?.serviceId ?? null,
            source: inquiry?.source ?? input.source ?? links.conversation?.channel.toLowerCase() ?? 'manual',
            stage: links.booking ? 'BOOKED' : 'NEW',
            booking_id: input.booking_id ?? null,
            assigned_user_id: input.assigned_user_id ?? null,
            next_step: input.next_step ?? null,
            follow_up_at: input.follow_up_at ?? null,
          },
          true,
        );
        const existing = await duplicateLead(prisma, principal.businessId, lead);
        const website_attribution = websiteAttribution(inquiry);
        if (existing)
          return { status: 'already_exists', lead: leadView(existing, principal), website_attribution };
        return prepareOperation({
          action: leadAction,
          command: { existing: null, lead },
          preview: { lead, website_attribution },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
    salesTool(leadUpdate, {
      name: 'prepare_lead_update',
      description:
        'Preview changes to a lead stage, linked booking, service, source, assignee or follow-up using the version from list_leads.',
      scope: 'biz:customers:write',
      requiredScopes: ['biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = leadUpdate.parse(args);
        if (!Object.keys(input.changes).length)
          throw new McpDomainError('INVALID_ARGUMENT', 'Provide a lead change.');
        const current = found(
          await prisma.salesLead.findFirst({
            where: { businessId: principal.businessId, id: input.lead_id },
          }),
          'Lead',
        );
        if (current.version !== input.expected_version) stale();
        const lead = await prepareLeadData(
          prisma,
          principal,
          { ...leadFieldsFromRow(current), ...input.changes },
          Object.hasOwn(input.changes, 'assigned_user_id'),
        );
        return prepareOperation({
          action: leadAction,
          command: { existing: { id: current.id, version: current.version }, lead },
          preview: { before: leadView(current, principal), after: lead },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
    salesTool(taskList, {
      name: 'list_tasks',
      description:
        'List tasks with assignees, due times and linked records. Owners and managers see the business; members see tasks assigned to them or that they created.',
      scope: 'biz:customers:read',
      handler: async ({ prisma, principal }, args) => {
        const input = taskList.parse(args);
        const manage = await canManage(prisma, principal);
        const rows = await prisma.salesTask.findMany({
          where: {
            businessId: principal.businessId,
            status: input.status,
            assignedUserId: input.assigned_user_id,
            customerId: input.customer_id,
            dueAt: input.due_before ? { lte: new Date(input.due_before) } : undefined,
            AND: [
              afterCursor(input.cursor),
              manage
                ? {}
                : {
                    OR: [{ createdBy: principal.subjectUserId }, { assignedUserId: principal.subjectUserId }],
                  },
            ],
          },
          orderBy: newestFirst,
          take: input.limit + 1,
        });
        const result = pageRows(rows, input.limit);
        return { tasks: result.rows.map((row) => taskView(row, principal)), next_cursor: result.next_cursor };
      },
    }),
    salesTool(taskCreate, {
      name: 'prepare_task_creation',
      description:
        'Preview a team task with an optional due date, assignee and links to a lead, booking, call or conversation. A task does not send a message or place a call.',
      scope: 'biz:customers:write',
      requiredScopes: ['biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = taskCreate.parse(args);
        const task = await prepareTaskData(
          prisma,
          principal,
          {
            title: input.title,
            details: input.details ?? null,
            assigned_user_id: input.assigned_user_id ?? null,
            status: 'OPEN',
            due_at: input.due_at ?? null,
            lead_id: input.lead_id ?? null,
            customer_id: input.customer_id ?? null,
            conversation_id: input.conversation_id ?? null,
            booking_id: input.booking_id ?? null,
            call_id: input.call_id ?? null,
          },
          true,
        );
        if (task.call_id) {
          const existing = await prisma.salesTask.findFirst({
            where: { businessId: principal.businessId, callId: task.call_id },
          });
          if (existing) {
            await requireTaskAccess(prisma, principal, existing);
            return { status: 'already_exists', task: taskView(existing, principal) };
          }
        }
        return prepareOperation({
          action: taskAction,
          command: { existing: null, task },
          preview: { task },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
    salesTool(taskUpdate, {
      name: 'prepare_task_update',
      description:
        'Preview edits, reassignment, completion or cancellation of a team task using its current version.',
      scope: 'biz:customers:write',
      requiredScopes: ['biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = taskUpdate.parse(args);
        if (!Object.keys(input.changes).length)
          throw new McpDomainError('INVALID_ARGUMENT', 'Provide a task change.');
        const current = found(
          await prisma.salesTask.findFirst({
            where: { businessId: principal.businessId, id: input.task_id },
          }),
          'Task',
        );
        await requireTaskAccess(prisma, principal, current);
        if (current.version !== input.expected_version) stale();
        const task = await prepareTaskData(
          prisma,
          principal,
          { ...taskFieldsFromRow(current), ...input.changes },
          Object.hasOwn(input.changes, 'assigned_user_id'),
        );
        return prepareOperation({
          action: taskAction,
          command: { existing: { id: current.id, version: current.version }, task },
          preview: { before: taskView(current, principal), after: task },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
  ],
  mcpOperations: [
    {
      action: leadAction,
      scopes: writeScopes,
      execute: async (tx, principal, raw) => {
        const { existing, lead } = leadCommand.parse(raw);
        const current = existing
          ? found(
              await tx.salesLead.findFirst({ where: { businessId: principal.businessId, id: existing.id } }),
              'Lead',
            )
          : null;
        if (current && current.version !== existing?.version) stale();
        const checked = await prepareLeadData(
          tx,
          principal,
          lead,
          !current || current.assignedUserId !== lead.assigned_user_id,
        );
        if (stableJson(checked) !== stableJson(lead)) stale();
        const data = {
          title: lead.title,
          contactName: lead.contact_name,
          customerId: lead.customer_id,
          conversationId: lead.conversation_id,
          messageId: lead.message_id,
          websiteInquiryId: lead.website_inquiry_id,
          serviceId: lead.service_id,
          source: lead.source,
          stage: lead.stage,
          bookingId: lead.booking_id,
          assignedUserId: lead.assigned_user_id,
          nextStep: lead.next_step,
          followUpAt: dateField(lead.follow_up_at),
          updatedBy: principal.subjectUserId,
        };
        if (existing) {
          const updated = await tx.salesLead.updateMany({
            where: { businessId: principal.businessId, ...existing },
            data: { ...data, version: { increment: 1 } },
          });
          if (updated.count !== 1) stale();
          return {
            lead: leadView(
              found(
                await tx.salesLead.findFirst({
                  where: { businessId: principal.businessId, id: existing.id },
                }),
                'Lead',
              ),
              principal,
            ),
          };
        }
        const duplicate = await duplicateLead(tx, principal.businessId, lead);
        const website_attribution = websiteAttribution(
          await websiteInquiry(tx, principal, lead.website_inquiry_id),
        );
        if (duplicate)
          return { status: 'already_exists', lead: leadView(duplicate, principal), website_attribution };
        const created = await tx.salesLead.create({
          data: { ...data, businessId: principal.businessId, createdBy: principal.subjectUserId },
        });
        return { lead: leadView(created, principal), website_attribution };
      },
    },
    {
      action: taskAction,
      scopes: writeScopes,
      execute: async (tx, principal, raw) => {
        const { existing, task } = taskCommand.parse(raw);
        const current = existing
          ? found(
              await tx.salesTask.findFirst({ where: { businessId: principal.businessId, id: existing.id } }),
              'Task',
            )
          : null;
        if (current) {
          await requireTaskAccess(tx, principal, current);
          if (current.version !== existing?.version) stale();
        }
        const checked = await prepareTaskData(
          tx,
          principal,
          task,
          !current || current.assignedUserId !== task.assigned_user_id,
        );
        if (stableJson(checked) !== stableJson(task)) stale();
        const data = {
          title: task.title,
          details: task.details,
          assignedUserId: task.assigned_user_id,
          status: task.status,
          dueAt: dateField(task.due_at),
          leadId: task.lead_id,
          customerId: task.customer_id,
          conversationId: task.conversation_id,
          bookingId: task.booking_id,
          callId: task.call_id,
          updatedBy: principal.subjectUserId,
        };
        if (existing) {
          const updated = await tx.salesTask.updateMany({
            where: { businessId: principal.businessId, ...existing },
            data: { ...data, version: { increment: 1 } },
          });
          if (updated.count !== 1) stale();
          return {
            task: taskView(
              found(
                await tx.salesTask.findFirst({
                  where: { businessId: principal.businessId, id: existing.id },
                }),
                'Task',
              ),
              principal,
            ),
          };
        }
        if (task.call_id) {
          const duplicate = await tx.salesTask.findFirst({
            where: { businessId: principal.businessId, callId: task.call_id },
          });
          if (duplicate) {
            await requireTaskAccess(tx, principal, duplicate);
            return { status: 'already_exists', task: taskView(duplicate, principal) };
          }
        }
        const created = await tx.salesTask.create({
          data: { ...data, businessId: principal.businessId, createdBy: principal.subjectUserId },
        });
        return { task: taskView(created, principal) };
      },
    },
  ],
};
