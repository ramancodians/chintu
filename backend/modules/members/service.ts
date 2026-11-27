/**
 * Business team invitations. Port of ../d10/backend/modules/mcp/membership.ts (McpMembershipService),
 * adapted to SQLite (no FOR UPDATE: SQLite serializes writers) and lite's models: BusinessInvitation
 * (members.prisma) + BusinessMembership (base.prisma). Invitations are link-only: nothing is emailed.
 *
 * The bearer token is HMAC(secret, invitation id) and only its sha256 is stored, so the link can be
 * rebuilt for an authorized owner response but never read back from the database.
 */
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Scopes an owner may delegate. Owner-only scopes (biz:business:write, biz:members:manage, biz:website:write —
 * see MCP_OWNER_ONLY_SCOPES in modules/mcp/auth.ts) are never delegated.
 */
export const MEMBER_SCOPES = [
  'biz:business:read',
  'biz:customers:read',
  'biz:customers:write',
  'biz:bookings:read',
  'biz:bookings:write',
  'biz:communications:read',
  'biz:communications:write',
  'biz:billing:read',
  'biz:billing:write',
  'biz:website:read',
  'biz:reports:read',
  'biz:ai:use',
] as const;
/** Generic team roles; the UI words for staff come from the industry template. */
export const MEMBER_ROLES = ['MANAGER', 'STAFF', 'FRONT_DESK'] as const;
export const INVITATION_TTL_HOURS = 72;

export const invitationInput = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((value) => value.toLowerCase()),
    role: z.enum(MEMBER_ROLES),
    scopes: z
      .array(z.enum(MEMBER_SCOPES))
      .min(1)
      .max(MEMBER_SCOPES.length)
      .transform((scopes) => [...new Set(scopes)].sort()),
  })
  .strict();
export type InvitationInput = z.infer<typeof invitationInput>;

export const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class MembershipError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'MembershipError';
  }
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const normalizeEmail = (email: string) => email.trim().toLowerCase();

export function defaultAppUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.APP_URL?.trim() || 'http://localhost:6173';
}

async function requireOwner(db: Db, actorId: string, businessId: string) {
  const business = await db.business.findFirst({
    where: { id: businessId, userId: actorId },
    select: { id: true, name: true, userId: true },
  });
  if (!business) throw new MembershipError(403, 'Only the business owner can manage members.');
  return business;
}

const invitationView = (row: {
  id: string;
  email: string;
  role: string;
  scopes: unknown;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}) => ({
  id: row.id,
  email: row.email,
  role: row.role,
  scopes: row.scopes,
  expiresAt: row.expiresAt,
  acceptedAt: row.acceptedAt,
  revokedAt: row.revokedAt,
  createdAt: row.createdAt,
  status: row.revokedAt
    ? 'REVOKED'
    : row.acceptedAt
      ? 'ACCEPTED'
      : row.expiresAt <= new Date()
        ? 'EXPIRED'
        : 'PENDING',
});

export interface InvitationSigning {
  secret: string;
  appUrl: string;
}

const tokenFor = (secret: string, invitationId: string) =>
  createHmac('sha256', secret).update(`d10-lite:invitation:v1:${invitationId}`).digest('base64url');

export const invitationUrl = (appUrl: string, token: string) =>
  new URL(`/invite#token=${token}`, appUrl).href;

/** `requestId` (a browser UUID or the MCP operation id) makes retries return the same invitation. */
export async function createInvitation(
  tx: Prisma.TransactionClient,
  signing: InvitationSigning,
  actorId: string,
  businessId: string,
  input: InvitationInput,
  requestId: string,
) {
  if (!signing.secret) throw new Error('Membership invitations require the application signing secret.');
  const parsed = invitationInput.parse(input);
  await requireOwner(tx, actorId, businessId);
  const id = createHmac('sha256', signing.secret)
    .update(JSON.stringify(['d10-lite:invite-id:v1', actorId, businessId, requestId]))
    .digest('hex');
  const token = tokenFor(signing.secret, id);
  const existing = await tx.businessInvitation.findUnique({ where: { id } });
  if (
    existing &&
    (existing.email !== parsed.email ||
      existing.role !== parsed.role ||
      JSON.stringify(existing.scopes) !== JSON.stringify(parsed.scopes))
  )
    throw new MembershipError(409, 'Use a new request ID for a different invitation.');
  const owner = await tx.user.findUnique({ where: { id: actorId }, select: { email: true } });
  if (owner && normalizeEmail(owner.email) === parsed.email)
    throw new MembershipError(400, 'You already own this business.');
  const row =
    existing ??
    (await tx.businessInvitation.create({
      data: {
        id,
        businessId,
        email: parsed.email,
        role: parsed.role,
        scopes: parsed.scopes,
        tokenHash: hashToken(token),
        invitedByUserId: actorId,
        expiresAt: new Date(Date.now() + INVITATION_TTL_HOURS * 60 * 60_000),
      },
    }));
  if (row.revokedAt || row.acceptedAt || row.expiresAt <= new Date())
    throw new MembershipError(409, 'That invitation has finished or expired. Create a new invitation.');
  return {
    invitation: invitationView(row),
    invitationUrl: invitationUrl(signing.appUrl, token),
    delivery: 'link_only',
  };
}

export async function revokeInvitation(
  tx: Prisma.TransactionClient,
  actorId: string,
  businessId: string,
  invitationId: string,
) {
  await requireOwner(tx, actorId, businessId);
  const invitation = await tx.businessInvitation.findFirst({ where: { id: invitationId, businessId } });
  if (!invitation) throw new MembershipError(404, 'Invitation not found.');
  if (invitation.acceptedAt)
    throw new MembershipError(409, 'This invitation was accepted. Revoke the member access instead.');
  if (!invitation.revokedAt)
    await tx.businessInvitation.update({ where: { id: invitationId }, data: { revokedAt: new Date() } });
  return { revoked: true };
}

