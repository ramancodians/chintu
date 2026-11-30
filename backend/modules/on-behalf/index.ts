/**
 * On-behalf actions: the in-app Assistant (and Organiser runs) phone or WhatsApp a person for the business user.
 * Recipients come only from the business's own contact book (by contact id); the model never supplies a number.
 * Calls go through CallingService and messages through MessagesService, so the Guardrail Agent's recipient,
 * rate-limit and quiet-hour checks still apply. Wired late from backend/index.ts (configureOnBehalf), because the
 * tools must be registered before the AI engine is created and the calling service is built after it.
 */
import { createHash } from 'node:crypto';
import type { ToolContext, ToolDefinition } from '../ai/types';

export interface OnBehalfContact {
  id: string;
  name: string;
  phone: string | null;
}

export interface OnBehalfRuntime {
  /** Business-scoped contact-book lookup; null when the id is not in this business's book. */
  findContact(businessId: string, contactId: string): Promise<OnBehalfContact | null>;
  call(input: {
    businessId: string;
    userId: string;
    to: string;
    name: string;
    message: string;
    idempotencyKey: string;
  }): Promise<{ id: string; status: string }>;
  message(input: {
    businessId: string;
    userId: string;
    to: string;
    name: string;
    body: string;
  }): Promise<{ id: string; status: string; failureMessage?: string | null }>;
}

/** Longest spoken call message / WhatsApp body the tools accept; same contact + words inside the window = one call. */
export const ON_BEHALF_LIMITS = {
  callMessageChars: 1200,
  messageChars: 2000,
  repeatWindowMs: 10 * 60_000,
} as const;

let runtime: OnBehalfRuntime | null = null;
export function configureOnBehalf(value: OnBehalfRuntime) {
  runtime = value;
}

const CONFIRM_HELP =
  'In a live chat, first tell the user exactly who you will contact and the exact words, and wait for an explicit yes; only then set confirmed=true. In a scheduled Organiser run the user already approved this when they scheduled it.';

type Resolved = {
  rt: OnBehalfRuntime;
  businessId: string;
  contact: OnBehalfContact & { phone: string };
  text: string;
};

async function resolve(
  ctx: ToolContext,
  args: Record<string, unknown>,
  limit: number,
): Promise<Resolved | { error: string }> {
  if (!runtime) return { error: 'Calling and messaging are not available right now.' };
  if (!ctx.businessId) return { error: 'Set up a business first.' };
  if (args.confirmed !== true)
    return {
      error:
        'Not sent. Confirm the recipient and the exact words with the user, then call again with confirmed=true.',
    };
  const contactId = typeof args.contact_id === 'string' ? args.contact_id.trim() : '';
  const text = typeof args.message === 'string' ? args.message.trim() : '';
  if (!contactId) return { error: 'contact_id is required. Find the person with contacts_search first.' };
  if (!text) return { error: 'message is required: the exact words to say or send.' };
  if (text.length > limit) return { error: `message is too long (max ${limit} characters).` };
  const contact = await runtime.findContact(ctx.businessId, contactId);
  if (!contact)
    return {
      error:
        'That contact is not in this business’s contact book. Search again, or add them with contacts_add after the user agrees.',
    };
  if (!contact.phone) return { error: `${contact.name} has no phone number in the contact book.` };
  return { rt: runtime, businessId: ctx.businessId, contact: { ...contact, phone: contact.phone }, text };
}

const recipientParams = (what: string) => ({
  type: 'object' as const,
  properties: {
    contact_id: { type: 'string', description: 'Contact id from contacts_search.' },
    message: { type: 'string', description: what },
    confirmed: {
      type: 'boolean',
      description: 'true only after the user approved the recipient and the words.',
    },
  },
  required: ['contact_id', 'message', 'confirmed'],
  additionalProperties: false,
});

export const onBehalfAssistantTools: ToolDefinition<any>[] = [
  {
    name: 'call_contact',
    description: `Phone a person from this business's contact book on the user's behalf, from the business's number. When they answer, Chintu speaks \`message\` (write it for the business, e.g. "Namaste Ravi ji, Chintu here calling for Sharma Salon: your order is ready."). Find the contact with contacts_search first; never call a number that is not in the contact book. ${CONFIRM_HELP} One call per request: never retry a placed call.`,
    sideEffect: true,
    parameters: recipientParams('Exact words spoken when the call is answered.'),
    async handler(ctx, args: Record<string, unknown>) {
      const r = await resolve(ctx, args, ON_BEHALF_LIMITS.callMessageChars);
      if ('error' in r) return r;
      const bucket = Math.floor(Date.now() / ON_BEHALF_LIMITS.repeatWindowMs);
      const key = createHash('sha256')
        .update(`${r.businessId}|${r.contact.id}|${r.text}|${bucket}`)
        .digest('hex');
      const call = await r.rt.call({
        businessId: r.businessId,
        userId: ctx.userId,
        to: r.contact.phone,
        name: r.contact.name,
        message: r.text,
        idempotencyKey: `on-behalf:${key.slice(0, 40)}`,
      });
      return { called: r.contact.name, call_id: call.id, status: call.status };
    },
  },
  {
    name: 'message_contact',
    description: `Send a WhatsApp message to a person from this business's contact book on the user's behalf, from the business's WhatsApp. Write \`message\` as the business would. Find the contact with contacts_search first; never message a number that is not in the contact book. ${CONFIRM_HELP}`,
    sideEffect: true,
    parameters: recipientParams('Exact WhatsApp text to send.'),
    async handler(ctx, args: Record<string, unknown>) {
      const r = await resolve(ctx, args, ON_BEHALF_LIMITS.messageChars);
      if ('error' in r) return r;
      const sent = await r.rt.message({
        businessId: r.businessId,
        userId: ctx.userId,
        to: r.contact.phone,
        name: r.contact.name,
        body: r.text,
      });
      if (sent.status === 'FAILED')
        return { error: `WhatsApp to ${r.contact.name} failed: ${sent.failureMessage ?? 'unknown error'}` };
      return { messaged: r.contact.name, message_id: sent.id, status: sent.status };
    },
  },
];
