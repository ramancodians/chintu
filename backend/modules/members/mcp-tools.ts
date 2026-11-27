/**
 * MCP tools for business memberships (ref: ../d10/backend/modules/mcp/domain-memberships.ts).
 * Owner only. Invitations are link-only: commit returns an acceptance link
 * (APP_URL + /invite#token=...) and sends no email or message. The link is a bearer secret shown
 * to the owner; it is rebuilt from the invitation id and never stored in plaintext.
 */
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import {
  McpDomainError,
  requireMcpOwner,
  requireMcpScope,
  type JsonObject,
  type McpDb,
  type McpInputSchema,
  type McpOperationHandler,
  type McpPrincipal,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import {
  createInvitation,
  defaultAppUrl,
  INVITATION_TTL_HOURS,
  invitationInput,
  MembershipError,
  revokeInvitation,
  revokeMember,
} from './service';

const id = z.string().min(1).max(200);

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}
const encodeCursor = (value: string) => Buffer.from(JSON.stringify({ v: value })).toString('base64url');
function decodeCursor(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { v?: unknown };
    if (typeof parsed.v === 'string' && parsed.v) return parsed.v;
  } catch {
    // fall through
  }
  throw new McpDomainError('INVALID_ARGUMENT', 'Invalid cursor. Start again without a cursor.');
}
function signing() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new McpDomainError('UNAVAILABLE', 'Invitations are not configured.');
  return { secret, appUrl: defaultAppUrl() };
}
async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MembershipError)
      throw new McpDomainError(
        error.status === 404
          ? 'NOT_FOUND'
          : error.status === 403
            ? 'FORBIDDEN'
            : error.status === 409
              ? 'INVALID_STATE'
              : 'INVALID_ARGUMENT',
        error.message,
      );
    throw error;
  }
}

const schemas = {
  list_memberships: z
    .object({
      limit: z.number().int().min(1).max(50).default(25),
      member_cursor: z.string().min(1).max(500).optional(),
      invitation_cursor: z.string().min(1).max(500).optional(),
    })
    .strict(),
  prepare_membership_invitation: invitationInput.extend({ idempotency_key: id }).strict(),
  prepare_membership_revocation: z
    .object({ target_type: z.enum(['member', 'invitation']), target_id: id, idempotency_key: id })
    .strict(),
};
const revokeCommand = z
  .object({
    target_type: z.enum(['member', 'invitation']),
    target_id: id,
    expected_version: z.number().int().nullable(),
  })
  .strict();

async function requireRights(db: McpDb, p: McpPrincipal) {
  requireMcpScope(p, 'biz:business:read');
  requireMcpScope(p, 'biz:members:manage');
  if (p.subjectUserId !== p.businessOwnerUserId)
    throw new McpDomainError('FORBIDDEN', 'Only the business owner can manage memberships.');
  await requireMcpOwner(db, p);
}

const invitationStatus = (row: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }) =>
  row.revokedAt
    ? 'REVOKED'
    : row.acceptedAt
      ? 'ACCEPTED'
      : row.expiresAt <= new Date()
        ? 'EXPIRED'
        : 'PENDING';

