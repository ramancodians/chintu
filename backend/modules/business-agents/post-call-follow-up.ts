import { createHash } from 'node:crypto';
import { z } from 'zod';
import { formatIndiaDateTime } from '../../../shared/india-time';
import { chintuLanguages, chintuLocales, type ChintuLanguage } from '../../../shared/locales';
import { receptionFollowUpCopy } from '../../config/reception-follow-up-copy';
import { resolveBusinessTimezone } from '../business/hours';
import { assertMcpPrincipal } from '../mcp/auth';
import {
  McpDomainError,
  requireMcpScope,
  stableJson,
  type McpInputSchema,
  type McpModuleContribution,
  type McpToolContext,
} from '../mcp/contracts';
import { createReceptionFollowUpJob, OrganiserError } from '../organiser/service';
import { readAuthorizedReceptionFollowUp } from './post-call-store';

export const businessReceptionFollowUpAction = 'BUSINESS_RECEPTION_FOLLOW_UP_CREATE';
const organiserScope = 'biz:organiser:write';
const receiptScope = 'biz:communications:read';

const sourceFields = {
  call_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  summary_receipt_id: z.uuid(),
  follow_up_index: z.number().int().min(0).max(11),
  run_at: z.iso.datetime({ offset: true }),
};
const language = z.enum(chintuLanguages);
const request = z.strictObject({
  ...sourceFields,
  language: language.optional(),
  idempotency_key: z.string().trim().min(8).max(120).optional(),
});
const command = z.strictObject({
  ...sourceFields,
  language,
  name: z.string().min(1).max(120),
  timezone: z.string().min(1).max(64),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

function title(locale: ChintuLanguage, index: number) {
  const number = new Intl.NumberFormat(chintuLocales[locale].locale).format(index + 1);
  return `${receptionFollowUpCopy[locale].title} ${number}`;
}

function sourceReference(input: z.infer<typeof request>) {
  return {
    callId: input.call_id,
    summaryReceiptId: input.summary_receipt_id,
    followUpIndex: input.follow_up_index,
  };
}

function sourceUnavailable() {
  return new McpDomainError(
    'STALE_PREVIEW',
    'The original call follow-up is unavailable. Refresh the call summary.',
  );
}

async function assertLivePrincipal({ prisma, principal }: McpToolContext) {
  try {
    await assertMcpPrincipal(prisma, principal);
  } catch {
    throw new McpDomainError('FORBIDDEN', 'This connection no longer authorizes the requested business.');
  }
}

export function createBusinessReceptionFollowUpMcp(
  readSource = readAuthorizedReceptionFollowUp,
): McpModuleContribution {
  const inputSchema = z.toJSONSchema(request, { io: 'input' });
  delete inputSchema.$schema;
  return {
    mcpTools: [
      {
        name: 'prepare_business_reception_follow_up',
        description:
          'Prepare one internal reminder for the business owner from an exact item in a consented reception summary. Use a zero-based follow-up index and a future ISO timestamp with a UTC offset or Z. Show the exact preview and wait for explicit owner confirmation before committing. After expiry, prepare with a new idempotency key.',
        scope: organiserScope,
        requiredScopes: [receiptScope],
        ownerOnly: true,
        annotations: {
          title: 'Prepare a business call follow-up',
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
          idempotentHint: true,
        },
        inputSchema: inputSchema as unknown as McpInputSchema,
        async handler(ctx, args) {
          const { prisma, principal } = ctx;
          const input = request.parse(args);
          requireMcpScope(principal, organiserScope);
          requireMcpScope(principal, receiptScope);
          const runAt = new Date(input.run_at);
          if (!(runAt.getTime() > Date.now())) {
            throw new McpDomainError('INVALID_ARGUMENT', 'Choose a future time for the reminder.');
          }
          await assertLivePrincipal(ctx);
          const scope = { businessId: principal.businessId, ownerUserId: principal.subjectUserId };
          const source = await readSource(prisma, {
            ...scope,
            ...sourceReference(input),
          });
          if (!source) throw sourceUnavailable();
          const locale = input.language ?? 'en';
          const name = title(locale, input.follow_up_index);
          const timezone = await resolveBusinessTimezone(prisma, scope.businessId);
          const time = runAt.toISOString();
          if (!(runAt.getTime() > Date.now())) {
            throw new McpDomainError('INVALID_ARGUMENT', 'Choose a future time for the reminder.');
          }
          const references = {
            call_id: input.call_id,
            summary_receipt_id: input.summary_receipt_id,
            follow_up_index: input.follow_up_index,
          };
          const attempt = input.idempotency_key ?? stableJson([references, time, locale, timezone]);
          const key = createHash('sha256')
            .update(stableJson([scope.businessId, attempt]))
            .digest('hex');
          return ctx.prepareOperation({
            action: businessReceptionFollowUpAction,
            idempotencyKey: `business-reception-follow-up:${key}`,
            command: {
              ...references,
              run_at: time,
              timezone,
              language: locale,
              name,
              fingerprint: source.fingerprint,
            },
            preview: {
              action: 'create_business_reception_follow_up',
              ...references,
              name,
              follow_up_number: input.follow_up_index + 1,
              run_at: time,
              next_run_local: formatIndiaDateTime(runAt, {
                locale: chintuLocales[locale].locale,
                timeZone: timezone,
                dateStyle: 'long',
                timeStyle: 'medium',
              }),
              timezone,
              language: locale,
              delivery: 'internal',
              recipient: 'business_owner',
              recipient_user_id: scope.ownerUserId,
            },
          });
        },
      },
    ],
    mcpOperations: [
      {
        action: businessReceptionFollowUpAction,
        scopes: [organiserScope, receiptScope],
        ownerOnly: true,
        async execute(tx, principal, raw) {
          const input = command.parse(raw);
          const scope = { businessId: principal.businessId, ownerUserId: principal.subjectUserId };
          const source = sourceReference(input);
          const current = await readSource(tx, { ...scope, ...source });
          if (!current || current.fingerprint !== input.fingerprint) throw sourceUnavailable();
          const runAt = new Date(input.run_at);
          if (!(runAt.getTime() > Date.now())) {
            throw new McpDomainError(
              'OPERATION_EXPIRED',
              'The reminder time expired. Prepare it again with a future time.',
            );
          }
          try {
            return await createReceptionFollowUpJob(
              tx,
              { businessId: scope.businessId, userId: scope.ownerUserId },
              {
                source: { ...source, fingerprint: current.fingerprint },
                runAt,
                timezone: input.timezone,
                language: input.language,
                name: input.name,
              },
            );
          } catch (error) {
            if (error instanceof OrganiserError) throw new McpDomainError(error.code, error.message);
            throw error;
          }
        },
      },
    ],
  };
}
