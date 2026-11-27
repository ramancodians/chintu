import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { McpDomainError, type McpModuleContribution } from '../mcp/contracts';
import { scopeList, WEBMCP_GRANT_ID } from '../mcp/auth';
import { id, idempotencyKey, limit, operation, tool } from './tools';

const externalId = z.string().regex(/^\d{1,32}$/);
const name = z.string().trim().min(1).max(160);
const token = z.string().min(1).max(8192);
const currency = z.string().regex(/^[A-Z]{3}$/);
const configuration = z
  .array(
    z.strictObject({
      businessId: id,
      page: z.strictObject({ id: externalId, name, token }).optional(),
      ads: z
        .strictObject({
          id: externalId,
          name,
          token,
          currency,
          maxDailyBudgetMinor: z.number().int().positive(),
        })
        .optional(),
    }),
  )
  .max(200);
const postInput = z.strictObject({
  message: z.string().trim().min(1).max(5000),
  link: z
    .url({ protocol: /^https$/ })
    .max(1500)
    .optional(),
});
const budgetInput = z.strictObject({
  campaign_id: externalId,
  daily_budget_minor: z.number().int().min(1).max(2_000_000_000),
});
const versionPattern = /^v\d{1,2}\.\d{1,2}$/;
const postScopes = ['biz:communications:write', 'biz:communications:read'] as const;
const budgetScopes = ['biz:billing:write', 'biz:billing:read'] as const;

function config(businessId: string) {
  const configured = process.env['D10_LITE_MARKETING_CONNECTIONS'];
  const version = process.env['D10_LITE_MARKETING_GRAPH_VERSION'];
  if (!configured || !version || !versionPattern.test(version)) return null;
  try {
    const rows = configuration.parse(JSON.parse(configured));
    const matches = rows.filter((row) => row.businessId === businessId);
    return matches.length === 1 ? { ...matches[0]!, version } : null;
  } catch {
    return null;
  }
}

class ProviderError extends Error {
  constructor(readonly definitive: boolean) {
    super('The Meta action could not be verified.');
  }
}