async function listMemberships(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  await requireRights(ctx.prisma, p);
  const input = schemas.list_memberships.parse(args);
  const memberCursor = decodeCursor(input.member_cursor);
  const invitationCursor = decodeCursor(input.invitation_cursor);
  const [members, invitations] = await Promise.all([
    ctx.prisma.businessMembership.findMany({
      where: { businessId: p.businessId, ...(memberCursor ? { id: { gt: memberCursor } } : {}) },
      select: {
        id: true,
        user: { select: { email: true, firstName: true, lastName: true } },
        role: true,
        scopes: true,
        status: true,
        version: true,
        createdAt: true,
      },
      orderBy: { id: 'asc' },
      take: input.limit + 1,
    }),
    ctx.prisma.businessInvitation.findMany({
      where: { businessId: p.businessId, ...(invitationCursor ? { id: { gt: invitationCursor } } : {}) },
      select: {
        id: true,
        email: true,
        role: true,
        scopes: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        createdAt: true,
      },
      orderBy: { id: 'asc' },
      take: input.limit + 1,
    }),
  ]);
  const memberPage = members.slice(0, input.limit);
  const invitationPage = invitations.slice(0, input.limit);
  return {
    members: memberPage.map((m) => ({
      id: m.id,
      email: m.user.email,
      name: [m.user.firstName, m.user.lastName].filter(Boolean).join(' ') || null,
      role: m.role,
      scopes: m.scopes,
      status: m.status,
      version: m.version,
      created_at: m.createdAt.toISOString(),
    })),
    invitations: invitationPage.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      scopes: i.scopes,
      status: invitationStatus(i),
      expires_at: i.expiresAt.toISOString(),
      created_at: i.createdAt.toISOString(),
    })),
    next_member_cursor:
      members.length > input.limit ? encodeCursor(memberPage[memberPage.length - 1]!.id) : null,
    next_invitation_cursor:
      invitations.length > input.limit ? encodeCursor(invitationPage[invitationPage.length - 1]!.id) : null,
  };
}

async function prepareInvitation(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  await requireRights(ctx.prisma, p);
  const { idempotency_key, ...input } = schemas.prepare_membership_invitation.parse(args);
  signing();
  const existingMember = await ctx.prisma.businessMembership.findFirst({
    where: { businessId: p.businessId, status: 'ACTIVE', user: { email: input.email } },
    select: { id: true, role: true },
  });
  return await ctx.prepareOperation({
    action: 'MEMBERSHIP_INVITE',
    idempotencyKey: idempotency_key,
    command: { input },
    preview: {
      action: 'invite_member',
      email: input.email,
      role: input.role,
      scopes: input.scopes,
      expires_in_hours: INVITATION_TTL_HOURS,
      delivery: 'link_only (no email or message is sent; share the returned link yourself)',
      replaces_active_membership: existingMember
        ? { member_id: existingMember.id, current_role: existingMember.role }
        : null,
    },
  });
}

async function executeInvitation(
  tx: Prisma.TransactionClient,
  p: McpPrincipal,
  raw: JsonObject,
  operationId: string,
): Promise<JsonObject> {
  await requireRights(tx, p);
  const input = invitationInput.parse(z.object({ input: z.unknown() }).strict().parse(raw).input);
  const result = await asDomain(() =>
    createInvitation(tx, signing(), p.subjectUserId, p.businessId, input, `mcp:${operationId}`),
  );
  return {
    invitation: { ...result.invitation, expiresAt: result.invitation.expiresAt.toISOString() },
    invitation_url: result.invitationUrl,
    delivery: result.delivery,
    note: 'The link is a secret for the invited person only. Share it over a channel you trust.',
  };
}

async function prepareRevocation(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  await requireRights(ctx.prisma, p);
  const { idempotency_key, ...input } = schemas.prepare_membership_revocation.parse(args);
  if (input.target_type === 'member') {
    const member = await ctx.prisma.businessMembership.findFirst({
      where: { id: input.target_id, businessId: p.businessId },
      include: { user: { select: { email: true } } },
    });
    if (!member || member.status !== 'ACTIVE')
      throw new McpDomainError('NOT_FOUND', 'Active member not found.');
    if (member.userId === p.businessOwnerUserId)
      throw new McpDomainError('INVALID_ARGUMENT', 'The business owner cannot be revoked.');
    return await ctx.prepareOperation({
      action: 'MEMBERSHIP_REVOKE',
      idempotencyKey: idempotency_key,
      command: { target_type: 'member', target_id: member.id, expected_version: member.version },
      preview: {
        action: 'revoke_member',
        member_id: member.id,
        email: member.user.email,
        role: member.role,
        scopes: member.scopes,
        effect: 'The member loses access to this business, including connected assistants.',
      },
    });
  }
  const invitation = await ctx.prisma.businessInvitation.findFirst({
    where: { id: input.target_id, businessId: p.businessId },
  });
  if (!invitation || invitation.revokedAt)
    throw new McpDomainError('NOT_FOUND', 'Active invitation not found.');
  if (invitation.acceptedAt)
    throw new McpDomainError('INVALID_STATE', 'The invitation was accepted. Revoke the member instead.');
  return await ctx.prepareOperation({
    action: 'MEMBERSHIP_REVOKE',
    idempotencyKey: idempotency_key,
    command: { target_type: 'invitation', target_id: invitation.id, expected_version: null },
    preview: {
      action: 'revoke_invitation',
      invitation_id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      scopes: invitation.scopes,
      effect: 'The invitation link stops working.',
    },
  });
}

