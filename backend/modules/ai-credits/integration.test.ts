import { afterAll, beforeAll, expect, test } from 'bun:test';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import { createMockModel, ProviderError } from '../ai/adk';
import type { AiEngine } from '../ai/engine';
import * as aiMcp from '../ai/mcp-tools';
import { createAiRouter } from '../ai/router';
import { createDefaultToolRegistry } from '../ai/tools/registry';
import { hashMcpToken } from '../mcp/auth';
import { ALL_MCP_SCOPES, type JsonObject } from '../mcp/contracts';
import { mountMcp } from '../mcp/mount';
import { createAiCreditMcp } from './mcp-tools';
import { recordAiSupplierCost } from './metering';
import { createAiCreditPricePolicy } from './pricing';
import { AiCreditService } from './service';

const secret = 'isolated-fixture-ai-credit-jwt';
const cost = 3;
const allowance = 12;
const timeoutPrompt = 'Fixture provider timeout';
const pilotEnv = {
  D10_LITE_AI_CREDIT_MODE: 'pilot',
  D10_LITE_AI_CREDIT_RATE_CARD: JSON.stringify({
    version: 'integration-fixture-v1',
    rates: { assistant_text: cost },
  }),
  D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS: '',
  D10_LITE_AI_CREDIT_FINGERPRINT_SECRET: 'isolated-fixture-ai-credit-digest',
};
const savedEnv = new Map<string, string | undefined>();

let prisma: PrismaClient;
let server: Server;
let base: string;
let ledger: AiCreditService;
let owner: Awaited<ReturnType<typeof createTenant>>;
let other: Awaited<ReturnType<typeof createTenant>>;
let runs = 0;

async function createTenant(name: string) {
  const user = await prisma.user.create({
    data: { email: `${name}@example.test`, passwordHash: 'fixture', isVerified: true },
  });
  const business = await prisma.business.create({ data: { name, userId: user.id } });
  await prisma.user.update({ where: { id: user.id }, data: { businessId: business.id } });
  return {
    userId: user.id,
    businessId: business.id,
    userToken: jwt.sign({ userId: user.id }, secret, { expiresIn: '1h' }),
    remoteToken: `d10_mcp_${randomBytes(32).toString('base64url')}`,
  };
}

async function authorizeRemote(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const client = await prisma.mcpOAuthClient.create({
    data: { id: `ai-credit-fixture-${tenant.businessId}`, metadata: {} },
  });
  const expiresAt = new Date(Date.now() + 3600_000);
  const scopes = [...ALL_MCP_SCOPES];
  const grant = await prisma.mcpGrant.create({
    data: {
      clientId: client.id,
      businessId: tenant.businessId,
      subjectUserId: tenant.userId,
      resource: `${base}/mcp`,
      scopes,
      expiresAt,
    },
  });
  await prisma.mcpToken.create({
    data: { hash: hashMcpToken(tenant.remoteToken), kind: 'ACCESS', grantId: grant.id, scopes, expiresAt },
  });
}

