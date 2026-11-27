import { z } from 'zod';
import { McpDomainError, type JsonObject, type McpDb, type McpModuleContribution } from '../mcp/contracts';
import { type CommunicationsOptions, stalePreview } from './context';
import { queueMessageDelivery, requireDeliveryRoute, resolveWhatsAppConversation } from './delivery';
import { withInboxWork } from './inbox';

const messageTarget = z.object({
  conversation_id: z.string().nullable(),
  channel: z.string(),
  contact_phone: z.string(),
  body: z.string().trim().min(1).max(4000),
});

async function readMessageRoute(
  options: CommunicationsOptions,
  db: McpDb,
  businessId: string,
  command: JsonObject,
) {
  const target = messageTarget.parse(command);
  if (target.channel !== 'WHATSAPP')
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'Direct sending is available only on a connected WhatsApp channel.',
    );
  const row = await resolveWhatsAppConversation(db, businessId, target.contact_phone, target.conversation_id);
  return requireDeliveryRoute(options, db, businessId, {
    phone: target.contact_phone,
    conversationId: row?.id,
  });
}

/** Extend the inbox response and bind newly prepared sends to a live WhatsApp account. */
export function guardDirectMessageContribution(
  existing: McpModuleContribution,
  options: CommunicationsOptions,
): McpModuleContribution {
  return {
    mcpTools: existing.mcpTools.map((tool) => {
      if (tool.name === 'list_inbox') return withInboxWork(tool);
      if (tool.name !== 'prepare_message_send') return tool;
      return {
        ...tool,
        description:
          'Preview a message on a connected WhatsApp channel. The preview shows the recipient, sending route and exact body. Approve with commit_operation.',
        handler: (ctx, args) =>
          tool.handler(
            {
              ...ctx,
              prepareOperation: async (prepared) => {
                const route = await readMessageRoute(
                  options,
                  ctx.prisma,
                  ctx.principal.businessId,
                  prepared.command,
                );
                return ctx.prepareOperation({
                  ...prepared,
                  command: { ...prepared.command, approved_sending_route: route },
                  preview: {
                    ...prepared.preview,
                    delivery: route.startsWith('meta:') ? 'whatsapp_meta' : 'whatsapp_web',
                  },
                });
              },
            },
            args,
          ),
      };
    }),
    mcpOperations: existing.mcpOperations?.map((operation) =>
      operation.action !== 'MESSAGE_SEND'
        ? operation
        : {
            ...operation,
            execute: async (tx, principal, { approved_sending_route, ...command }, operationId) => {
              // Existing executed receipts replay normally. Prior pending previews lacked a verified route.
              if (typeof approved_sending_route !== 'string')
                stalePreview('The previous preview lacks a verified sending account.');
              return queueMessageDelivery(
                options,
                tx,
                principal,
                command,
                approved_sending_route,
                operationId,
                { kind: 'DIRECT' },
                operation.scopes,
                operation.ownerOnly,
              );
            },
          },
    ),
  };
}
