import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { ALL_MCP_SCOPES, MCP_SCOPES } from './contracts';
import {
  defaultResolveTimezone,
  hashMcpToken,
  isMcpScope,
  mcpBusinessRights,
  mcpUserBusinesses,
  requireMcpBrowserUser,
  scopeList,
  MCP_DEFAULT_SCOPES,
  type ResolveTimezone,
} from './auth';
import { McpOAuthError } from './oauth-errors';
import { registrationSchema, validMcpRedirect } from './oauth-metadata';
import { MCP_CODE_MS, MCP_GRANT_MS, McpOAuthProvider, randomMcpSecret } from './oauth-provider';

export interface McpAuthOptions {
  prisma: PrismaClient;
  jwtSecret: string;
  /** API origin (issuer + resource). */
  baseUrl: string;
  /** Frontend origin hosting `/mcp/authorize`. */
  appUrl: string;
  resolveTimezone?: ResolveTimezone;
}

export const MCP_OAUTH_PATH = '/oauth/mcp';

const limiter = (limit: number) =>
  rateLimit({ windowMs: 60_000, limit, standardHeaders: true, legacyHeaders: false });

function sendOAuthError(res: Response, error: unknown) {
  res.setHeader('Cache-Control', 'no-store');
  if (error instanceof McpOAuthError) {
    res.status(error.status).json(error.toJSON());
    return;
  }
  console.error('[mcp] oauth endpoint failed', error);
  res.status(500).json({ error: 'server_error', error_description: 'Internal server error.' });
}

/** Public OAuth endpoints are called cross-origin by browser-based MCP clients. */
function publicCors(req: Request, res: Response, next: NextFunction) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

