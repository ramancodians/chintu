import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import { ALL_MCP_SCOPES, type JsonObject, type McpPrincipal } from '../mcp/contracts';
import { createMcpExecutor } from '../mcp/executor';
import { createMcpRegistry } from '../mcp/registry';
import { accountingCsv, invoiceTotals } from './billing-calculations';
import { customerPaymentActivity, salesMcp } from './index';

let prisma: PrismaClient;
let executor: ReturnType<typeof createMcpExecutor>;
let owner: McpPrincipal;
let otherOwner: McpPrincipal;
let customerId: string;
let conversationId: string;

async function call(name: string, args: JsonObject, principal = owner) {
  const outcome = await executor.callTool(principal, name, args);
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  return outcome.result;
}

async function commit(operation: JsonObject) {
  return call('commit_operation', {
    operation_id: operation.operation_id,
    operation_token: operation.operation_token,
  });
}

async function org(email: string): Promise<McpPrincipal> {
  const user = await prisma.user.create({ data: { email, passwordHash: 'test', isVerified: true } });
  const business = await prisma.business.create({ data: { name: email, userId: user.id } });
  return {
    subjectUserId: user.id,
    businessOwnerUserId: user.id,
    businessId: business.id,
    clientId: 'webmcp',
    grantId: 'session',
    scopes: ALL_MCP_SCOPES,
    timezone: 'Asia/Kolkata',
  };
}

beforeAll(async () => {
  // Encode the SQLite URI as the file path so libSQL forwards its named in-memory mode to SQLite.
  const memoryUri = `file:d10-sales-${randomUUID()}?mode=memory&cache=shared`;
  prisma = createPrismaClient(`file:${encodeURIComponent(memoryUri)}`);
  for (const migration of [
    '20261120094952_init',
    '20261120190000_mcp_sales',
    '20261120190200_mcp_presence',
  ]) {
    const source = new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url);
    for (const statement of (await readFile(source, 'utf8')).split(';')) {
      if (statement.trim()) await prisma.$executeRawUnsafe(statement);
    }
  }
  executor = createMcpExecutor(prisma, 'test-secret', createMcpRegistry([salesMcp]));
  owner = await org('owner@example.test');
  otherOwner = await org('other@example.test');
  const customer = await prisma.customer.create({
    data: {
      businessId: owner.businessId,
      customerNumber: 1,
      name: 'Asha',
      nameKey: 'asha',
      phone: '+919900000001',
      createdBy: owner.subjectUserId,
    },
  });
  customerId = customer.id;
  const conversation = await prisma.conversation.create({
    data: {
      businessId: owner.businessId,
      contactPhone: '+919900000001',
      customerId,
    },
  });
  conversationId = conversation.id;
  await prisma.message.create({
    data: {
      conversationId,
      direction: 'INBOUND',
      author: 'CONTACT',
      body: 'Do you have space?',
      status: 'RECEIVED',
    },
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

test('same inbound conversation yields one lead and cannot be linked from another business', async () => {
  const args = { title: 'Enquiry about a visit', conversation_id: conversationId };
  const denied = await executor.callTool(otherOwner, 'prepare_lead_creation', args);
  expect(denied).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  const first = await call('prepare_lead_creation', args);
  const second = await call('prepare_lead_creation', args);
  expect(await prisma.salesLead.count()).toBe(0);
  expect(await commit(first)).toMatchObject({
    status: 'executed',
    result: { lead: { stage: 'NEW', source: 'whatsapp' } },
  });
  expect(await commit(second)).toMatchObject({ status: 'executed', result: { status: 'already_exists' } });
  expect(await commit(first)).toMatchObject({ status: 'executed', replayed: true });
  expect(await prisma.salesLead.count()).toBe(1);
  expect(await call('list_leads', {}, otherOwner)).toMatchObject({ leads: [] });
});

test('website inquiry intake preserves source and campaign evidence and reuses the lead', async () => {
  const inquiry = await prisma.websiteInquiry.create({
    data: {
      businessId: owner.businessId,
      kind: 'INQUIRY',
      name: 'Maya',
      contact: 'maya@example.test',
      message: 'Could I have a quote?',
      source: 'website',
      campaign: 'november-offer',
      fingerprint: 'inquiry-test',
    },
  });
  const args = { title: 'Website request for a quote', website_inquiry_id: inquiry.id, source: 'arbitrary' };
  expect(await executor.callTool(otherOwner, 'prepare_lead_creation', args)).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(
    await executor.callTool(
      { ...owner, scopes: owner.scopes.filter((scope) => scope !== 'biz:website:read') },
      'prepare_lead_creation',
      args,
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'FORBIDDEN' },
  });
  const prepared = await call('prepare_lead_creation', args);
  expect(prepared).toMatchObject({
    preview: { website_attribution: { campaign: 'november-offer', source: 'website' } },
  });
  expect(await commit(prepared)).toMatchObject({
    result: { lead: { website_inquiry_id: inquiry.id, source: 'website', contact_name: 'Maya' } },
  });
  expect(await call('prepare_lead_creation', args)).toMatchObject({ status: 'already_exists' });
  expect(await prisma.salesLead.count({ where: { websiteInquiryId: inquiry.id } })).toBe(1);
});

test('assignees can see and complete their task, and an older task preview is stale', async () => {
  async function member(email: string): Promise<McpPrincipal> {
    const user = await prisma.user.create({ data: { email, passwordHash: 'test', isVerified: true } });
    const scopes = ['biz:business:read', 'biz:customers:read', 'biz:customers:write'];
    await prisma.businessMembership.create({
      data: {
        userId: user.id,
        businessId: owner.businessId,
        invitedByUserId: owner.subjectUserId,
        role: 'FRONT_DESK',
        scopes,
      },
    });
    return { ...owner, subjectUserId: user.id, scopes };
  }

  const assignee = await member('desk@example.test');
  const colleague = await member('colleague@example.test');
  const draft = await call('prepare_task_creation', {
    title: 'Confirm opening time',
    assigned_user_id: assignee.subjectUserId,
  });
  const created = await commit(draft);
  const task = (created.result as { task: { id: string; version: number } }).task;
  expect(await call('list_tasks', {}, colleague)).toMatchObject({ tasks: [] });
  expect(await call('list_tasks', {}, assignee)).toMatchObject({ tasks: [{ id: task.id }] });
  const payload = { task_id: task.id, expected_version: task.version, changes: { status: 'COMPLETED' } };
  const olderPreview = await call('prepare_task_update', payload);
  const prepared = await call('prepare_task_update', payload, assignee);
  const result = await call(
    'commit_operation',
    {
      operation_id: prepared.operation_id,
      operation_token: prepared.operation_token,
    },
    assignee,
  );
  expect(result).toMatchObject({ result: { task: { status: 'COMPLETED' } } });
  const stale = await executor.callTool(owner, 'commit_operation', {
    operation_id: olderPreview.operation_id,
    operation_token: olderPreview.operation_token,
  });
  expect(stale).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } });
});

