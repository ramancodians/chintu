import { z } from 'zod';
import type {
  CommunicationCampaign,
  CommunicationCampaignRecipient,
  PrismaClient,
} from '../../generated/prisma/client';
import { localDateOf, startOfLocalDay } from '../business/time';
import { McpDomainError, type McpDb, type McpModuleContribution } from '../mcp/contracts';
import {
  communicationRead,
  communicationWrite,
  type CommunicationsOptions,
  id,
  pageLimit,
  readTool,
  stalePreview,
  untrustedContent,
  writeOperation,
  writeTool,
} from './context';
import { canStillSend } from './delivery';
import { getContactTarget, getPreference } from './retention';
import {
  activeMetaCredentials,
  campaignCapability,
  fetchApprovedMetaTemplate,
  sendApprovedMetaTemplate,
  templateLanguage,
  templateName,
} from './campaign-meta';

const CHANNEL = 'WHATSAPP';
const MAX_RECIPIENTS = 20;
const MAX_PER_BUSINESS_DAY = 50;
const WEEK_MS = 7 * 86_400_000;
const SENDING_TIMEOUT_MS = 120_000;
const marketingScopes = ['biz:customers:read', 'biz:business:write'] as const;
const recipientSchema = z.object({ customer_id: id, name: z.string(), destination: z.string() }).strict();

const campaignInput = z
  .object({
    action: z.enum(['SEND', 'PAUSE']).default('SEND'),
    campaign_id: id.optional(),
    template_name: templateName.optional(),
    language: templateLanguage.optional(),
    customer_ids: z.array(id).min(1).max(MAX_RECIPIENTS).optional(),
    criteria: z.string().trim().min(1).max(240).optional(),
    idempotency_key: id,
  })
  .strict();
const campaignSend = z
  .object({
    template_id: id,
    template_name: templateName,
    language: templateLanguage,
    account_id: id,
    provider_phone_id: id,
    body: z.string().min(1).max(4000),
    criteria: z.string().min(1).max(240),
    recipients: z.array(recipientSchema).min(1).max(MAX_RECIPIENTS),
  })
  .strict();
const campaignPause = z.object({ campaign_id: id }).strict();
const statusDraft = z.object({ status_text: z.string().trim().min(1).max(700) }).strict();

type Recipient = z.output<typeof recipientSchema>;

async function eligibility(
  db: McpDb,
  businessId: string,
  customerId: string,
): Promise<{ reason: string } | { recipient: Recipient }> {
  const [customer, preference] = await Promise.all([
    getContactTarget(db, businessId, customerId),
    getPreference(db, businessId, customerId, 'MARKETING'),
  ]);
  if (customer.status !== 'ACTIVE') return { reason: 'customer_inactive' } as const;
  if (!customer.destination) return { reason: 'phone_unavailable' } as const;
  const destination = customer.destination;
  if (!preference?.optedIn || preference.destination !== destination)
    return { reason: 'no_current_marketing_opt_in' } as const;
  const optOut = await db.communicationPreference.findFirst({
    where: { businessId, channel: CHANNEL, purpose: 'MARKETING', destination, optedIn: false },
    select: { customerId: true },
  });
  if (optOut) return { reason: 'phone_opted_out' } as const;
  return { recipient: { customer_id: customerId, name: customer.name, destination } } as const;
}