async function graph(
  version: string,
  accessToken: string,
  path: string,
  query: URLSearchParams,
  write = false,
): Promise<unknown> {
  const url = new URL(`https://graph.facebook.com/${version}/${path}`);
  if (!write) url.search = query.toString();
  let response: Response;
  try {
    response = await fetch(url, {
      method: write ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(write ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: write ? query : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    throw new ProviderError(false);
  }
  if (!response.ok)
    throw new ProviderError(response.status >= 400 && response.status < 500 && response.status !== 408);
  try {
    return await response.json();
  } catch {
    throw new ProviderError(false);
  }
}

const campaignShape = z.object({
  id: externalId,
  name: z.string(),
  account_id: externalId,
  daily_budget: z.union([z.string().regex(/^\d{1,12}$/), z.number().int().nonnegative()]).optional(),
  lifetime_budget: z.union([z.string().regex(/^\d{1,12}$/), z.number().int().nonnegative()]).optional(),
});
type MarketingConfig = NonNullable<ReturnType<typeof config>>;
async function readCampaign(connection: MarketingConfig, campaignId: string) {
  if (!connection.ads)
    throw new McpDomainError('NOT_CONNECTED', 'Connect the business’s Meta ad account first.');
  const ads = connection.ads;
  const accountInfo = z
    .object({ account_id: externalId, currency })
    .safeParse(
      await graph(
        connection.version,
        ads.token,
        `act_${ads.id}`,
        new URLSearchParams({ fields: 'account_id,currency' }),
      ),
    );
  if (
    !accountInfo.success ||
    accountInfo.data.account_id !== ads.id ||
    accountInfo.data.currency !== ads.currency
  )
    throw new McpDomainError('UNAVAILABLE', 'The ad account identity or currency could not be verified.');
  const campaign = campaignShape.safeParse(
    await graph(
      connection.version,
      ads.token,
      campaignId,
      new URLSearchParams({ fields: 'id,name,account_id,daily_budget,lifetime_budget' }),
    ),
  );
  if (!campaign.success || campaign.data.id !== campaignId || campaign.data.account_id !== ads.id)
    throw new McpDomainError('NOT_FOUND', 'Campaign could not be verified in the connected ad account.');
  const currentBudget = Number(campaign.data.daily_budget ?? 0);
  if (!currentBudget || Number(campaign.data.lifetime_budget ?? 0))
    throw new McpDomainError(
      'UNSUPPORTED',
      'Choose a campaign with an existing campaign-level daily budget.',
    );
  return { ...campaign.data, currentBudget, currency: ads.currency };
}

function enabled() {
  return process.env['D10_LITE_MARKETING_WORKER'] === 'true';
}

function requireDestination(businessId: string, channel: 'page' | 'ads') {
  const connection = config(businessId);
  if (!connection?.[channel] || !enabled())
    throw new McpDomainError(
      'NOT_CONNECTED',
      'The business’s Meta connection and delivery worker are required.',
    );
  return connection;
}

const postCommand = postInput.extend({ page_id: externalId });
const budgetCommand = budgetInput.extend({
  account_id: externalId,
  currency,
  expected_daily_budget: z.number().int().positive(),
});

export const marketingMcp: McpModuleContribution = {
  mcpTools: [
    tool(
      {
        name: 'get_marketing_channel_summary',
        scope: 'biz:reports:read',
        ownerOnly: true,
        description: 'Read configured Meta destinations and verified statuses of approved marketing actions.',
      },
      z.strictObject({ limit }),
      async ({ prisma, principal }, input) => {
        const connection = config(principal.businessId);
        const rows = await prisma.ownerMarketingAction.findMany({
          where: { businessId: principal.businessId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: input.limit ?? 20,
          select: {
            id: true,
            channel: true,
            kind: true,
            status: true,
            externalId: true,
            evidence: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        return {
          worker_enabled: enabled(),
          destinations: {
            facebook_page: connection?.page
              ? { id: connection.page.id, name: connection.page.name, credential_status: 'configured' }
              : null,
            meta_ads: connection?.ads
              ? {
                  id: connection.ads.id,
                  name: connection.ads.name,
                  currency: connection.ads.currency,
                  credential_status: 'configured',
                }
              : null,
          },
          recent_actions: rows,
        };
      },
    ),
    tool(
      {
        name: 'prepare_social_post',
        scope: postScopes[0],
        requiredScopes: [postScopes[1]],
        ownerOnly: true,
        description:
          'Preview an exact public post for the business’s configured Facebook Page. Approval queues publishing.',
      },
      postInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const destination = requireDestination(context.principal.businessId, 'page').page!;
        const { idempotency_key, ...post } = input;
        return context.prepareOperation({
          action: 'OWNER_SOCIAL_POST',
          command: { ...post, page_id: destination.id },
          preview: {
            destination: { channel: 'Facebook', page: destination.name, id: destination.id },
            post,
            visibility: 'public',
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true, openWorld: true },
    ),
    tool(
      {
        name: 'prepare_ad_budget_change',
        scope: budgetScopes[0],
        requiredScopes: [budgetScopes[1]],
        ownerOnly: true,
        description:
          'Preview the existing and proposed daily budget for a campaign in the business’s configured Meta ad account.',
      },
      budgetInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const connection = requireDestination(context.principal.businessId, 'ads');
        if (input.daily_budget_minor > connection.ads!.maxDailyBudgetMinor)
          throw new McpDomainError(
            'INVALID_ARGUMENT',
            'The proposed budget exceeds the configured daily limit.',
          );
        let campaign: Awaited<ReturnType<typeof readCampaign>>;
        try {
          campaign = await readCampaign(connection, input.campaign_id);
        } catch (error) {
          if (error instanceof ProviderError)
            throw new McpDomainError('UNAVAILABLE', 'Meta did not verify the campaign budget.');
          throw error;
        }
        if (input.daily_budget_minor === campaign.currentBudget)
          throw new McpDomainError('INVALID_ARGUMENT', 'The campaign already has that daily budget.');
        return context.prepareOperation({
          action: 'OWNER_AD_BUDGET',
          command: {
            campaign_id: input.campaign_id,
            account_id: campaign.account_id,
            currency: campaign.currency,
            expected_daily_budget: campaign.currentBudget,
            daily_budget_minor: input.daily_budget_minor,
          },
          preview: {
            campaign: { id: campaign.id, name: campaign.name },
            account: { id: campaign.account_id, name: connection.ads!.name },
            current_daily_budget_minor: campaign.currentBudget,
            proposed_daily_budget_minor: input.daily_budget_minor,
            currency: campaign.currency,
          },
          idempotencyKey: input.idempotency_key,
        });
      },
      { write: true, openWorld: true },
    ),
  ],
  mcpOperations: [
    operation(
      'OWNER_SOCIAL_POST',
      postScopes,
      postCommand,
      async (tx, principal, command, operationId) => {
        if (requireDestination(principal.businessId, 'page').page?.id !== command.page_id)
          throw new McpDomainError('STALE_PREVIEW', 'The connected Page changed. Prepare again.');
        const previous = await tx.ownerMarketingAction.findFirst({
          where: {
            businessId: principal.businessId,
            channel: 'FACEBOOK_PAGE',
            kind: 'SOCIAL_POST',
            command: { equals: command },
            status: { in: ['QUEUED', 'SENDING', 'UNCERTAIN'] },
          },
          select: { id: true, status: true },
        });
        if (previous)
          return {
            action_id: previous.id,
            channel: 'FACEBOOK_PAGE',
            status: previous.status,
            existing_action: true,
            check_status_with: 'get_marketing_channel_summary',
          };
        const row = await tx.ownerMarketingAction.create({
          data: {
            id: operationId,
            businessId: principal.businessId,
            channel: 'FACEBOOK_PAGE',
            kind: 'SOCIAL_POST',
            command,
            status: 'QUEUED',
            createdBy: principal.subjectUserId,
          },
        });
        return {
          action_id: row.id,
          channel: row.channel,
          status: row.status,
          check_status_with: 'get_marketing_channel_summary',
        };
      },
      true,
    ),
    operation(
      'OWNER_AD_BUDGET',
      budgetScopes,
      budgetCommand,
      async (tx, principal, command, operationId) => {
        const ads = requireDestination(principal.businessId, 'ads').ads!;
        if (
          ads.id !== command.account_id ||
          ads.currency !== command.currency ||
          command.daily_budget_minor > ads.maxDailyBudgetMinor
        )
          throw new McpDomainError('STALE_PREVIEW', 'The ad account settings changed. Prepare again.');
        const row = await tx.ownerMarketingAction.create({
          data: {
            id: operationId,
            businessId: principal.businessId,
            channel: 'META_ADS',
            kind: 'AD_BUDGET',
            command,
            status: 'QUEUED',
            createdBy: principal.subjectUserId,
          },
        });
        return {
          action_id: row.id,
          channel: row.channel,
          status: row.status,
          check_status_with: 'get_marketing_channel_summary',
        };
      },
      true,
    ),
  ],
};

async function dispatchMarketing(prisma: PrismaClient) {
  // A worker that crashed after initiating a POST cannot safely replay a public send.
  await prisma.ownerMarketingAction.updateMany({
    where: { status: 'SENDING', updatedAt: { lt: new Date(Date.now() - 120_000) } },
    data: { status: 'UNCERTAIN', evidence: { message: 'Verify in Meta before issuing another request.' } },
  });
  const row = await prisma.ownerMarketingAction.findFirst({
    where: { status: 'QUEUED' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (!row) return;
  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.ownerMarketingAction.updateMany({
      where: { id: row.id, status: 'QUEUED' },
      data: { status: 'SENDING' },
    });
    if (claim.count !== 1) return false;
    const other = await tx.ownerMarketingAction.findFirst({
      where: { businessId: row.businessId, channel: row.channel, id: { not: row.id }, status: 'SENDING' },
      select: { id: true },
    });
    if (!other) return true;
    await tx.ownerMarketingAction.update({ where: { id: row.id }, data: { status: 'QUEUED' } });
    return false;
  });
  if (!claimed) return;
  let providerWriteStarted = false;
  let providerAccepted = false;
  try {
    if (
      !(await prisma.business.findFirst({
        where: { id: row.businessId, userId: row.createdBy },
        select: { id: true },
      }))
    )
      throw new McpDomainError('FORBIDDEN', 'The approval owner has changed.');
    const approval = await prisma.mcpOperation.findFirst({
      where: { id: row.id, businessId: row.businessId, subjectUserId: row.createdBy, status: 'EXECUTED' },
      select: { action: true, grantId: true, clientId: true },
    });
    const required = row.kind === 'SOCIAL_POST' ? postScopes : budgetScopes;
    const expectedAction = row.kind === 'SOCIAL_POST' ? 'OWNER_SOCIAL_POST' : 'OWNER_AD_BUDGET';
    if (!approval || approval.action !== expectedAction)
      throw new McpDomainError('FORBIDDEN', 'The approval record is unavailable.');
    if (approval.grantId !== WEBMCP_GRANT_ID) {
      const grant = await prisma.mcpGrant.findFirst({
        where: {
          id: approval.grantId,
          businessId: row.businessId,
          subjectUserId: row.createdBy,
          clientId: approval.clientId,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { scopes: true },
      });
      if (!grant || !required.every((scope) => scopeList(grant.scopes).includes(scope)))
        throw new McpDomainError(
          'FORBIDDEN',
          'The connection used for approval no longer allows this action.',
        );
    }
    if (row.kind === 'SOCIAL_POST') {
      const command = postCommand.parse(row.command);
      const connection = requireDestination(row.businessId, 'page');
      if (connection.page?.id !== command.page_id)
        throw new McpDomainError('STALE_PREVIEW', 'The Page changed.');
      providerWriteStarted = true;
      const payload = z.object({ id: z.string().min(1) }).safeParse(
        await graph(
          connection.version,
          connection.page.token,
          `${command.page_id}/feed`,
          new URLSearchParams({
            message: command.message,
            ...(command.link ? { link: command.link } : {}),
          }),
          true,
        ),
      );
      if (!payload.success) throw new ProviderError(false);
      providerAccepted = true;
      await prisma.ownerMarketingAction.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: { status: 'CONFIRMED', externalId: payload.data.id },
      });
      return;
    }
    const command = budgetCommand.parse(row.command);
    const connection = requireDestination(row.businessId, 'ads');
    if (
      connection.ads?.id !== command.account_id ||
      connection.ads.currency !== command.currency ||
      command.daily_budget_minor > connection.ads.maxDailyBudgetMinor
    )
      throw new McpDomainError('STALE_PREVIEW', 'The ad account settings changed.');
    const before = await readCampaign(connection, command.campaign_id);
    if (before.currentBudget !== command.expected_daily_budget)
      throw new McpDomainError(
        'STALE_PREVIEW',
        'The campaign budget changed. Prepare and approve a new request.',
      );
    providerWriteStarted = true;
    const response = z
      .object({ success: z.literal(true) })
      .safeParse(
        await graph(
          connection.version,
          connection.ads.token,
          command.campaign_id,
          new URLSearchParams({ daily_budget: String(command.daily_budget_minor) }),
          true,
        ),
      );
    if (!response.success) throw new ProviderError(false);
    providerAccepted = true;
    const after = await readCampaign(connection, command.campaign_id);
    if (after.currentBudget !== command.daily_budget_minor) throw new ProviderError(false);
    await prisma.ownerMarketingAction.updateMany({
      where: { id: row.id, status: 'SENDING' },
      data: {
        status: 'CONFIRMED',
        externalId: after.id,
        evidence: { daily_budget_minor: after.currentBudget, currency: after.currency },
      },
    });
  } catch (error) {
    const uncertain =
      providerAccepted || (providerWriteStarted && !(error instanceof ProviderError && error.definitive));
    await prisma.ownerMarketingAction.updateMany({
      where: { id: row.id, status: 'SENDING' },
      data: {
        status: uncertain ? 'UNCERTAIN' : 'FAILED',
        evidence: {
          message: uncertain
            ? 'Verify the outcome in Meta before issuing a new request.'
            : error instanceof McpDomainError
              ? error.message
              : 'The action could not be completed.',
        },
      },
    });
  }
}

export function startOwnerMarketingWorker(prisma: PrismaClient) {
  if (!enabled()) return async () => {};
  let active: Promise<void> | null = null;
  const interval = setInterval(() => {
    if (!active)
      active = dispatchMarketing(prisma)
        .catch(() => console.warn('[owner-marketing] worker needs attention'))
        .finally(() => {
          active = null;
        });
  }, 2500);
  interval.unref();
  return async () => {
    clearInterval(interval);
    await active;
  };
}