test('accepted quote becomes one invoice and only paid, explicitly linked records settle it', async () => {
  const draft = await call('prepare_quote', {
    title: 'Repair estimate',
    customer_id: customerId,
    items: [{ description: 'Inspection and repair', quantity: 1, unit_amount_minor: 5000 }],
  });
  const created = await commit(draft);
  const quote = (created.result as { quote: { id: string; version: number } }).quote;
  const accept = {
    quote_id: quote.id,
    expected_version: quote.version,
    status: 'ACCEPTED',
    idempotency_key: 'quote-acceptance-test',
  };
  const acceptance = await call('prepare_quote', accept);
  expect((await call('prepare_quote', accept)).operation_id).toBe(acceptance.operation_id);
  expect(await commit(acceptance)).toMatchObject({ result: { quote: { status: 'ACCEPTED' } } });

  const base = {
    businessId: owner.businessId,
    payerName: 'Asha',
    payerPhone: '+919900000001',
    createdByUserId: owner.subjectUserId,
  };
  const pending = await prisma.payment.create({
    data: {
      ...base,
      amount: 3000,
      mode: 'ONLINE',
      status: 'PENDING',
      provider: 'razorpay',
      receiptNumber: 'PAY-1',
      receiptSeq: 1,
    },
  });
  const deposit = await prisma.payment.create({
    data: {
      ...base,
      amount: 2000,
      mode: 'CASH',
      status: 'PAID',
      paidAt: new Date(),
      receiptNumber: 'PAY-2',
      receiptSeq: 2,
    },
  });
  const startsAt = new Date(Date.now() + 2 * 86_400_000);
  const booking = await prisma.booking.create({
    data: {
      customerId,
      businessId: owner.businessId,
      startsAt,
      endsAt: new Date(+startsAt + 1_800_000),
      createdBy: owner.subjectUserId,
      businessTimezone: owner.timezone,
    },
  });
  const context = await call('prepare_payment_linkage', { payment_id: pending.id, booking_id: booking.id });
  expect(await commit(context)).toMatchObject({
    result: { context: { booking_id: booking.id, customer_id: customerId } },
  });
  expect(await call('get_payment_status', { payment_id: pending.id })).toMatchObject({
    context: { booking_id: booking.id },
    invoice_id: null,
  });
  expect(await customerPaymentActivity(prisma, owner.businessId, customerId, 5)).toMatchObject({
    payments: [{ id: pending.id, status: 'PENDING', has_direct_context: true }],
  });
  expect(
    await executor.callTool(otherOwner, 'prepare_payment_linkage', {
      payment_id: pending.id,
      booking_id: booking.id,
    }),
  ).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  const invoiceArgs = {
    quote_id: quote.id,
    payment_ids: [pending.id, deposit.id],
    idempotency_key: 'invoice-issue-test',
  };
  const invoice = await call('prepare_invoice', invoiceArgs);
  expect((await call('prepare_invoice', invoiceArgs)).operation_id).toBe(invoice.operation_id);
  expect(await commit(invoice)).toMatchObject({
    result: {
      invoice: {
        invoice_number: 'INV-1',
        currency: 'INR',
        outstanding_minor: 3000,
        collected_minor: 2000,
        pending_requests_minor: 3000,
      },
    },
  });
  expect(await call('prepare_invoice', invoiceArgs)).toMatchObject({
    status: 'already_exists',
    invoice_number: 'INV-1',
  });
  expect(await call('get_payment_status', { payment_id: pending.id })).toMatchObject({
    payment: { status: 'PENDING', payment_evidence: 'PROVIDER_RECORD' },
  });
  expect(await call('get_receivables', {})).toMatchObject({
    by_currency: [{ currency: 'INR', outstanding_minor: 3000 }],
  });
  expect(await call('list_invoices', {}, otherOwner)).toMatchObject({ invoices: [] });

  await prisma.payment.update({
    where: { id: pending.id },
    data: { status: 'PAID', paidAt: new Date(), providerPaymentId: 'pay_fixture' },
  });
  expect(await call('get_receivables', {})).toMatchObject({ by_currency: [] });
  expect(await call('get_payment_status', { payment_id: pending.id })).toMatchObject({
    payment: { status: 'PAID', payment_evidence: 'PROVIDER_CONFIRMED' },
  });
  const window = {
    from: new Date(Date.now() - 3_600_000).toISOString(),
    to: new Date(Date.now() + 3_600_000).toISOString(),
  };
  expect(await call('get_cash_summary', window)).toMatchObject({
    by_currency: [
      { currency: 'INR', collected_minor: 5000, manual_entries_minor: 2000, provider_confirmed_minor: 3000 },
    ],
  });
  const exportOperation = await call('prepare_accounting_export', { ...window, dataset: 'PAYMENTS' });
  const exportResult = await commit(exportOperation);
  expect(exportResult).toMatchObject({
    result: { row_count: 2, content: expect.stringContaining('"PAY-2","INV-1"') },
  });
});