beforeAll(async () => {
  const sqliteUri = `file:ai-credit-mcp-${randomUUID()}?mode=memory&cache=shared`;
  prisma = createPrismaClient(`file:${encodeURIComponent(sqliteUri)}`);
  const directory = new URL('../../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    const sql = await readFile(new URL(`${entry.name}/migration.sql`, directory), 'utf8');
    for (const statement of sql.split(';')) {
      if (statement.trim()) await prisma.$executeRawUnsafe(statement);
    }
  }
  owner = await createTenant('pilot-credit-business');
  other = await createTenant('other-credit-business');
  for (const [name, value] of Object.entries({
    ...pilotEnv,
    D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS: owner.businessId,
  })) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  ledger = new AiCreditService(prisma);
  await ledger.grant({
    businessId: owner.businessId,
    actorId: owner.userId,
    requestKey: 'ai-credit-smoke-grant',
    credits: allowance,
    reason: 'Fixture pilot credits',
  });

  const engine: AiEngine = {
    model: { ...createMockModel(), name: 'gemini', model: 'gemini-fixture-model' },
    tools: createDefaultToolRegistry(),
    async run(input) {
      expect(input.businessId).toBe(owner.businessId);
      expect(input.userId).toBe(owner.userId);
      runs++;
      expect(
        await recordAiSupplierCost({
          attemptKey: 'fixture-provider-call',
          provider: 'gemini',
          payer: 'd10',
          source: 'fixture_usage',
          status: 'estimated',
          currency: 'USD',
          costMicros: 83,
          inputTokens: 48,
          outputTokens: 11,
        }),
      ).toBe('recorded');
      if (input.messages.at(-1)?.content === timeoutPrompt)
        throw new ProviderError('Model request failed', 'provider_http_error', 408);
      return {
        content: 'The test assistant completed its work.',
        status: 'ok',
        steps: 1,
        toolCalls: [],
        usage: { model: 'gemini-fixture-model', inputTokens: 48, outputTokens: 11, costUsd: 0.000083 },
      };
    },
  };
  aiMcp.configureAiMcp({ prisma, engine });
  const app = express();
  app.use(express.json());
  app.use('/api/ai', createAiRouter(prisma, secret, engine));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an IP listener.');
  base = `http://127.0.0.1:${address.port}`;
  mountMcp(app, prisma, secret, {
    config: { enabled: true, baseUrl: base, appUrl: base },
    contributions: [createAiCreditMcp(ledger, createAiCreditPricePolicy()), aiMcp],
  });
  await authorizeRemote(owner);
  await authorizeRemote(other);
});

afterAll(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma?.$disconnect();
});

