import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request } from 'express';
import { INDIA_TIME_ZONE } from '../../../shared/india-time';
import {
  businessAgentMcpClientId,
  businessAgentMcpGrantId,
  businessHermesProfile,
  businessHermesProfileVersion,
} from '../../config/business-agents';
import { activeFeatureIds } from '../payments/features';
import { ALL_MCP_SCOPES, MCP_SCOPES, type McpDb, type McpPrincipal, type McpScope } from './contracts';

/** Scopes a client gets when it requests none: every read scope. */
export const MCP_DEFAULT_SCOPES: McpScope[] = ALL_MCP_SCOPES.filter((scope) => scope.endsWith(':read'));
/** Never delegated to business members (invitations, memberships), only held by the business owner. */
export const MCP_OWNER_ONLY_SCOPES: readonly McpScope[] = [
  'biz:business:write',
  'biz:members:manage',
  'biz:website:write',
];
export const WEBMCP_CLIENT_ID = 'webmcp';
export const WEBMCP_GRANT_ID = 'session';

export const isBusinessAgentMcpPrincipal = (principal: McpPrincipal) =>
  principal.clientId === businessAgentMcpClientId && /^hermes-web:[1-9]\d{0,9}$/.test(principal.grantId);

export const hashMcpToken = (token: string): string => createHash('sha256').update(token).digest('hex');
export const isMcpScope = (scope: string): scope is McpScope => Object.hasOwn(MCP_SCOPES, scope);
/** Scope lists are Json arrays in SQLite. */
export const scopeList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Business timezone for principals. `backend/index.ts` passes the business module's resolveBusinessTimezone. */
export type ResolveTimezone = (db: McpDb, businessId: string) => Promise<string> | string;

/** Fallback: business owner's profile timezone, else Asia/Kolkata. */
export const defaultResolveTimezone: ResolveTimezone = async (db, businessId) => {
  const business = await db.business.findUnique({
    where: { id: businessId },
    select: { user: { select: { timezone: true } } },
  });
  return business?.user.timezone || INDIA_TIME_ZONE;
};

/** Account rights, independent of the permissions a particular OAuth client requested. */
export async function mcpBusinessRights(db: McpDb, subjectUserId: string, businessId: string) {
  const business = await db.business.findUnique({
    where: { id: businessId },
    select: {
      id: true,
      name: true,
      userId: true,
      memberships: { where: { userId: subjectUserId, status: 'ACTIVE' }, select: { scopes: true } },
    },
  });
  if (!business) throw new Error('Business access is no longer available.');
  const scopes: string[] =
    business.userId === subjectUserId
      ? [...ALL_MCP_SCOPES]
      : scopeList(business.memberships[0]?.scopes).filter(
          (scope) => isMcpScope(scope) && !MCP_OWNER_ONLY_SCOPES.includes(scope),
        );
  if (!scopes.length) throw new Error('Business membership is no longer active.');
  return { businessOwnerUserId: business.userId, businessName: business.name, scopes };
}

/**
 * mcpBusinessRights for an existing grant: when the subject is no longer the owner nor an ACTIVE member
 * (e.g. membership REVOKED), lazily revoke every grant they hold for that business, then fail.
 */