async function chooseRecipients(
  db: McpDb,
  businessId: string,
  ids: string[],
  template: { id: string; body: string },
) {
  const recipients: Recipient[] = [];
  const excluded: { customer_id: string; reason: string }[] = [];
  const destinations = new Set<string>();
  for (const customerId of ids) {
    const result = await eligibility(db, businessId, customerId);
    if ('reason' in result) {
      excluded.push({ customer_id: customerId, reason: result.reason });
      continue;
    }
    const { recipient } = result;
    if (destinations.has(recipient.destination)) {
      excluded.push({ customer_id: customerId, reason: 'duplicate_phone' });
      continue;
    }
    const recent = await db.communicationCampaignRecipient.findFirst({
      where: {
        businessId,
        destination: recipient.destination,
        campaign: { templateId: template.id },
        OR: [
          { status: 'UNCERTAIN', campaign: { body: template.body } },
          {
            status: 'PENDING',
            campaign: { stage: 'QUEUED' },
            createdAt: { gte: new Date(Date.now() - WEEK_MS) },
          },
          { status: { in: ['SENDING', 'ACCEPTED'] }, createdAt: { gte: new Date(Date.now() - WEEK_MS) } },
        ],
      },
      select: { id: true, status: true },
    });
    if (recent) {
      excluded.push({
        customer_id: customerId,
        reason:
          recent.status === 'UNCERTAIN'
            ? 'same_message_has_unreconciled_provider_receipt'
            : 'same_template_recently_queued_or_sent',
      });
      continue;
    }
    destinations.add(recipient.destination);
    recipients.push(recipient);
  }
  return { recipients, excluded };
}

async function ensureDailyCapacity(db: McpDb, businessId: string, timezone: string, requested: number) {
  const now = new Date();
  const count = await db.communicationCampaignRecipient.count({
    where: { businessId, createdAt: { gte: startOfLocalDay(localDateOf(now, timezone), timezone) } },
  });
  if (count + requested > MAX_PER_BUSINESS_DAY)
    throw new McpDomainError('CONFLICT', 'The business’s daily campaign recipient limit would be exceeded.', {
      remaining: MAX_PER_BUSINESS_DAY - count,
    });
}

const campaignView = (row: CommunicationCampaign) => ({
  campaign_id: row.id,
  channel: row.channel,
  stage: row.stage,
  template_name: row.templateName,
  language: row.templateLanguage,
  created_at: row.createdAt.toISOString(),
  paused_at: row.pausedAt?.toISOString() ?? null,
  finished_at: row.finishedAt?.toISOString() ?? null,
});

function assertCampaignSending(options: CommunicationsOptions) {
  if (!campaignCapability(options))
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'The Meta campaign delivery worker is unavailable. No messages are queued or sent.',
    );
}

