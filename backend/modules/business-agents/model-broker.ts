import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { textProviderRouting } from '../../config/ai-models';
import { businessHermesProfile, businessHermesProfileVersion } from '../../config/business-agents';
import type { PrismaClient } from '../../generated/prisma/client';
import { getAiModelAccess } from '../ai/model-access';
import type { createOpenRouterClient } from '../ai/openrouter-client';
import type { BusinessAgentLease } from './provisioning';

const bodyLimit = 64 * 1024;
const bodyTimeoutMs = 5_000;
const completionTimeoutMs = 15_000;
const maxCompletionTokens = 512;
const cacheHeaders = { 'Cache-Control': 'no-store' };

type ModelLease = Omit<BusinessAgentLease, 'leaseExpiresAt'>;
type OpenRouter = ReturnType<typeof createOpenRouterClient>;

const positiveInt = z.number().int().positive();
const tokenCount = z.number().int().nonnegative();
const ChatRequest = z
  .object({
    model: z.string().min(1).max(128),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'developer', 'user', 'assistant']),
            content: z.string().min(1).max(32_768),
            reasoning_content: z.string().max(32_768).optional(),
          })
          .strict()
          .refine((message) => message.reasoning_content === undefined || message.role === 'assistant')
          // Hermes adds reasoning_content when replaying assistant history.
          .transform(({ role, content }) => ({ role, content })),
      )
      .min(1)
      .max(32),
    max_tokens: positiveInt.optional(),
    max_completion_tokens: positiveInt.optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().gt(0).max(1).optional(),
    n: z.literal(1).optional(),
    tools: z.array(z.never()).max(0).optional(),
    tool_choice: z.literal('none').optional(),
    stream: z.boolean().optional(),
    stream_options: z.object({ include_usage: z.boolean().optional() }).strict().optional(),
  })
  .strict();

const Completion = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.enum(['stop', 'length']),
      message: z.object({ role: z.literal('assistant'), content: z.string().min(1).max(16_384) }),
    }),
  ]),
  usage: z.object({
    prompt_tokens: tokenCount,
    completion_tokens: tokenCount,
    total_tokens: tokenCount,
    cost: z.number().nonnegative().optional(),
  }),
});

class OversizedBody extends Error {}

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

async function readJson(message: Request | Response, signal: AbortSignal): Promise<unknown> {
  if (Number(message.headers.get('content-length')) > bodyLimit) {
    void message.body?.cancel().catch(() => {});
    throw new OversizedBody();
  }
  if (!message.body) throw new Error('Missing body');
  const reader = message.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  try {
    signal.throwIfAborted();
    while (!finished) {
      const next = await reader.read();
      signal.throwIfAborted();
      finished = next.done;
      if (next.done) break;
      size += next.value.byteLength;
      if (size > bodyLimit) throw new OversizedBody();
      chunks.push(next.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!finished) cancel();
    reader.releaseLock();
  }
}

function errorResponse(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: cacheHeaders });
}

async function isLeaseCurrent(db: PrismaClient, lease: ModelLease) {
  const [row] = await db.$queryRaw<{ current: boolean }[]>`
    SELECT TRUE AS "current"
    FROM "BusinessAgent" AS agent
    JOIN "Business" AS business ON business."id" = agent."businessId"
      AND business."userId" = agent."ownerUserId" AND business."onboardedAt" IS NOT NULL
    JOIN "User" AS owner ON owner."id" = business."userId" AND owner."isVerified" = TRUE
    WHERE agent."businessId" = ${lease.businessId}
      AND agent."ownerUserId" = ${lease.ownerUserId}
      AND agent."profileName" = ${lease.profileName}
      AND agent."profileVersion" = ${lease.profileVersion}
      AND agent."generation" = ${lease.generation}
      AND agent."leaseToken" = ${lease.leaseToken}
      AND (
        (agent."status" = 'READY' AND agent."readyAt" IS NOT NULL)
        OR (agent."status" = 'STARTING' AND agent."leaseExpiresAt" > statement_timestamp() AT TIME ZONE 'UTC')
      )
  `;
  return row?.current === true;
}

function formatCompletion(
  chat: z.infer<typeof ChatRequest>,
  completion: z.infer<typeof Completion>,
): Response {
  const base = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1_000),
    model: chat.model,
  };
  const [choice] = completion.choices;
  const usage = completion.usage;
  if (!chat.stream) {
    return Response.json(
      { ...base, object: 'chat.completion', choices: [{ index: 0, ...choice }], usage },
      { headers: cacheHeaders },
    );
  }

  const { include_usage: includeUsage } = chat.stream_options ?? {};
  const chunk = (delta: Record<string, string>, reason: string | null) => ({
    ...base,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: reason }],
    ...(includeUsage ? { usage: null } : {}),
  });
  const frames: unknown[] = [
    chunk({ role: 'assistant' }, null),
    chunk({ content: choice.message.content }, null),
    chunk({}, choice.finish_reason),
  ];
  if (includeUsage) frames.push({ ...base, object: 'chat.completion.chunk', choices: [], usage });
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    {
      headers: { ...cacheHeaders, 'Content-Type': 'text/event-stream; charset=utf-8' },
    },
  );
}