export async function mcpBusinessRightsOrRevoke(db: McpDb, subjectUserId: string, businessId: string) {
  try {
    return await mcpBusinessRights(db, subjectUserId, businessId);
  } catch (error) {
    await db.mcpGrant.updateMany({
      where: { subjectUserId, businessId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    throw error;
  }
}

/** Businesses a user can connect: primary business, owned businesses and active memberships. */
export async function mcpUserBusinesses(db: McpDb, userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { businessId: true } });
  return db.business.findMany({
    where: {
      OR: [
        { userId },
        ...(user?.businessId ? [{ id: user.businessId }] : []),
        { memberships: { some: { userId, status: 'ACTIVE' } } },
      ],
    },
    select: { id: true, name: true, userId: true },
    orderBy: { createdAt: 'asc' },
  });
}

/** Check live rights, including owner changes, for every request and mutation transaction. */
export async function assertMcpPrincipal(
  db: McpDb,
  principal: McpPrincipal,
  resource?: string,
): Promise<void> {
  if (isBusinessAgentMcpPrincipal(principal)) {
    // Only the authenticated application constructs this identity. Its generation
    // replaces the persisted OAuth grant as the fence for a prepared operation.
    // A confirmed operation stays valid when its current generation is cold.
    const [subject, business, features] = await Promise.all([
      db.user.findFirst({
        where: { id: principal.subjectUserId, isVerified: true },
        select: { id: true },
      }),
      db.business.findFirst({
        where: {
          id: principal.businessId,
          userId: principal.businessOwnerUserId,
          onboardedAt: { not: null },
          user: { isVerified: true },
          onCallAgent: {
            is: {
              ownerUserId: principal.businessOwnerUserId,
              profileName: businessHermesProfile(principal.businessId).name,
              profileVersion: businessHermesProfileVersion,
            },
          },
        },
        select: { onCallAgent: { select: { generation: true } } },
      }),
      activeFeatureIds(db, principal.businessId),
    ]);
    const liveFeatures = new Set<string>(features);
    if (
      !subject ||
      !business?.onCallAgent ||
      !principal.features ||
      principal.features.some((feature) => !liveFeatures.has(feature)) ||
      principal.grantId !== businessAgentMcpGrantId(business.onCallAgent.generation)
    )
      throw new Error('The Chintu business agent binding changed.');
  } else if (principal.clientId !== WEBMCP_CLIENT_ID || principal.grantId !== WEBMCP_GRANT_ID) {
    const grant = await db.mcpGrant.findFirst({
      where: {
        id: principal.grantId,
        subjectUserId: principal.subjectUserId,
        clientId: principal.clientId,
        businessId: principal.businessId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        ...(resource ? { resource } : {}),
      },
      select: { scopes: true },
    });
    const granted = scopeList(grant?.scopes);
    if (!grant || principal.scopes.some((scope) => !granted.includes(scope))) {
      throw new Error('MCP authorization is no longer valid. Reconnect Chintu.');
    }
  }
  const rights = await mcpBusinessRights(db, principal.subjectUserId, principal.businessId);
  if (
    rights.businessOwnerUserId !== principal.businessOwnerUserId ||
    principal.scopes.some((scope) => !rights.scopes.includes(scope))
  ) {
    throw new Error('MCP business permissions changed. Reconnect Chintu.');
  }
}

/**
 * Web-session identity (the chintu JWT, `dn_token`) is accepted only on browser endpoints:
 * consent, connections and the WebMCP session API. Same token rules as requireUserAuth.
 */
export async function requireMcpBrowserUser(db: McpDb, req: Request, jwtSecret: string) {
  const bearer = req.headers.authorization;
  if (!bearer?.startsWith('Bearer ')) throw new Error('Sign in to continue.');
  const payload = jwt.verify(bearer.slice(7), jwtSecret, { algorithms: ['HS256'] });
  if (
    typeof payload === 'string' ||
    typeof payload.userId !== 'string' ||
    !payload.userId ||
    payload.step !== undefined ||
    payload.actor !== undefined
  )
    throw new Error('Complete account sign-in.');
  const user = await db.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, firstName: true, lastName: true, timezone: true, businessId: true },
  });
  if (!user || (typeof payload.email === 'string' && payload.email !== user.email)) {
    throw new Error('Complete account sign-in.');
  }
  return user;
}

export async function authenticateMcpBearer(
  db: McpDb,
  token: string,
  resource: string,
  resolveTimezone: ResolveTimezone = defaultResolveTimezone,
): Promise<McpPrincipal> {
  if (!/^d10_mcp_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid MCP access token.');
  const record = await db.mcpToken.findUnique({
    where: { hash: hashMcpToken(token) },
    include: { grant: true },
  });
  if (
    !record ||
    record.grant.resource !== resource ||
    record.kind !== 'ACCESS' ||
    record.consumedAt ||
    record.expiresAt <= new Date()
  ) {
    throw new Error('MCP access token expired or revoked.');
  }
  const rights = await mcpBusinessRightsOrRevoke(db, record.grant.subjectUserId, record.grant.businessId);
  const principal: McpPrincipal = {
    subjectUserId: record.grant.subjectUserId,
    businessOwnerUserId: rights.businessOwnerUserId,
    clientId: record.grant.clientId,
    grantId: record.grantId,
    businessId: record.grant.businessId,
    scopes: scopeList(record.scopes).filter((scope) => rights.scopes.includes(scope)),
    timezone: await resolveTimezone(db, record.grant.businessId),
    features: await activeFeatureIds(db, record.grant.businessId),
  };
  await assertMcpPrincipal(db, principal, resource);
  return principal;
}

/** WebMCP principal for the signed-in browser user: their business and every scope they hold there. */
export async function webSessionPrincipal(
  db: McpDb,
  user: { id: string; businessId: string | null },
  resolveTimezone: ResolveTimezone = defaultResolveTimezone,
  requestedBusinessId?: string,
): Promise<McpPrincipal | null> {
  const businesses = await mcpUserBusinesses(db, user.id);
  const business = requestedBusinessId === undefined
    ? businesses.find((row) => row.id === user.businessId) ?? businesses[0]
    : businesses.find((row) => row.id === requestedBusinessId);
  if (!business) return null;
  const rights = await mcpBusinessRights(db, user.id, business.id).catch(() => null);
  if (!rights) return null;
  return {
    subjectUserId: user.id,
    businessOwnerUserId: rights.businessOwnerUserId,
    clientId: WEBMCP_CLIENT_ID,
    grantId: WEBMCP_GRANT_ID,
    businessId: business.id,
    scopes: rights.scopes,
    timezone: await resolveTimezone(db, business.id),
    features: await activeFeatureIds(db, business.id),
  };
}