/**
 * Marks the membership REVOKED. Credentials the member already holds for this business (MCP grants)
 * must stop authorizing once the membership is not ACTIVE: the MCP credential verifier owns that check.
 */
export async function revokeMember(
  tx: Prisma.TransactionClient,
  actorId: string,
  businessId: string,
  membershipId: string,
) {
  await requireOwner(tx, actorId, businessId);
  const member = await tx.businessMembership.findFirst({ where: { id: membershipId, businessId } });
  if (!member) throw new MembershipError(404, 'Member not found.');
  if (member.userId === actorId)
    throw new MembershipError(400, 'The business owner cannot be revoked as a member.');
  await tx.businessMembership.updateMany({
    where: { id: membershipId, businessId, status: 'ACTIVE' },
    data: { status: 'REVOKED', version: { increment: 1 } },
  });
  return { revoked: true };
}

export class MembersService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secret: string,
    private readonly appUrl: string = defaultAppUrl(),
  ) {
    if (!secret) throw new Error('Membership invitations require the application signing secret.');
  }

  /** `requestId` (a browser UUID or the MCP operation id) makes retries return the same invitation. */
  createInvitation(
    tx: Prisma.TransactionClient,
    actorId: string,
    businessId: string,
    input: InvitationInput,
    requestId: string,
  ) {
    return createInvitation(
      tx,
      { secret: this.secret, appUrl: this.appUrl },
      actorId,
      businessId,
      input,
      requestId,
    );
  }

  async list(actorId: string, businessId: string) {
    await requireOwner(this.prisma, actorId, businessId);
    const [members, invitations] = await Promise.all([
      this.prisma.businessMembership.findMany({
        where: { businessId },
        select: {
          id: true,
          userId: true,
          user: { select: { email: true, firstName: true, lastName: true } },
          role: true,
          scopes: true,
          status: true,
          version: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      }),
      this.prisma.businessInvitation.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);
    return { members, invitations: invitations.map(invitationView) };
  }

  revokeInvitation(tx: Prisma.TransactionClient, actorId: string, businessId: string, invitationId: string) {
    return revokeInvitation(tx, actorId, businessId, invitationId);
  }

  revokeMember(tx: Prisma.TransactionClient, actorId: string, businessId: string, membershipId: string) {
    return revokeMember(tx, actorId, businessId, membershipId);
  }

  private async recipientInvitation(db: Db, actorId: string, token: string) {
    if (!INVITATION_TOKEN_PATTERN.test(token)) throw new MembershipError(404, 'Invitation unavailable.');
    const user = await db.user.findFirst({
      where: { id: actorId, isVerified: true },
      select: { email: true },
    });
    if (!user) throw new MembershipError(401, 'Verify your email address first.');
    const row = await db.businessInvitation.findFirst({
      where: { tokenHash: hashToken(token), email: normalizeEmail(user.email) },
    });
    const business = row
      ? await db.business.findUnique({
          where: { id: row.businessId },
          select: { id: true, name: true, userId: true },
        })
      : null;
    if (
      !row ||
      !business ||
      row.revokedAt ||
      row.expiresAt <= new Date() ||
      row.invitedByUserId !== business.userId ||
      (row.acceptedAt && row.acceptedByUserId !== actorId)
    )
      throw new MembershipError(
        404,
        'Invitation unavailable. Sign in with the invited email or ask the business owner for a new link.',
      );
    return { row, business };
  }

  async preview(actorId: string, token: string) {
    const { row, business } = await this.recipientInvitation(this.prisma, actorId, token);
    return {
      invitation: {
        business: { id: business.id, name: business.name },
        role: row.role,
        scopes: row.scopes,
        expiresAt: row.expiresAt,
        accepted: Boolean(row.acceptedAt),
      },
    };
  }

  async accept(actorId: string, token: string) {
    return this.prisma.$transaction(async (tx) => {
      const { row, business } = await this.recipientInvitation(tx, actorId, token);
      if (business.userId === actorId) throw new MembershipError(400, 'You already own this business.');
      if (row.acceptedAt) {
        const existing = await tx.businessMembership.findUnique({
          where: { businessId_userId: { businessId: row.businessId, userId: actorId } },
        });
        if (!existing || existing.status !== 'ACTIVE')
          throw new MembershipError(409, 'Membership has been revoked. Ask the owner for a new invitation.');
        return { accepted: true, business: { id: business.id, name: business.name } };
      }
      const claimed = await tx.businessInvitation.updateMany({
        where: { id: row.id, acceptedAt: null, revokedAt: null },
        data: { acceptedAt: new Date(), acceptedByUserId: actorId },
      });
      if (!claimed.count) throw new MembershipError(409, 'Invitation changed. Open the link again.');
      await tx.businessMembership.upsert({
        where: { businessId_userId: { businessId: row.businessId, userId: actorId } },
        create: {
          businessId: row.businessId,
          userId: actorId,
          role: row.role,
          scopes: row.scopes as Prisma.InputJsonValue,
          invitedByUserId: row.invitedByUserId,
        },
        update: {
          role: row.role,
          scopes: row.scopes as Prisma.InputJsonValue,
          status: 'ACTIVE',
          invitedByUserId: row.invitedByUserId,
          version: { increment: 1 },
        },
      });
      return { accepted: true, business: { id: business.id, name: business.name } };
    });
  }
}