async function remoteTool(name: string, args: JsonObject, tenant = owner) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tenant.remoteToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${body}`);
  const frame = response.headers.get('content-type')?.includes('text/event-stream')
    ? body
        .split(/\r?\n/)
        .find((line) => line.startsWith('data: '))
        ?.slice(6)
    : body;
  if (!frame) throw new Error(`MCP returned no result for ${name}.`);
  const rpc = JSON.parse(frame) as {
    result?: { isError?: boolean; structuredContent: JsonObject };
    error?: JsonObject;
  };
  if (!rpc.result) throw new Error(`MCP protocol failure for ${name}: ${JSON.stringify(rpc.error)}`);
  return rpc.result;
}

async function browserTool(name: string, args: JsonObject, tenant = owner) {
  const response = await fetch(`${base}/api/mcp/session/tools/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tenant.userToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ arguments: args }),
  });
  if (!response.ok) throw new Error(`Browser MCP HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as { result?: JsonObject; error?: JsonObject };
}

test('pilot MCP quotes, authorizes and charges one assistant job across remote and web surfaces', async () => {
  const before = await remoteTool('get_ai_credit_balance', {});
  expect(before.structuredContent).toMatchObject({
    available_credits: allowance,
    held_credits: 0,
    total_spent_credits: 0,
  });
  const quote = await remoteTool('estimate_ai_credit_job', { feature: 'assistant_text', requested_units: 1 });
  expect(quote.structuredContent).toMatchObject({
    mode: 'pilot',
    maximum_credits: cost,
    creates_hold: false,
    may_start_with_credits: true,
  });
  const maximum = quote.structuredContent.maximum_credits as number;
  const draft = {
    prompt: 'Prepare a status update for my business.',
    idempotency_key: 'ai-credit-smoke-assistant',
  };

  expect(await remoteTool('run_assistant', draft)).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'INVALID_ARGUMENT' } },
  });
  expect(await browserTool('run_assistant', { ...draft, max_credits: maximum - 1 })).toMatchObject({
    error: { code: 'INVALID_ARGUMENT' },
  });
  expect(runs).toBe(0);
  expect(await prisma.aiCreditJob.count({ where: { businessId: owner.businessId } })).toBe(0);
  const deterministic = await remoteTool('get_connection_context', {});
  expect(deterministic.isError).toBeUndefined();
  expect(await ledger.getBalance(owner.businessId)).toMatchObject({
    availableCredits: allowance,
    heldCredits: 0,
    spentCredits: 0,
  });

  const approved = { ...draft, max_credits: maximum };
  const run = await remoteTool('run_assistant', approved);
  expect(run.structuredContent).toMatchObject({
    content: 'The test assistant completed its work.',
    status: 'ok',
    ai_credit: { status: 'succeeded', max_credits: cost, charged_credits: cost, delivered_units: 1 },
    usage: { input_tokens: 48, output_tokens: 11 },
  });
  const { job_id } = run.structuredContent.ai_credit as { job_id: string };
  const sameRequest = await browserTool('run_assistant', approved);
  expect(sameRequest.result).toMatchObject({
    status: 'replayed',
    ai_credit: { job_id, charged_credits: cost },
  });
  const rest = await fetch(`${base}/api/ai/run`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${owner.userToken}`,
      'content-type': 'application/json',
      'Idempotency-Key': draft.idempotency_key,
      'X-D10-Max-Credits': String(maximum),
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: draft.prompt }] }),
  });
  expect(rest.status).toBe(200);
  expect(await rest.json()).toMatchObject({ status: 'replayed', ai_credit: { job_id } });
  expect(
    await remoteTool('run_assistant', { ...approved, prompt: 'Prepare a different update.' }),
  ).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'CONFLICT' } },
  });
  expect(runs).toBe(1);
  expect(await prisma.aiCreditJob.count({ where: { businessId: owner.businessId } })).toBe(1);
  expect(
    await prisma.aiCreditCost.findMany({ where: { businessId: owner.businessId, jobId: job_id } }),
  ).toMatchObject([
    { status: 'estimated', currency: 'USD', costMicros: 83, inputTokens: 48, outputTokens: 11 },
  ]);

  const balance = await browserTool('get_ai_credit_balance', {});
  expect(balance.result).toMatchObject({
    available_credits: allowance - cost,
    held_credits: 0,
    total_spent_credits: cost,
  });
  const publicReceipt = (await remoteTool('get_ai_credit_receipt', { job_id })).structuredContent;
  expect(publicReceipt).toMatchObject({
    receipt: { job_id, feature: 'assistant_text', status: 'succeeded', charged_credits: cost },
  });
  expect(publicReceipt.receipt).not.toHaveProperty('result');
  expect(publicReceipt.receipt).not.toHaveProperty('cost_micros');
  expect(publicReceipt.receipt).not.toHaveProperty('request_fingerprint');
  expect((await remoteTool('get_ai_credit_balance', {}, other)).structuredContent).toMatchObject({
    available_credits: 0,
    total_spent_credits: 0,
  });
  expect(await remoteTool('get_ai_credit_receipt', { job_id }, other)).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'NOT_FOUND' } },
  });
  expect(
    await prisma.aiCreditMovement.count({ where: { businessId: owner.businessId, jobId: job_id } }),
  ).toBe(2);

  const timedOutInput = {
    prompt: timeoutPrompt,
    max_credits: cost,
    idempotency_key: 'provider-timeout-fixture',
  };
  const timedOut = (await remoteTool('run_assistant', timedOutInput)).structuredContent;
  expect(timedOut).toMatchObject({
    status: 'pending',
    reason: 'uncertain_provider_result',
    ai_credit: { status: 'pending', charged_credits: null },
  });
  const pending = (await browserTool('run_assistant', timedOutInput)).result;
  expect(pending).toMatchObject({ status: 'pending', ai_credit: timedOut.ai_credit });
  expect(runs).toBe(2);
  expect(await ledger.getBalance(owner.businessId)).toMatchObject({
    heldCredits: cost,
    availableCredits: allowance - cost * 2,
    spentCredits: cost,
  });
});