async function executeRevocation(
  tx: Prisma.TransactionClient,
  p: McpPrincipal,
  raw: JsonObject,
): Promise<JsonObject> {
  await requireRights(tx, p);
  const command = revokeCommand.parse(raw);
  if (command.target_type === 'member') {
    const member = await tx.businessMembership.findFirst({
      where: { id: command.target_id, businessId: p.businessId },
    });
    if (!member) throw new McpDomainError('NOT_FOUND', 'Member not found.');
    if (member.version !== command.expected_version || member.status !== 'ACTIVE')
      throw new McpDomainError('STALE_PREVIEW', 'Membership changed. Prepare and review again.');
    await asDomain(() => revokeMember(tx, p.subjectUserId, p.businessId, member.id));
    return { revoked: 'member', member_id: member.id };
  }
  const invitation = await tx.businessInvitation.findFirst({
    where: { id: command.target_id, businessId: p.businessId },
  });
  if (!invitation) throw new McpDomainError('NOT_FOUND', 'Invitation not found.');
  if (invitation.acceptedAt || invitation.revokedAt)
    throw new McpDomainError('STALE_PREVIEW', 'Invitation changed. Prepare and review again.');
  await asDomain(() => revokeInvitation(tx, p.subjectUserId, p.businessId, invitation.id));
  return { revoked: 'invitation', invitation_id: invitation.id };
}

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_memberships',
    description:
      'Owner only: list a page of business members and invitations with roles, scopes and status. Does not expose invitation tokens or links.',
    scope: 'biz:members:manage',
    requiredScopes: ['biz:business:read'],
    ownerOnly: true,
    inputSchema: inputSchema(schemas.list_memberships),
    annotations: {
      title: 'List memberships',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: listMemberships,
  },
  {
    name: 'prepare_membership_invitation',
    description:
      'Owner only: preview inviting a person by email with a role and permission scopes. Commit creates an acceptance link valid for 72 hours that only a verified account with that email can accept. Sends no email or message.',
    scope: 'biz:members:manage',
    requiredScopes: ['biz:business:read'],
    ownerOnly: true,
    inputSchema: inputSchema(schemas.prepare_membership_invitation),
    annotations: {
      title: 'Prepare invitation',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: prepareInvitation,
  },
  {
    name: 'prepare_membership_revocation',
    description:
      "Owner only: preview revoking one member or one unused invitation. Commit removes the member's access to this business, or disables the invitation link.",
    scope: 'biz:members:manage',
    requiredScopes: ['biz:business:read'],
    ownerOnly: true,
    inputSchema: inputSchema(schemas.prepare_membership_revocation),
    annotations: {
      title: 'Prepare revocation',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: prepareRevocation,
  },
];

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'MEMBERSHIP_INVITE',
    scopes: ['biz:business:read', 'biz:members:manage'],
    ownerOnly: true,
    execute: executeInvitation,
  },
  {
    action: 'MEMBERSHIP_REVOKE',
    scopes: ['biz:business:read', 'biz:members:manage'],
    ownerOnly: true,
    execute: executeRevocation,
  },
];