export function createMcpAuth({ prisma, jwtSecret, baseUrl, appUrl, resolveTimezone }: McpAuthOptions) {
  const origin = new URL(baseUrl).origin;
  const frontendOrigin = new URL(appUrl).origin;
  const consentUrl = (requestId: string) =>
    new URL(`/mcp/authorize?request=${encodeURIComponent(requestId)}`, frontendOrigin).href;
  const provider = new McpOAuthProvider(prisma, origin, consentUrl, resolveTimezone);
  const timezoneOf = resolveTimezone ?? defaultResolveTimezone;
  const endpoint = (path: string) => new URL(`${MCP_OAUTH_PATH}${path}`, origin).href;

  // ---------------------------------------------------------------- OAuth authorization server
  const oauthRouter = Router();
  const bodies = [express.urlencoded({ extended: false, limit: '64kb' }), express.json({ limit: '64kb' })];

  const protectedResource = {
    resource: provider.resource,
    authorization_servers: [provider.issuer],
    scopes_supported: ALL_MCP_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'D10 Lite',
  };
  oauthRouter.get(
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    publicCors,
    (_req, res) => {
      res.json(protectedResource);
    },
  );
  const authorizationServer = {
    issuer: provider.issuer,
    authorization_endpoint: endpoint('/authorize'),
    token_endpoint: endpoint('/token'),
    registration_endpoint: endpoint('/register'),
    revocation_endpoint: endpoint('/revoke'),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ALL_MCP_SCOPES,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
  oauthRouter.get(
    ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'],
    publicCors,
    (_req, res) => {
      res.json(authorizationServer);
    },
  );

  oauthRouter.all(`${MCP_OAUTH_PATH}/authorize`, limiter(100), ...bodies, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.status(405).json({ error: 'invalid_request', error_description: 'Method not allowed.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const params = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
    // Errors before the redirect URI is validated must not redirect (RFC 6749 §4.1.2.1).
    let redirectUri: string;
    let client;
    try {
      const clientId = str(params.client_id);
      if (!clientId) throw new McpOAuthError('invalid_request', 'client_id is required.');
      client = await provider.getClient(clientId);
      if (!client) throw new McpOAuthError('invalid_client', 'Unknown client_id.');
      redirectUri = provider.resolveRedirect(client, str(params.redirect_uri));
    } catch (error) {
      sendOAuthError(res, error);
      return;
    }
    const state = str(params.state);
    const fail = (error: unknown) => {
      const oauth =
        error instanceof McpOAuthError ? error : new McpOAuthError('server_error', 'Authorization failed.');
      if (!(error instanceof McpOAuthError)) console.error('[mcp] authorize failed', error);
      const target = new URL(redirectUri);
      target.searchParams.set('error', oauth.error);
      target.searchParams.set('error_description', oauth.message);
      target.searchParams.set('iss', provider.issuer);
      if (state) target.searchParams.set('state', state);
      res.redirect(302, target.href);
    };
    try {
      if (params.response_type !== 'code')
        throw new McpOAuthError('unsupported_response_type', 'Only response_type=code is supported.');
      if (params.code_challenge_method !== 'S256')
        throw new McpOAuthError('invalid_request', 'code_challenge_method must be S256.');
      const codeChallenge = str(params.code_challenge);
      if (!codeChallenge) throw new McpOAuthError('invalid_request', 'code_challenge is required.');
      const scopes = (str(params.scope) ?? '').split(' ').filter(Boolean);
      const location = await provider.authorize(client, {
        redirectUri,
        codeChallenge,
        scopes,
        state,
        resource: str(params.resource),
      });
      res.redirect(302, location);
    } catch (error) {
      fail(error);
    }
  });

  oauthRouter.options(`${MCP_OAUTH_PATH}/{*rest}`, publicCors);

  oauthRouter.post(`${MCP_OAUTH_PATH}/token`, publicCors, limiter(60), ...bodies, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const clientId = str(body.client_id);
      if (!clientId) throw new McpOAuthError('invalid_client', 'client_id is required.', 401);
      const client = await provider.getClient(clientId);
      if (!client) throw new McpOAuthError('invalid_client', 'Unknown client_id.', 401);
      const grantType = str(body.grant_type);
      if (grantType === 'authorization_code') {
        const code = str(body.code);
        const verifier = str(body.code_verifier);
        if (!code || !verifier)
          throw new McpOAuthError('invalid_request', 'code and code_verifier are required.');
        res.json(
          await provider.exchangeAuthorizationCode(
            clientId,
            code,
            verifier,
            str(body.redirect_uri),
            str(body.resource),
          ),
        );
        return;
      }
      if (grantType === 'refresh_token') {
        const token = str(body.refresh_token);
        if (!token) throw new McpOAuthError('invalid_request', 'refresh_token is required.');
        const scopes = str(body.scope)?.split(' ').filter(Boolean);
        res.json(await provider.exchangeRefreshToken(clientId, token, scopes, str(body.resource)));
        return;
      }
      throw new McpOAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  oauthRouter.post(
    `${MCP_OAUTH_PATH}/register`,
    publicCors,
    limiter(20),
    express.json({ limit: '64kb' }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const parsed = registrationSchema.safeParse(req.body);
        if (!parsed.success) throw new McpOAuthError('invalid_client_metadata', 'Invalid client metadata.');
        if (!parsed.data.redirect_uris.every(validMcpRedirect))
          throw new McpOAuthError('invalid_redirect_uri', 'Use HTTPS or loopback redirect URIs.');
        res.status(201).json(await provider.registerClient(parsed.data));
      } catch (error) {
        sendOAuthError(res, error);
      }
    },
  );

  oauthRouter.post(`${MCP_OAUTH_PATH}/revoke`, publicCors, limiter(60), ...bodies, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const token = str(body.token);
      const clientId = str(body.client_id);
      if (!token) throw new McpOAuthError('invalid_request', 'token is required.');
      if (!clientId) throw new McpOAuthError('invalid_client', 'client_id is required.', 401);
      await provider.revokeToken(clientId, token);
      res.status(200).json({});
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  // ---------------------------------------------------------------- Browser consent + connections
  const consentRouter = Router();
  consentRouter.use(['/consent', '/connections'], limiter(60), (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.headers.origin && req.headers.origin !== frontendOrigin && req.headers.origin !== origin) {
      res.status(403).json({ error: 'Untrusted consent origin.' });
      return;
    }
    next();
  });

  /** Public: what the connections page shows (server URL and scope catalog). */
  consentRouter.get('/server-info', (_req, res) => {
    res.json({
      enabled: true,
      mcpUrl: provider.resource,
      scopes: MCP_SCOPES,
      defaultScopes: MCP_DEFAULT_SCOPES,
    });
  });

  const consentBusinesses = async (userId: string, requestedScopes: string[]) => {
    const businesses = await mcpUserBusinesses(prisma, userId);
    const authorized = await Promise.all(
      businesses.map(async (business) => {
        const rights = await mcpBusinessRights(prisma, userId, business.id).catch(() => null);
        if (!rights) return null;
        return {
          id: business.id,
          name: business.name,
          timezone: await timezoneOf(prisma, business.id),
          scopes: requestedScopes.filter((scope) => rights.scopes.includes(scope)).sort(),
        };
      }),
    );
    return authorized.filter(
      (business): business is NonNullable<typeof business> => !!business && business.scopes.length > 0,
    );
  };
  // Bind consent to the permissions actually previewed, not only the selected account.
  const nonce = (
    requestId: string,
    userId: string,
    businesses: Awaited<ReturnType<typeof consentBusinesses>>,
  ) =>
    createHmac('sha256', jwtSecret)
      .update(
        JSON.stringify(['d10:mcp:consent:v2', requestId, userId, businesses.map((c) => [c.id, c.scopes])]),
      )
      .digest('base64url');
  const equal = (a: string, b: string) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  const clientName = (metadata: unknown) =>
    (metadata as { client_name?: unknown } | null)?.client_name &&
    typeof (metadata as { client_name?: unknown }).client_name === 'string'
      ? (metadata as { client_name: string }).client_name
      : 'AI client';

  consentRouter.get('/consent/:requestId', async (req, res) => {
    let user;
    try {
      user = await requireMcpBrowserUser(prisma, req, jwtSecret);
    } catch {
      res.status(401).json({ error: 'Sign in to continue.' });
      return;
    }
    const id = String(req.params.requestId);
    const bound = await prisma.mcpAuthorizationRequest.updateMany({
      where: { id, consumedAt: null, approvedAt: null, expiresAt: { gt: new Date() } },
      data: { subjectUserId: user.id },
    });
    if (bound.count !== 1) {
      res.status(410).json({
        error: 'This connection request expired or was already used. Start again in your AI client.',
      });
      return;
    }
    const request = await prisma.mcpAuthorizationRequest.findUniqueOrThrow({
      where: { id },
      include: { client: true },
    });
    const scopes = scopeList(request.scopes);
    if (request.resource !== provider.resource || scopes.some((scope) => !isMcpScope(scope))) {
      res.status(400).json({ error: 'Invalid connection resource permissions.' });
      return;
    }
    const businesses = await consentBusinesses(user.id, scopes);
    res.json({
      requestId: id,
      client: { name: clientName(request.client.metadata), id: request.clientId },
      user: { email: user.email },
      resource: request.resource,
      resourceName: 'D10 Lite',
      redirectHost: new URL(request.redirectUri).host,
      scopes: scopes.map((name) => ({ name, description: MCP_SCOPES[name as keyof typeof MCP_SCOPES] })),
      businesses,
      consentNonce: nonce(id, user.id, businesses),
      expiresAt: request.expiresAt,
    });
  });

  const decisionSchema = z
    .object({
      decision: z.enum(['approve', 'deny']),
      businessId: z.string().max(100).optional(),
      consentNonce: z.string().max(100),
    })
    .strict();
  consentRouter.post('/consent/:requestId', async (req, res) => {
    let user;
    try {
      user = await requireMcpBrowserUser(prisma, req, jwtSecret);
    } catch {
      res.status(401).json({ error: 'Sign in to continue.' });
      return;
    }
    const input = decisionSchema.safeParse(req.body);
    const id = String(req.params.requestId);
    if (!input.success) {
      res.status(403).json({ error: 'Invalid consent request.' });
      return;
    }
    try {
      const preview = await prisma.mcpAuthorizationRequest.findUnique({ where: { id } });
      if (!preview || preview.subjectUserId !== user.id) throw new Error('Reload this connection request.');
      const previewBusinesses = await consentBusinesses(user.id, scopeList(preview.scopes));
      if (!equal(input.data.consentNonce, nonce(id, user.id, previewBusinesses))) {
        res.status(403).json({ error: 'Permissions changed. Reload and review the connection request.' });
        return;
      }
      const redirectUrl = await prisma.$transaction(async (tx) => {
        const request = await tx.mcpAuthorizationRequest.findUnique({ where: { id } });
        if (
          !request ||
          request.subjectUserId !== user.id ||
          request.approvedAt ||
          request.consumedAt ||
          request.expiresAt <= new Date()
        ) {
          throw new Error('The connection request expired or was already used.');
        }
        const requested = scopeList(request.scopes);
        if (request.resource !== provider.resource || requested.some((scope) => !isMcpScope(scope)))
          throw new Error('Invalid connection resource permissions.');
        const redirect = new URL(request.redirectUri);
        redirect.searchParams.set('iss', provider.issuer);
        if (request.state !== null) redirect.searchParams.set('state', request.state);
        if (input.data.decision === 'deny') {
          const denied = await tx.mcpAuthorizationRequest.updateMany({
            where: { id, subjectUserId: user.id, consumedAt: null, approvedAt: null },
            data: { consumedAt: new Date() },
          });
          if (denied.count !== 1) throw new Error('Connection request already used.');
          redirect.searchParams.set('error', 'access_denied');
          return redirect.href;
        }
        const businessId = input.data.businessId || '';
        const rights = await mcpBusinessRights(tx, user.id, businessId);
        const grantedScopes = (
          previewBusinesses.find((business) => business.id === businessId)?.scopes ?? []
        ).filter((scope) => requested.includes(scope) && rights.scopes.includes(scope));
        if (!grantedScopes.length)
          throw new Error('No requested permissions are available for this business.');
        const code = randomMcpSecret();
        const approved = await tx.mcpAuthorizationRequest.updateMany({
          where: {
            id,
            subjectUserId: user.id,
            approvedAt: null,
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: {
            approvedAt: new Date(),
            codeHash: hashMcpToken(code),
            expiresAt: new Date(Date.now() + MCP_CODE_MS),
          },
        });
        if (approved.count !== 1) throw new Error('Connection request already used.');
        const grant = await tx.mcpGrant.create({
          data: {
            subjectUserId: user.id,
            clientId: request.clientId,
            businessId,
            resource: request.resource,
            scopes: grantedScopes,
            expiresAt: new Date(Date.now() + MCP_GRANT_MS),
          },
        });
        await tx.mcpAuthorizationRequest.update({ where: { id }, data: { grantId: grant.id } });
        redirect.searchParams.set('code', code);
        return redirect.href;
      });
      res.json({ redirectUrl });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error && !('code' in error) ? error.message : 'Could not approve connection.',
      });
    }
  });

  consentRouter.get('/connections', async (req, res) => {
    let user;
    try {
      user = await requireMcpBrowserUser(prisma, req, jwtSecret);
    } catch {
      res.status(401).json({ error: 'Sign in to manage connections.' });
      return;
    }
    const grants = await prisma.mcpGrant.findMany({
      where: { subjectUserId: user.id },
      include: { client: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const businesses = await prisma.business.findMany({
      where: { id: { in: [...new Set(grants.map((grant) => grant.businessId))] } },
      select: { id: true, name: true },
    });
    const businessName = new Map(businesses.map((business) => [business.id, business.name]));
    res.json({
      connections: grants.map((grant) => ({
        id: grant.id,
        client: { id: grant.clientId, name: clientName(grant.client.metadata) },
        business: { id: grant.businessId, name: businessName.get(grant.businessId) ?? 'Business' },
        resource: grant.resource,
        scopes: scopeList(grant.scopes),
        createdAt: grant.createdAt,
        expiresAt: grant.expiresAt,
        revokedAt: grant.revokedAt,
      })),
    });
  });

  consentRouter.delete('/connections/:id', async (req, res) => {
    let user;
    try {
      user = await requireMcpBrowserUser(prisma, req, jwtSecret);
    } catch {
      res.status(401).json({ error: 'Sign in to manage connections.' });
      return;
    }
    const changed = await prisma.mcpGrant.updateMany({
      where: { id: String(req.params.id), subjectUserId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (!changed.count) {
      res.status(404).json({ error: 'Connection not found.' });
      return;
    }
    res.json({ revoked: true });
  });

  /** WWW-Authenticate challenge for unauthenticated /mcp requests. */
  const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${MCP_DEFAULT_SCOPES.join(' ')}"`;

  return { oauthRouter, consentRouter, provider, challenge };
}
