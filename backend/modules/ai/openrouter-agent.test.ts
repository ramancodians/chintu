import { expect, test } from 'bun:test';
import { availableModelLevels, openRouterModels } from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import { BusinessTool, runAgent } from './adk';
import { getAiModelAccess, resolveAiModelLevel } from './model-access';
import { createOpenRouterClient } from './openrouter-client';

test('AI plan levels are bounded by the configured active plan', () => {
  expect(availableModelLevels(null)).toEqual(['fast']);
  expect(availableModelLevels('ai_starter')).toEqual(['fast']);
  expect(availableModelLevels('ai_plus')).toEqual(['fast', 'balanced']);
  expect(availableModelLevels('ai_pro')).toEqual(['fast', 'balanced', 'advanced']);
  expect(availableModelLevels('constructor')).toEqual(['fast']);
});

test('an expired AI plan or a missing business cannot select an advanced model', async () => {
  const now = Date.now();
  const subscription = {
    planId: 'ai_pro',
    paidFrom: new Date(now - 2_000),
    paidThrough: new Date(now + 5_000),
  };
  const client = {
    businessPlanSubscription: {
      findMany: async () => [
        { ...subscription, planId: 'ai_starter', paidThrough: new Date(now + 60_000) },
        subscription,
      ],
    },
  } as unknown as PrismaClient;
  expect((await getAiModelAccess(client, 'workspace')).levels.map(({ level }) => level)).toEqual([
    'fast',
    'balanced',
    'advanced',
  ]);
  expect(await resolveAiModelLevel(client, 'workspace', 'advanced')).toBe('advanced');
  subscription.paidThrough = new Date(now - 1_000);
  await expect(resolveAiModelLevel(client, 'workspace', 'advanced')).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(resolveAiModelLevel(client, null, 'balanced')).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('OpenRouter assistant calls only registered tools, replays their outputs, and reports usage', async () => {
  const calls: Array<Record<string, any>> = [];
  const supplier: typeof fetch = Object.assign(
    async (...[url, init]: Parameters<typeof fetch>) => {
      expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-key');
      calls.push(JSON.parse(String(init?.body)));
      const second = calls.length === 2;
      return Response.json({
        choices: [
          {
            message: second
              ? { content: 'The workspace context was preserved.' }
              : {
                  tool_calls: [
                    {
                      id: 'call-test',
                      type: 'function',
                      function: { name: 'read_context', arguments: '{}' },
                    },
                  ],
                  reasoning_details: [{ type: 'reasoning.encrypted', data: 'test-detail' }],
                },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.0015 },
      });
    },
    { preconnect: fetch.preconnect },
  );
  const records: string[] = [];
  const businessTool = new BusinessTool(
    {
      name: 'read_context',
      description: 'Check workspace context',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      handler: (ctx) => ({ business: ctx.businessId }),
    },
    { userId: 'owner', businessId: 'test-business' },
    (record) => records.push(record.id),
  );
  const result = await runAgent({
    model: {
      name: 'openrouter',
      model: openRouterModels.text.balanced,
      client: createOpenRouterClient({ apiKey: 'unit-test-key', fetch: supplier }),
    },
    userId: 'owner',
    newMessage: { role: 'user', parts: [{ text: 'Check the workspace.' }] },
    maxLlmCalls: 3,
    tools: [businessTool],
  });

  expect(records).toEqual(['call-test']);
  expect(calls[0]?.model).toBe(openRouterModels.text.balanced);
  expect(calls[0]?.provider).toEqual({ data_collection: 'deny', require_parameters: true, sort: 'price' });
  expect(calls[1]?.messages[1]?.reasoning_details[0]?.data).toBe('test-detail');
  expect(calls[1]?.messages[2]).toMatchObject({
    role: 'tool',
    tool_call_id: 'call-test',
    content: '{"business":"test-business"}',
  });
  expect(result).toMatchObject({
    text: 'The workspace context was preserved.',
    inputTokens: 20,
    outputTokens: 6,
    llmCalls: 2,
    costUsd: 0.003,
    limitReached: false,
  });
});