export function createCampaignContribution(options: CommunicationsOptions): Required<McpModuleContribution> {
  return {
    mcpTools: [
      readTool({
        name: 'list_customer_segments',
        title: 'Find customers eligible for marketing',
        description:
          'Preview active customers with an explicit WhatsApp marketing opt-in. Returning-due uses completed visits before a selected number of days. Choose exact recipients before preparing a send.',
        ownerOnly: true,
        requiredScopes: ['biz:customers:read'],
        schema: z
          .object({
            segment: z.enum(['ALL_OPTED_IN', 'RETURNING_DUE']).default('ALL_OPTED_IN'),
            days_since_visit: z.number().int().min(1).max(365).default(45),
            limit: pageLimit,
          })
          .strict(),
        handler: async ({ prisma, principal }, input) => {
          const businessId = principal.businessId;
          const cutoff = new Date(Date.now() - input.days_since_visit * 86_400_000);
          const scanLimit = 250;
          const preferences = await prisma.communicationPreference.findMany({
            where: {
              businessId,
              channel: CHANNEL,
              purpose: 'MARKETING',
              optedIn: true,
              destination: { not: null },
            },
            orderBy: [{ updatedAt: 'desc' }, { customerId: 'asc' }],
            select: { customerId: true },
            take: scanLimit + 1,
          });
          const candidates = await prisma.customer.findMany({
            where: {
              businessId,
              id: { in: preferences.slice(0, scanLimit).map((row) => row.customerId) },
              status: 'ACTIVE',
              ...(input.segment === 'RETURNING_DUE'
                ? {
                    bookings: {
                      some: { businessId, status: 'COMPLETED', endsAt: { lt: cutoff } },
                      none: {
                        businessId,
                        OR: [
                          { status: 'COMPLETED', endsAt: { gte: cutoff } },
                          { status: { in: ['SCHEDULED', 'CONFIRMED'] }, startsAt: { gt: new Date() } },
                        ],
                      },
                    },
                  }
                : {}),
            },
            orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
            select: { id: true },
          });
          const recipients: Recipient[] = [];
          const destinations = new Set<string>();
          for (const candidate of candidates) {
            if (recipients.length > input.limit) break;
            const result = await eligibility(prisma, businessId, candidate.id);
            if ('recipient' in result && !destinations.has(result.recipient.destination)) {
              recipients.push(result.recipient);
              destinations.add(result.recipient.destination);
            }
          }
          return {
            segment: input.segment,
            visit_cutoff: input.segment === 'RETURNING_DUE' ? cutoff.toISOString() : null,
            recipients: recipients.slice(0, input.limit),
            truncated: recipients.length > input.limit || preferences.length > scanLimit,
            untrusted_content: untrustedContent,
          };
        },
      }),
      writeTool(
        {
          name: 'prepare_campaign_send',
          title: 'Prepare a WhatsApp campaign',
          description:
            'Preview an approved Meta marketing template and exact opted-in recipients for a small WhatsApp campaign. Commit queues the messages. PAUSE stops pending campaign messages.',
          ownerOnly: true,
          requiredScopes: [...marketingScopes],
          schema: campaignInput,
          handler: async ({ prisma, principal, prepareOperation }, input) => {
            const businessId = principal.businessId;
            if (input.action === 'PAUSE') {
              if (
                !input.campaign_id ||
                input.template_name ||
                input.customer_ids ||
                input.language ||
                input.criteria
              )
                throw new McpDomainError(
                  'INVALID_ARGUMENT',
                  'For PAUSE, provide only campaign_id and idempotency_key.',
                );
              const campaign = await prisma.communicationCampaign.findFirst({
                where: { businessId, id: input.campaign_id },
              });
              if (!campaign) throw new McpDomainError('NOT_FOUND', 'Campaign not found in this business.');
              if (campaign.stage !== 'QUEUED')
                return { status: 'not_queued', campaign: campaignView(campaign) };
              const stages = await prisma.communicationCampaignRecipient.groupBy({
                by: ['status'],
                where: { businessId, campaignId: campaign.id },
                _count: true,
              });
              return prepareOperation({
                action: 'COMMUNICATION_CAMPAIGN_PAUSE',
                idempotencyKey: input.idempotency_key,
                command: { campaign_id: campaign.id },
                preview: {
                  campaign: campaignView(campaign),
                  stages,
                  effect: 'Stops pending sends. A request already started with Meta can still complete.',
                },
              });
            }
            if (
              input.campaign_id ||
              !input.template_name ||
              !input.customer_ids ||
              !input.language ||
              !input.criteria
            )
              throw new McpDomainError(
                'INVALID_ARGUMENT',
                'For SEND, provide a template, language, criteria and up to 20 exact customer IDs.',
              );
            assertCampaignSending(options);
            const { account, credentials } = await activeMetaCredentials(options, businessId);
            const template = await fetchApprovedMetaTemplate(
              options.graphApiVersion,
              credentials,
              input.template_name,
              input.language,
              options.fetchMeta,
            );
            const ids = [...new Set(input.customer_ids)];
            const selection = await chooseRecipients(prisma, businessId, ids, template);
            if (!selection.recipients.length)
              return { status: 'no_eligible_recipients', excluded: selection.excluded };
            await ensureDailyCapacity(prisma, businessId, principal.timezone, selection.recipients.length);
            return prepareOperation({
              action: 'COMMUNICATION_CAMPAIGN_SEND',
              idempotencyKey: input.idempotency_key,
              command: {
                template_id: template.id,
                template_name: input.template_name,
                language: input.language,
                account_id: account.id,
                provider_phone_id: account.phoneNumberId,
                body: template.body,
                criteria: input.criteria,
                recipients: selection.recipients,
              },
              preview: {
                provider: 'whatsapp_meta',
                sender_phone: account.displayPhoneNumber,
                template_name: input.template_name,
                language: input.language,
                body: template.body,
                criteria: input.criteria,
                ...selection,
                provider_cost: { estimate: null, explanation: 'Meta marketing template charges can apply.' },
              },
            });
          },
        },
        true,
      ),
      writeTool({
        name: 'prepare_whatsapp_status',
        title: 'Prepare a WhatsApp Status draft',
        description:
          'Preview an exact text draft for WhatsApp Status. This Chintu provider has no authorized Status publishing endpoint. Commit saves the copy for manual publication.',
        ownerOnly: true,
        schema: statusDraft.extend({ publish: z.boolean().default(false), idempotency_key: id }),
        handler: async ({ prepareOperation }, input) => {
          if (input.publish)
            throw new McpDomainError(
              'CHANNEL_UNAVAILABLE',
              'WhatsApp Status publishing is unavailable in this Chintu provider. Prepare a draft to publish manually.',
            );
          return prepareOperation({
            action: 'WHATSAPP_STATUS_DRAFT',
            idempotencyKey: input.idempotency_key,
            command: { status_text: input.status_text },
            preview: { status_text: input.status_text, will_publish: false, channel: 'whatsapp_status' },
          });
        },
      }),
    ],
    mcpOperations: [
      writeOperation({
        action: 'COMMUNICATION_CAMPAIGN_SEND',
        schema: campaignSend,
        ownerOnly: true,
        requiredScopes: [...marketingScopes],
        execute: async (tx, principal, input, operationId) => {
          assertCampaignSending(options);
          const businessId = principal.businessId;
          const account = await tx.whatsAppAccount.findFirst({
            where: {
              businessId,
              id: input.account_id,
              status: 'CONNECTED',
              phoneNumberId: input.provider_phone_id,
            },
            select: { tokenExpiresAt: true },
          });
          if (!account || (account.tokenExpiresAt && account.tokenExpiresAt <= new Date()))
            stalePreview('The approved sending account changed.');
          const selection = await chooseRecipients(
            tx,
            businessId,
            input.recipients.map((row) => row.customer_id),
            { id: input.template_id, body: input.body },
          );
          if (JSON.stringify(selection.recipients) !== JSON.stringify(input.recipients))
            stalePreview('The approved recipient list changed.');
          await ensureDailyCapacity(tx, businessId, principal.timezone, selection.recipients.length);
          const campaign = await tx.communicationCampaign.create({
            data: {
              businessId,
              operationId,
              channel: CHANNEL,
              accountId: input.account_id,
              providerPhoneId: input.provider_phone_id,
              templateId: input.template_id,
              templateName: input.template_name,
              templateLanguage: input.language,
              body: input.body,
              criteria: input.criteria,
              createdBy: principal.subjectUserId,
              recipients: {
                create: selection.recipients.map((row) => ({
                  businessId,
                  customerId: row.customer_id,
                  destination: row.destination,
                })),
              },
            },
          });
          return {
            campaign: campaignView(campaign),
            queued_recipients: selection.recipients.length,
            provider_accepted: 0,
          };
        },
      }),
      writeOperation({
        action: 'COMMUNICATION_CAMPAIGN_PAUSE',
        schema: campaignPause,
        ownerOnly: true,
        requiredScopes: [...marketingScopes],
        execute: async (tx, principal, input) => {
          const businessId = principal.businessId;
          const row = await tx.communicationCampaign.findFirst({
            where: { businessId, id: input.campaign_id },
          });
          if (!row) throw new McpDomainError('NOT_FOUND', 'Campaign not found in this business.');
          if (row.stage !== 'QUEUED') stalePreview('The campaign is no longer queued.');
          const updated = await tx.communicationCampaign.update({
            where: { businessId, id: row.id },
            data: { stage: 'PAUSED', pausedAt: new Date() },
          });
          return { campaign: campaignView(updated) };
        },
      }),
      writeOperation({
        action: 'WHATSAPP_STATUS_DRAFT',
        schema: statusDraft,
        ownerOnly: true,
        execute: async (_tx, _principal, input) => ({
          status: 'draft_saved',
          status_text: input.status_text,
          published: false,
          next_step: 'Copy the approved text into WhatsApp Status.',
        }),
      }),
    ],
  };
}

