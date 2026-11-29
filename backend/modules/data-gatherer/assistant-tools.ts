/**
 * Read/question tools for the in-app Assistant (and so for Organiser runs), so other agents can see what the Data
 * Gatherer is doing and make it explain itself. No write tools here: pausing goes through MCP prepare → commit or the
 * owner's app. Business/user come only from the trusted ToolContext.
 */
import type { ToolContext, ToolDefinition } from '../ai/types';
import { challenge, getAction, getGathererPrisma, getStatus, listActions, serializeAction } from './service';

function scope(ctx: ToolContext) {
  const prisma = getGathererPrisma();
  if (!prisma) throw new Error('The Data Gatherer is not running.');
  if (!ctx.businessId) throw new Error('Set up a business first.');
  return { prisma, businessId: ctx.businessId };
}

export const gathererAssistantTools: ToolDefinition<any>[] = [
  {
    name: 'gatherer_status',
    description:
      'Data Gatherer (onboarding agent): checklist with missing/partial/done items and why each is needed, next scheduled contact and its reason, opt-out/pause state, and the business persona.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async handler(ctx) {
      const s = scope(ctx);
      return getStatus(s.prisma, s.businessId);
    },
  },
  {
    name: 'gatherer_actions',
    description:
      'Recent Data Gatherer decisions (calls, WhatsApp follow-ups, saved answers, pauses) with their justification.',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'How many (default 10, max 50).' } },
      additionalProperties: false,
    },
    async handler(ctx, args: { limit?: number }) {
      const s = scope(ctx);
      return {
        actions: await listActions(s.prisma, s.businessId, { limit: Math.min(args.limit ?? 10, 50) }),
      };
    },
  },
  {
    name: 'gatherer_explain_action',
    description: 'Full justification and details for one Data Gatherer action id.',
    parameters: {
      type: 'object',
      properties: { action_id: { type: 'string' } },
      required: ['action_id'],
      additionalProperties: false,
    },
    async handler(ctx, args: { action_id: string }) {
      const s = scope(ctx);
      return {
        action: serializeAction(await getAction(s.prisma, s.businessId, String(args.action_id)), true),
      };
    },
  },
  {
    name: 'gatherer_challenge',
    description:
      'Ask the Data Gatherer why it is doing something; it answers with its logged reasoning and guardrails. The exchange is logged.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'e.g. "Why are you calling the owner again today?"' },
        action_id: { type: 'string', description: 'Optional action id to justify.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    async handler(ctx, args: { question: string; action_id?: string }) {
      const s = scope(ctx);
      return challenge(s.prisma, s.businessId, {
        question: String(args.question).slice(0, 1000),
        actionId: args.action_id ? String(args.action_id) : undefined,
        askedBy: `assistant (user ${ctx.userId})`,
      });
    },
  },
];