/** A private OpenAI-compatible read-only model route for a single fenced Hermes runtime. */
export function createBusinessAgentModelBroker({
  db,
  lease,
  authToken,
  openRouter,
}: {
  db: PrismaClient;
  lease: ModelLease;
  authToken: string;
  openRouter: OpenRouter;
}): (request: Request) => Promise<Response> {
  const binding = { ...lease };
  const boundProfile =
    /^[a-zA-Z0-9_-]{1,128}$/.test(binding.businessId) &&
    businessHermesProfile(binding.businessId).name === binding.profileName &&
    binding.profileVersion === businessHermesProfileVersion &&
    Number.isSafeInteger(binding.generation) &&
    binding.generation > 0 &&
    Boolean(binding.ownerUserId && binding.leaseToken);
  const secret = /^[\x21-\x7e]{1,4096}$/.test(authToken) ? digest(authToken) : null;

  return async (request) => {
    const bearer = request.headers.get('authorization');
    if (
      !secret ||
      !bearer ||
      !/^Bearer /i.test(bearer) ||
      !timingSafeEqual(digest(bearer.slice(7)), secret)
    ) {
      return errorResponse(401, 'invalid_api_key', 'Invalid broker credential.');
    }
    if (!boundProfile) return errorResponse(403, 'lease_unavailable', 'The runtime lease is unavailable.');

    const { pathname } = new URL(request.url);
    const listModels = request.method === 'GET' && pathname === '/v1/models';
    const createCompletion = request.method === 'POST' && pathname === '/v1/chat/completions';
    if (!listModels && !createCompletion) return errorResponse(404, 'not_found', 'Unknown model route.');

    let chat: z.infer<typeof ChatRequest> | undefined;
    if (createCompletion) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(bodyTimeoutMs)]);
      try {
        const parsed = ChatRequest.safeParse(await readJson(request, signal));
        if (parsed.success) chat = parsed.data;
      } catch (error) {
        if (error instanceof OversizedBody)
          return errorResponse(413, 'body_too_large', 'Request is too large.');
        if (signal.aborted) return errorResponse(408, 'request_timeout', 'Request timed out.');
      }
      if (!chat) return errorResponse(400, 'invalid_request', 'Supply a bounded text-only chat request.');
    }

    let access: Awaited<ReturnType<typeof getAiModelAccess>>;
    try {
      access = await getAiModelAccess(db, binding.businessId);
      if (!(await isLeaseCurrent(db, binding))) {
        return errorResponse(403, 'lease_unavailable', 'The runtime lease is unavailable.');
      }
    } catch {
      return errorResponse(503, 'broker_unavailable', 'The model broker is temporarily unavailable.');
    }
    if (!chat) {
      return Response.json(
        {
          object: 'list',
          data: access.levels.map(({ model }) => ({
            id: model,
            object: 'model',
            created: 0,
            owned_by: 'chintu',
          })),
        },
        { headers: cacheHeaders },
      );
    }
    const selected = access.levels.find(({ model }) => model === chat.model);
    if (!selected) return errorResponse(403, 'model_not_allowed', 'The selected model is unavailable.');

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(completionTimeoutMs)]);
    try {
      signal.throwIfAborted();
      const upstream = await openRouter.post(
        'chat/completions',
        {
          model: selected.model,
          messages: chat.messages,
          max_tokens: Math.min(chat.max_completion_tokens ?? chat.max_tokens ?? 256, maxCompletionTokens),
          ...(chat.temperature === undefined ? {} : { temperature: chat.temperature }),
          ...(chat.top_p === undefined ? {} : { top_p: chat.top_p }),
          provider: { ...textProviderRouting },
          stream: false,
        },
        { signal, timeoutMs: completionTimeoutMs },
      );
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        return errorResponse(502, 'provider_unavailable', 'The model provider is unavailable.');
      }
      const completion = Completion.safeParse(await readJson(upstream, signal));
      if (!completion.success) {
        return errorResponse(502, 'invalid_completion', 'The model returned an unusable completion.');
      }
      return formatCompletion(chat, completion.data);
    } catch {
      return signal.aborted
        ? errorResponse(504, 'provider_timeout', 'The model request timed out.')
        : errorResponse(502, 'provider_unavailable', 'The model provider is unavailable.');
    }
  };
}