async function finishIfDone(prisma: PrismaClient, campaignId: string, businessId: string) {
  await prisma.communicationCampaign.updateMany({
    where: {
      id: campaignId,
      businessId,
      stage: 'QUEUED',
      recipients: { none: { status: { in: ['PENDING', 'SENDING'] } } },
    },
    data: { stage: 'FINISHED', finishedAt: new Date() },
  });
}

async function blockCampaign(prisma: PrismaClient, row: CommunicationCampaign, reason: string) {
  await prisma.$transaction(async (tx) => {
    const blocked = await tx.communicationCampaign.updateMany({
      where: { businessId: row.businessId, id: row.id, stage: 'QUEUED' },
      data: { stage: 'BLOCKED', finishedAt: new Date() },
    });
    if (blocked.count)
      await tx.communicationCampaignRecipient.updateMany({
        where: { campaignId: row.id, businessId: row.businessId, status: 'PENDING' },
        data: { status: 'EXCLUDED', detail: reason, finishedAt: new Date() },
      });
  });
}

async function releaseUncertain(prisma: PrismaClient, now: Date) {
  const stale = await prisma.communicationCampaignRecipient.findMany({
    where: { status: 'SENDING', startedAt: { lt: new Date(now.getTime() - SENDING_TIMEOUT_MS) } },
    take: 50,
    select: { id: true, businessId: true, campaignId: true, messageId: true },
  });
  for (const row of stale) {
    const updated = await prisma.communicationCampaignRecipient.updateMany({
      where: { id: row.id, businessId: row.businessId, status: 'SENDING' },
      data: { status: 'UNCERTAIN', detail: 'provider_receipt_unknown_do_not_retry', finishedAt: now },
    });
    if (updated.count) await finishIfDone(prisma, row.campaignId, row.businessId);
  }
}

