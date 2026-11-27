import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { McpPrincipal } from './contracts';
import {
  MCP_DEFAULT_SCOPES,
  authenticateMcpBearer,
  hashMcpToken,
  isMcpScope,
  mcpBusinessRights,
  mcpBusinessRightsOrRevoke,
  scopeList,
  type ResolveTimezone,
} from './auth';
import { McpOAuthError } from './oauth-errors';
import {
  fetchMcpClientMetadata,
  redirectMatches,
  validateMcpClient,
  type McpClientInformation,
} from './oauth-metadata';

export const randomMcpSecret = () => randomBytes(32).toString('base64url');
const ACCESS_SECONDS = 15 * 60;
export const MCP_GRANT_MS = 30 * 24 * 60 * 60 * 1000;
export const MCP_CONSENT_MS = 10 * 60 * 1000;
export const MCP_CODE_MS = 2 * 60 * 1000;
const CIMD_CACHE_MS = 60 * 60 * 1000;
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

export interface McpOAuthTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface McpAuthorizationParams {
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource?: string;
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** OAuth 2.1 authorization server state machine (ported from D10's D10McpOAuthProvider). */
export class McpOAuthProvider {
  readonly resource: string;
  readonly issuer: string;

  constructor(
    readonly prisma: PrismaClient,
    readonly baseUrl: string,
    readonly consentUrl: (requestId: string) => string,
    readonly resolveTimezone?: ResolveTimezone,
  ) {
    this.resource = new URL('/mcp', baseUrl).href;
    this.issuer = new URL('/', baseUrl).href;
  }

  async getClient(clientId: string): Promise<McpClientInformation | undefined> {
    if (!clientId || clientId.length > 2048) return undefined;
    const saved = await this.prisma.mcpOAuthClient.findUnique({ where: { id: clientId } });
    if (
      saved &&
      (!clientId.startsWith('https://') || Date.now() - saved.updatedAt.getTime() < CIMD_CACHE_MS)
    ) {
      return saved.metadata as unknown as McpClientInformation;
    }
    if (!clientId.startsWith('https://')) return undefined;
    let metadata: McpClientInformation;
    try {
      metadata = await fetchMcpClientMetadata(clientId);
    } catch {
      throw new McpOAuthError('invalid_client', 'Client metadata could not be verified.');
    }
    await this.prisma.mcpOAuthClient.upsert({
      where: { id: clientId },
      create: { id: clientId, metadata: asJson(metadata) },
      update: { metadata: asJson(metadata) },
    });
    return metadata;
  }

  async registerClient(
    input: Record<string, unknown> & {
      redirect_uris: string[];
      grant_types?: string[];
      response_types?: string[];
    },
  ): Promise<McpClientInformation> {
    // CLI clients are public clients. Never persist plaintext client secrets.
    if (input.client_secret)
      throw new McpOAuthError('invalid_client_metadata', 'Use token_endpoint_auth_method none with PKCE.');
    const client: McpClientInformation = {
      ...input,
      token_endpoint_auth_method: 'none',
      grant_types: input.grant_types ?? ['authorization_code', 'refresh_token'],
      response_types: input.response_types ?? ['code'],
      client_id: `d10_${randomMcpSecret()}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    validateMcpClient(client);
    await this.prisma.mcpOAuthClient.create({ data: { id: client.client_id, metadata: asJson(client) } });
    return client;
  }

  /** The only protected resource is `${baseUrl}/mcp`; a missing indicator means that resource. */
  assertResource(resource?: string): string {
    const value = resource ?? this.resource;
    if (value !== this.resource)
      throw new McpOAuthError('invalid_target', 'The resource must be the D10 Lite MCP endpoint.');
    return value;
  }

  resolveRedirect(client: McpClientInformation, redirectUri?: string): string {
    if (!redirectUri) {
      if (client.redirect_uris.length === 1) return client.redirect_uris[0]!;
      throw new McpOAuthError('invalid_request', 'redirect_uri is required.');
    }
    if (!client.redirect_uris.some((registered) => redirectMatches(registered, redirectUri))) {
      throw new McpOAuthError('invalid_request', 'Unregistered redirect_uri.');
    }
    return redirectUri;
  }

  /** Persist the request and return the frontend consent URL. */
  async authorize(client: McpClientInformation, params: McpAuthorizationParams): Promise<string> {
    const resource = this.assertResource(params.resource);
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge))
      throw new McpOAuthError('invalid_request', 'A valid S256 PKCE challenge is required.');
    const scopes = params.scopes.length ? [...new Set(params.scopes)] : [...MCP_DEFAULT_SCOPES];
    if (scopes.some((scope) => !isMcpScope(scope)))
      throw new McpOAuthError('invalid_scope', 'Unsupported scope for this D10 Lite resource.');
    const request = await this.prisma.mcpAuthorizationRequest.create({
      data: {
        id: randomMcpSecret(),
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        resource,
        scopes,
        state: params.state ?? null,
        codeChallenge: params.codeChallenge,
        expiresAt: new Date(Date.now() + MCP_CONSENT_MS),
      },
    });
    return this.consentUrl(request.id);
  }

  private async issueTokens(
    tx: Prisma.TransactionClient,
    grantId: string,
    scopes: string[],
    grantExpiry: Date,
  ): Promise<McpOAuthTokens> {
    const access = `d10_mcp_${randomMcpSecret()}`;
    const refresh = `d10_refresh_${randomMcpSecret()}`;
    const accessExpiry = new Date(Math.min(Date.now() + ACCESS_SECONDS * 1000, grantExpiry.getTime()));
    await tx.mcpToken.createMany({
      data: [
        { hash: hashMcpToken(access), grantId, kind: 'ACCESS', scopes, expiresAt: accessExpiry },
        { hash: hashMcpToken(refresh), grantId, kind: 'REFRESH', scopes, expiresAt: grantExpiry },
      ],
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor((accessExpiry.getTime() - Date.now()) / 1000),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  async exchangeAuthorizationCode(
    clientId: string,
    code: string,
    verifier: string,
    redirectUri: string | undefined,
    resourceParam?: string,
  ): Promise<McpOAuthTokens> {
    const row = await this.prisma.mcpAuthorizationRequest.findUnique({
      where: { codeHash: hashMcpToken(code) },
    });
    if (
      !row ||
      row.clientId !== clientId ||
      !row.approvedAt ||
      !row.grantId ||
      row.consumedAt ||
      row.expiresAt <= new Date()
    ) {
      throw new McpOAuthError('invalid_grant', 'Authorization code expired or already used.');
    }
    if (!pkceMatches(verifier, row.codeChallenge))
      throw new McpOAuthError('invalid_grant', 'PKCE verification failed.');
    const resource = this.assertResource(resourceParam ?? row.resource);
    if ((redirectUri ?? row.redirectUri) !== row.redirectUri || row.resource !== resource) {
      throw new McpOAuthError('invalid_grant', 'Authorization code binding mismatch.');
    }
    return this.prisma.$transaction(async (tx) => {
      const grant = await tx.mcpGrant.findFirst({
        where: { id: row.grantId!, clientId, resource, revokedAt: null, expiresAt: { gt: new Date() } },
      });
      if (!grant) throw new McpOAuthError('invalid_grant', 'Authorization grant is no longer valid.');
      const consumed = await tx.mcpAuthorizationRequest.updateMany({
        where: { id: row.id, consumedAt: null, expiresAt: { gt: new Date() } },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) throw new McpOAuthError('invalid_grant', 'Authorization code already used.');
      const rights = await mcpBusinessRights(tx, grant.subjectUserId, grant.businessId);
      return this.issueTokens(
        tx,
        grant.id,
        scopeList(grant.scopes).filter((scope) => rights.scopes.includes(scope)),
        grant.expiresAt,
      );
    });
  }

  async exchangeRefreshToken(
    clientId: string,
    token: string,
    requestedScopes: string[] | undefined,
    resourceParam?: string,
  ): Promise<McpOAuthTokens> {
    const resource = this.assertResource(resourceParam);
    const result = await this.prisma.$transaction(async (tx) => {
      const row = await tx.mcpToken.findUnique({
        where: { hash: hashMcpToken(token) },
        include: { grant: true },
      });
      if (
        !row ||
        row.kind !== 'REFRESH' ||
        row.grant.resource !== resource ||
        row.grant.clientId !== clientId ||
        row.expiresAt <= new Date()
      ) {
        throw new McpOAuthError('invalid_grant', 'Invalid refresh token.');
      }
      // Keep consumed token hashes until grant expiry so replay revokes the entire family.
      const consumed = await tx.mcpToken.updateMany({
        where: { hash: row.hash, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) {
        await tx.mcpGrant.update({ where: { id: row.grantId }, data: { revokedAt: new Date() } });
        return null;
      }
      const grant = await tx.mcpGrant.findFirst({
        where: { id: row.grantId, revokedAt: null, expiresAt: { gt: new Date() } },
      });
      if (!grant) throw new McpOAuthError('invalid_grant', 'Grant revoked. Reconnect D10 Lite.');
      const rights = await mcpBusinessRights(tx, grant.subjectUserId, grant.businessId).catch(() => null);
      if (!rights) return 'NO_ACCESS' as const;
      const tokenScopes = scopeList(row.scopes);
      const grantScopes = scopeList(grant.scopes);
      const scopes = requestedScopes?.length
        ? requestedScopes
        : tokenScopes.filter((scope) => rights.scopes.includes(scope));
      if (
        scopes.some(
          (scope) =>
            !tokenScopes.includes(scope) || !grantScopes.includes(scope) || !rights.scopes.includes(scope),
        )
      )
        throw new McpOAuthError('invalid_scope', 'Refresh cannot expand permissions.');
      return this.issueTokens(tx, grant.id, scopes, grant.expiresAt);
    });
    if (!result) throw new McpOAuthError('invalid_grant', 'Refresh token was reused. Reconnect D10 Lite.');
    if (result === 'NO_ACCESS') {
      // Membership revoked or business gone: revoke this user's grants for the business (outside the rolled-back tx).
      const row = await this.prisma.mcpToken.findUnique({
        where: { hash: hashMcpToken(token) },
        include: { grant: true },
      });
      if (row)
        await mcpBusinessRightsOrRevoke(this.prisma, row.grant.subjectUserId, row.grant.businessId).catch(
          () => null,
        );
      throw new McpOAuthError('invalid_grant', 'Business access was removed. Reconnect D10 Lite.');
    }
    return result;
  }

  async verifyAccessToken(token: string): Promise<McpPrincipal> {
    return authenticateMcpBearer(this.prisma, token, this.resource, this.resolveTimezone);
  }

  /** RFC 7009: revoking either token revokes the whole grant. Unknown tokens are not an error. */
  async revokeToken(clientId: string, token: string): Promise<void> {
    const record = await this.prisma.mcpToken.findUnique({
      where: { hash: hashMcpToken(token) },
      include: { grant: true },
    });
    if (record?.grant.clientId === clientId) {
      await this.prisma.mcpGrant.update({ where: { id: record.grantId }, data: { revokedAt: new Date() } });
    }
  }
}