test('receivables page from open invoices and keep matching per-currency totals across pages', async () => {
  for (const [title, amount, currency] of [
    ['Service A', 1000, 'INR'],
    ['Service B', 2000, 'INR'],
    ['Service C', 300, 'USD'],
  ] as const) {
    const operation = await call('prepare_invoice', {
      title,
      customer_id: customerId,
      currency,
      items: [{ description: title, quantity: 1, unit_amount_minor: amount }],
    });
    await commit(operation);
  }
  const expected = [
    { currency: 'INR', outstanding_minor: 3000, invoice_count: 2 },
    { currency: 'USD', outstanding_minor: 300, invoice_count: 1 },
  ];
  const first = await call('get_receivables', { limit: 1 });
  expect(first).toMatchObject({
    by_currency: expected,
    totals_cover: 'all_matching_open_invoices',
    invoices: [{ title: 'Service C' }],
  });
  const second = await call('get_receivables', { limit: 1, cursor: first.next_cursor });
  expect(second).toMatchObject({ by_currency: expected, invoices: [{ title: 'Service B' }] });
  const third = await call('get_receivables', { limit: 1, cursor: second.next_cursor });
  expect(third).toMatchObject({
    by_currency: expected,
    invoices: [{ title: 'Service A' }],
    next_cursor: null,
  });
});

test('treats refunds and pending requests separately and escapes spreadsheet formulas', () => {
  expect(
    invoiceTotals(8000, [
      { amount: 3000, status: 'PENDING', provider: 'razorpay', providerPaymentId: null },
      { amount: 2000, status: 'PAID', provider: null, providerPaymentId: null },
      { amount: 1000, status: 'REFUNDED', provider: null, providerPaymentId: null },
    ]),
  ).toMatchObject({ outstanding_minor: 6000, pending_requests_minor: 3000, manual_entries_minor: 2000 });
  expect(accountingCsv([[' =dangerous()', '"one,two"', 100]])).toBe(`"' =dangerous()","""one,two""",100\r\n`);
});