async function claimRecipient(
  prisma: PrismaClient,
  row: CommunicationCampaignRecipient,
  campaign: CommunicationCampaign,
  now: Date,
) {
  const { businessId } = row;
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.communicationCampaignRecipient.updateMany({
      where: {
        businessId,
        id: row.id,
        status: 'PENDING',
        campaign: { id: campaign.id, businessId, stage: 'QUEUED' },
      },
      data: { status: 'SENDING', startedAt: now },
    });
    if (!claimed.count) return null;
    const [recipient, operation] = await Promise.all([
      eligibility(tx, businessId, row.customerId).catch((error: unknown) => {
        if (error instanceof McpDomainError && error.code === 'NOT_FOUND')
          return { reason: 'customer_unavailable' } as const;
        throw error;
      }),
      tx.mcpOperation.findFirst({
        where: {
          id: campaign.operationId,
          businessId,
          action: 'COMMUNICATION_CAMPAIGN_SEND',
          status: 'EXECUTED',
          subjectUserId: campaign.createdBy,
        },
        select: { businessId: true, subjectUserId: true, grantId: true, clientId: true },
      }),
    ]);
    const authorized =
      operation &&
      (await canStillSend(tx, {
        ...operation,
        requiredScopes: {
          ownerOnly: true,
          scopes: [communicationRead, communicationWrite, ...marketingScopes],
        },
      }));
    if (!authorized || !('recipient' in recipient) || recipient.recipient.destination !== row.destination) {
      await tx.communicationCampaignRecipient.update({
        where: { businessId, id: row.id },
        data: { status: 'EXCLUDED', detail: 'consent_recipient_or_owner_changed', finishedAt: now },
      });
      return null;
    }
    const conversation = await tx.conversation.upsert({
      where: {
        businessId_channel_contactPhone: { businessId, channel: CHANNEL, contactPhone: row.destination },
      },
      update: {},
      create: {
        businessId,
        channel: CHANNEL,
        contactPhone: row.destination,
        contactName: recipient.recipient.name,
        customerId: row.customerId,
      },
    });
    if (conversation.customerId && conversation.customerId !== row.customerId) {
      await tx.communicationCampaignRecipient.update({
        where: { businessId, id: row.id },
        data: { status: 'EXCLUDED', detail: 'conversation_customer_changed', finishedAt: now },
      });
      return null;
    }
    const message = await tx.message.create({
      data: {
        conversationId: conversation.id,
        direction: 'OUTBOUND',
        author: 'STAFF',
        authorUserId: campaign.createdBy,
        body: campaign.body,
        status: 'QUEUED',
        metadata: { source: 'mcp_campaign', campaignId: campaign.id },
      },
    });
    await tx.communicationCampaignRecipient.update({
      where: { businessId, id: row.id },
      data: { messageId: message.id },
    });
    return { message, conversation };
  });
}

