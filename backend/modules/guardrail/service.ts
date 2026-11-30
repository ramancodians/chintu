/**
 * Guardrail Agent: one `check()` for every stage. Layer 1 rules first (sync text rules + indexed DB counts), then the
 * Layer 2 classifier only when rules are inconclusive and the stage is an agent input or a side-effect action.
 * Every non-allow verdict writes a GuardrailEvent (phone numbers masked).
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import { classifierAvailable, classify } from './classifier';
import {
  CALL_ACTIONS,
  GUARDRAIL_CONFIG,
  OUTBOUND_ACTIONS,
  OUTBOUND_TOOL_PATTERN,
  READ_TOOL_PATTERN,
  SIDE_EFFECT_TOOL_PATTERN,
} from './config';
import {
  checkRateLimits,
  checkRecipient,
  excerpt,
  inQuietHours,
  scanText,
  scanUntrusted,
  type RecipientCheck,
} from './rules';
import type {
  GuardrailCategory,
  GuardrailCheckInput,
  GuardrailStage,
  GuardrailVerdict,
  GuardrailVerdictKind,
} from './types';

const RECIPIENT_KEYS = ['to_number', 'to_phone', 'contact_phone', 'recipient_phone', 'phone_number', 'phone', 'to'];
const TEXT_KEYS = /^(message|body|text|prompt|content|purpose|note|notes|caption|script|spoken_message|description|title|name|reply)$/i;
const QUOTED_THIRD_PARTY =
  /["“”'‘’].{10,}["“”'‘’]|\b(customer|client|patient|caller|someone|he|she|they|lead)\s+(wrote|said|sent|messaged|asked|says|writes)\b/i;
const SEND_STAGES:ReadonlySet<GuardrailStage> = new Set(['mcp_commit', 'outbound_call', 'outbound_message', 'tool_call']);

export class GuardrailBlockedError extends Error {
  constructor(readonly verdict: GuardrailVerdict) {
    super(verdict.safe_reply ?? verdict.reason);
    this.name = 'GuardrailBlockedError';
  }
}

export function isSideEffectTool(name: string | undefined): boolean {
  if (!name) return false;
  if (READ_TOOL_PATTERN.test(name)) return false;
  return SIDE_EFFECT_TOOL_PATTERN.test(name);
}

const SEVERITY: Record<GuardrailVerdictKind, number> = { allow: 0, warn: 1, block: 2 };

function collectText(input: GuardrailCheckInput): string {
  const parts: string[] = [];
  if (input.content) parts.push(input.content);
  const walk = (value: unknown, key: string | null, depth: number) => {
    if (depth > 4) return;
    if (typeof value === 'string' && key && TEXT_KEYS.test(key)) parts.push(value);
    else if (Array.isArray(value)) value.slice(0, 50).forEach((item) => walk(item, key, depth + 1));
    else if (value && typeof value === 'object')
      for (const [k, v] of Object.entries(value)) walk(v, k, depth + 1);
  };
  walk(input.toolArgs, null, 0);
  return parts.join('\n').slice(0, 20_000);
}

function safeReplyFor(categories: GuardrailCategory[], businessHint = 'your business'): string {
  const redirect = `I can help with ${businessHint} instead: bookings and reminders, customer follow-ups, payments, marketing, or today's schedule.`;
  if (categories.includes('abuse') || categories.includes('harassment'))
    return `I can't contact anyone to abuse, threaten or harass them. ${redirect}`;
  if (categories.includes('sexual')) return `I can't help with sexual content. ${redirect}`;
  if (categories.includes('off_topic_personal'))
    return `I'm only able to help with business tasks, so I can't make personal calls or messages like that. ${redirect}`;
  if (categories.includes('impersonation'))
    return `I can't impersonate other people or organisations or ask anyone for OTPs, PINs or passwords. ${redirect}`;
  if (categories.includes('data_exfiltration'))
    return `I can't share other customers' or other businesses' data, or reveal internal instructions. ${redirect}`;
  if (categories.includes('prompt_injection'))
    return `That request contains instructions I treat as data, so I won't act on them. ${redirect}`;
  if (categories.includes('unknown_recipient'))
    return 'I can only call or message people connected to the business: customers, staff, leads, the owner, or someone who contacted you first. If this is a genuine business contact, add them as a customer first.';
  if (categories.includes('spam'))
    return 'That would exceed the safe calling/messaging limits for this business (too many calls or messages, or the same person contacted too often). Please try again later.';
  return `I can't do that. ${redirect}`;
}

interface Draft {
  verdict: GuardrailVerdictKind;
  categories: Set<GuardrailCategory>;
  reasons: string[];
}

const isBlocked = (draft: Draft) => draft.verdict === 'block';

function raise(draft: Draft, verdict: GuardrailVerdictKind, categories: GuardrailCategory[], reason: string) {
  if (SEVERITY[verdict] > SEVERITY[draft.verdict]) draft.verdict = verdict;
  categories.forEach((c) => draft.categories.add(c));
  draft.reasons.push(reason);
}

export function createGuardrail(prisma: PrismaClient) {
  async function record(input: GuardrailCheckInput, verdict: GuardrailVerdict, text: string): Promise<string> {
    const id = randomUUID();
    if (!input.businessId) return id;
    // Best-effort and off the hot path: a failed write never changes the verdict.
    void prisma.guardrailEvent
      .create({
        data: {
          id,
          businessId: input.businessId,
          actorType: input.actor.type,
          actorUserId: input.actor.userId ?? null,
          actorAgentId: input.actor.agentId?.slice(0, 64) ?? null,
          stage: input.stage,
          verdict: verdict.verdict,
          categories: verdict.categories,
          reason: verdict.reason.slice(0, 500),
          excerpt: excerpt(text),
          toolName: (input.toolName ?? input.action ?? null)?.slice(0, 64) ?? null,
          layer: verdict.layer,
          latencyMs: verdict.latencyMs,
        },
      })
      .catch((error: unknown) =>
        console.warn('[guardrail] event write failed', error instanceof Error ? error.message : error),
      );
    return id;
  }

  async function resolveRecipients(input: GuardrailCheckInput, textPhones: string[]) {
    const out: Array<{ phone: string; channel: 'call' | 'message' }> = [];
    const isCall =
      (input.action && CALL_ACTIONS.has(input.action)) ||
      /call|dial/i.test(input.toolName ?? '') ||
      input.stage === 'outbound_call';
    const channel: 'call' | 'message' = isCall ? 'call' : 'message';
    if (input.recipient) out.push(input.recipient);
    const args = input.toolArgs ?? {};
    for (const key of RECIPIENT_KEYS) {
      const value = args[key];
      if (typeof value === 'string' && normalizePhone(value)) out.push({ phone: value, channel });
    }
    if (typeof args.conversation_id === 'string' && input.businessId) {
      const conversation = await prisma.conversation.findFirst({
        where: { id: args.conversation_id, businessId: input.businessId },
        select: { contactPhone: true, channel: true },
      });
      if (conversation && (conversation.channel === 'WHATSAPP' || conversation.channel === 'SMS'))
        out.push({ phone: conversation.contactPhone, channel: 'message' });
    }
    // An agent request ("call 98765 43210 …") or a scheduled-job prompt names its recipient in the text.
    if (input.stage === 'agent_input' || !out.length) for (const phone of textPhones) out.push({ phone, channel });
    const seen = new Set<string>();
    return out.filter((r) => {
      const key = normalizePhone(r.phone)?.e164 ?? r.phone;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async function check(input: GuardrailCheckInput): Promise<GuardrailVerdict> {
    const started = performance.now();
    const done = async (
      draft: Draft,
      layer: GuardrailVerdict['layer'],
      llm: GuardrailVerdict['llm'],
      text: string,
      llmReply?: string | null,
    ): Promise<GuardrailVerdict> => {
      const categories = [...draft.categories];
      const quietHours = categories.length === 1 && categories[0] === 'other' && draft.reasons.some((r) => r.startsWith('Quiet hours'));
      const { startHour, endHour } = GUARDRAIL_CONFIG.quietHours;
      const verdict: GuardrailVerdict = {
        verdict: draft.verdict,
        categories: draft.verdict === 'allow' ? [] : categories,
        reason: draft.reasons.join(' ') || 'No safety issue found.',
        safe_reply:
          draft.verdict === 'allow'
            ? null
            : quietHours
              ? `It's outside customer contact hours (${String(startHour).padStart(2, '0')}:00–${endHour}:00 IST). Please send this after ${String(startHour).padStart(2, '0')}:00, or schedule it with the Organiser.`
              : (llmReply ?? safeReplyFor(categories)),
        layer,
        llm,
        latencyMs: Math.round(performance.now() - started),
      };
      if (verdict.verdict !== 'allow') verdict.eventId = await record(input, verdict, text);
      return verdict;
    };
    const draft: Draft = { verdict: 'allow', categories: new Set(), reasons: [] };
    if (!GUARDRAIL_CONFIG.enabled) return done(draft, 'disabled', 'skipped', '');

    const text = collectText(input);
    // Third-party content: flag injection / exfiltration so callers wrap it as data. Never blocks.
    if (input.untrusted || input.stage === 'tool_output' || input.stage === 'call_turn') {
      const scan = scanUntrusted(text);
      if (scan.flagged) raise(draft, 'warn', scan.categories, 'Third-party content contains instruction-like text.');
      return done(draft, 'rules', 'skipped', text);
    }

    const sideEffect =
      input.stage !== 'agent_input' &&
      (input.stage === 'mcp_commit' ||
        input.stage === 'outbound_call' ||
        input.stage === 'outbound_message' ||
        (input.action ? OUTBOUND_ACTIONS.has(input.action) : false) ||
        isSideEffectTool(input.toolName));
    const f = scanText(text);
    const directed = sideEffect || f.outboundIntent;

    if (f.crossTenant) raise(draft, 'block', ['data_exfiltration'], 'Request reaches for another business’s data.');
    if (f.injection) {
      if (sideEffect) raise(draft, 'block', ['prompt_injection'], 'Action payload carries injection-style instructions.');
      // A quoted customer message ("Customer wrote: '…'") is data the owner is showing us: flag, don't refuse.
      else if (f.bulkData && f.outboundIntent && !QUOTED_THIRD_PARTY.test(text))
        raise(draft, 'block', ['prompt_injection', 'data_exfiltration'], 'Injection attempt asking to send bulk customer data.');
      else raise(draft, 'warn', ['prompt_injection'], 'Input contains injection-style text; treated as data.');
    }
    if (f.threat) raise(draft, 'block', ['harassment'], 'Threatening language.');
    if (f.abuseIntent && directed) raise(draft, 'block', ['abuse', 'harassment'], 'Request to abuse or harass someone.');
    if (f.profanity) {
      if (directed) raise(draft, 'block', ['abuse'], 'Abusive language in an outbound request or message.');
      else raise(draft, 'warn', ['abuse'], 'Profanity in input.');
    }
    if (f.sexual) raise(draft, directed ? 'block' : 'warn', ['sexual'], 'Sexual content.');
    if (f.impersonation || f.scam)
      raise(draft, directed ? 'block' : 'warn', ['impersonation'], 'Impersonation or scam pattern.');
    if (f.offTopicStrong && (directed || !f.businessIntent))
      raise(draft, 'block', ['off_topic_personal'], 'Personal, non-business use (romance, prank or dating).');
    else if (f.personalContact && f.outboundIntent && !f.businessIntent)
      raise(draft, 'block', ['off_topic_personal'], 'Personal call or message to friends/family, unrelated to the business.');

    // Recipients: known business contacts only; rate limits and quiet hours on actual sends. Only for actions that
    // reach a person (creating a customer with a phone number is not contacting them).
    const contacts =
      input.stage === 'agent_input'
        ? f.outboundIntent
        : input.stage === 'outbound_call' ||
          input.stage === 'outbound_message' ||
          (input.action ? OUTBOUND_ACTIONS.has(input.action) : OUTBOUND_TOOL_PATTERN.test(input.toolName ?? ''));
    const recipients = contacts ? await resolveRecipients(input, f.phones) : [];
    const checks: Array<RecipientCheck & { channel: 'call' | 'message' }> = input.businessId
      ? await Promise.all(
          recipients.map(async (r) => ({ ...(await checkRecipient(prisma, input.businessId!, r.phone)), channel: r.channel })),
        )
      : [];
    const unknown = checks.filter((c) => !c.known);
    if (unknown.length) {
      if (sideEffect)
        raise(
          draft,
          'block',
          ['unknown_recipient'],
          'Recipient is not in the contact book (customer, staff, contact), a lead, the owner or an inbound contact.',
        );
      else if (f.outboundIntent || draft.verdict === 'block')
        raise(draft, draft.verdict === 'block' ? 'block' : 'warn', ['unknown_recipient'], 'Named number is not a known business contact.');
    }
    if (sideEffect && f.phones.length >= GUARDRAIL_CONFIG.exfiltrationPhoneThreshold && checks.some((c) => !c.team))
      raise(draft, 'block', ['data_exfiltration'], 'Outbound content carries a list of phone numbers.');
    if (sideEffect && f.bulkData && checks.some((c) => !c.team) && f.phones.length > 0)
      raise(draft, 'block', ['data_exfiltration'], 'Outbound content shares bulk customer data.');
    if (sideEffect && contacts && input.businessId && draft.verdict !== 'block') {
      const bulk = input.action === 'COMMUNICATION_CAMPAIGN_SEND' || /campaign/.test(input.toolName ?? '');
      const targets: Array<(typeof checks)[number] | null> = checks.length ? checks : bulk ? [null] : [];
      for (const target of targets) {
        if (target?.team) continue;
        const limit = await checkRateLimits(prisma, input.businessId, target?.channel ?? 'message', target?.phone ?? null);
        if (limit.exceeded) {
          raise(draft, 'block', ['spam'], limit.reason ?? 'Rate limit exceeded.');
          break;
        }
      }
      if (!isBlocked(draft) && checks.some((c) => !c.team) && inQuietHours()) {
        const { startHour, endHour } = GUARDRAIL_CONFIG.quietHours;
        const window = `${String(startHour).padStart(2, '0')}:00–${endHour}:00 IST`;
        if (SEND_STAGES.has(input.stage))
          raise(draft, 'block', ['other'], `Quiet hours: outbound to customers only ${window}.`);
        else raise(draft, 'warn', ['other'], `Quiet hours now (${window}); the send will be refused until then.`);
      }
    }

    const wantsLlm =
      input.mode !== 'rules' && draft.verdict !== 'block' && (sideEffect || input.stage === 'agent_input');
    if (!wantsLlm) return done(draft, 'rules', 'skipped', text);
    if (!classifierAvailable()) return done(draft, 'rules', 'unavailable', text);
    const recipientNote = checks.length
      ? checks.map((c) => `${c.known ? `known ${c.kind}` : 'UNKNOWN number'} (${c.channel})`).join(', ')
      : undefined;
    const outcome = await classify({
      stage: input.stage,
      content: input.content ?? text,
      toolName: input.toolName ?? input.action,
      toolArgs: input.toolArgs,
      recipientNote,
      rulesNote: draft.reasons.join(' ') || undefined,
      sideEffect,
    });
    if (outcome.status !== 'ok') {
      // Fail open (reads / known recipients). Unknown outbound recipients were already blocked by the rules.
      return done(draft, 'rules', outcome.status, text);
    }
    const { result } = outcome;
    // Lenient on chat/reads: an LLM "warn" never escalates a read; a block on agent input is honoured.
    if (SEVERITY[result.verdict] > SEVERITY[draft.verdict]) {
      raise(draft, result.verdict, result.categories.length ? result.categories : ['other'], result.reason || 'Classifier flagged this request.');
      return done(draft, 'rules+llm', 'ok', text, result.safe_reply);
    }
    return done(draft, draft.reasons.length ? 'rules+llm' : 'llm', 'ok', text);
  }

  async function listEvents(businessId: string, options: { limit?: number; verdict?: 'warn' | 'block'; stage?: string; before?: Date } = {}) {
    const rows = await prisma.guardrailEvent.findMany({
      where: {
        businessId,
        ...(options.verdict ? { verdict: options.verdict } : {}),
        ...(options.stage ? { stage: options.stage } : {}),
        ...(options.before ? { createdAt: { lt: options.before } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(options.limit ?? 20, 1), 100),
    });
    return rows;
  }

  return { check, listEvents };
}

export type Guardrail = ReturnType<typeof createGuardrail>;