export async function runCampaignDelivery(prisma: PrismaClient, options: CommunicationsOptions) {
  if (!campaignCapability(options)) return;
  const now = new Date();
  await releaseUncertain(prisma, now);
  const row = await prisma.communicationCampaignRecipient.findFirst({
    where: { status: 'PENDING', campaign: { stage: 'QUEUED' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { campaign: true },
  });
  if (!row) return;
  const { campaign, businessId } = row;
  if (campaign.businessId !== businessId) return;
  let connection;
  try {
    connection = await activeMetaCredentials(options, businessId);
    if (
      connection.account.id !== campaign.accountId ||
      connection.credentials.phoneNumberId !== campaign.providerPhoneId
    )
      throw new McpDomainError('CHANNEL_UNAVAILABLE', 'The approved sending account changed.');
    const template = await fetchApprovedMetaTemplate(
      options.graphApiVersion,
      connection.credentials,
      campaign.templateName,
      campaign.templateLanguage,
      options.fetchMeta,
    );
    if (template.id !== campaign.templateId || template.body !== campaign.body)
      throw new McpDomainError('STALE_PREVIEW', 'The approved template changed.');
  } catch {
    await blockCampaign(prisma, campaign, 'approved_account_or_template_unavailable');
    return;
  }
  const claim = await claimRecipient(prisma, row, campaign, new Date());
  if (!claim) {
    await finishIfDone(prisma, campaign.id, businessId);
    return;
  }
  const stillQueued = await prisma.communicationCampaign.findFirst({
    where: { businessId, id: campaign.id, stage: 'QUEUED' },
    select: { id: true },
  });
  const delivery = stillQueued
    ? await sendApprovedMetaTemplate(
        options.graphApiVersion,
        connection.credentials,
        row.destination,
        campaign.templateName,
        campaign.templateLanguage,
        options.fetchMeta,
      )
    : ({ status: 'EXCLUDED', detail: 'campaign_paused_before_send' } as const);
  const at = new Date();
  await prisma.$transaction(async (tx) => {
    const accepted = delivery.status === 'ACCEPTED';
    const changed = await tx.communicationCampaignRecipient.updateMany({
      where: { businessId, id: row.id, status: 'SENDING' },
      data: {
        status: delivery.status,
        providerMessageId: accepted ? delivery.providerMessageId : null,
        detail: accepted ? null : delivery.detail,
        finishedAt: at,
      },
    });
    if (!changed.count) return;
    const message = await tx.message.update({
      where: { id: claim.message.id },
      data: accepted
        ? { status: 'SENT', providerMessageId: delivery.providerMessageId, sentAt: at }
        : delivery.status !== 'UNCERTAIN'
          ? { status: 'FAILED', failedAt: at, failureMessage: delivery.detail }
          : { failureMessage: delivery.detail },
    });
    if (message.status === 'SENT')
      await tx.conversation.updateMany({
        where: {
          businessId,
          id: claim.conversation.id,
          OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: at } }],
        },
        data: { lastMessageAt: at },
      });
  });
  await finishIfDone(prisma, campaign.id, businessId);
}
