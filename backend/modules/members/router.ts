import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { selectedWorkspace } from '../../middleware/selected-workspace';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { INVITATION_TOKEN_PATTERN, invitationInput, MembersService, MembershipError } from './service';

/**
 * Mounted at /api/members (adapted from ../d10/backend/routes/mcp-membership.ts).
 * Owner routes act on the caller's primary business (User.businessId); the service re-checks ownership.
 *   GET    /                      list members + invitations (owner)
 *   POST   /invitations           create an invitation link { email, role, scopes, requestId } (owner)
 *   DELETE /invitations/:id       revoke an unused invitation (owner)
 *   DELETE /:membershipId         revoke a member (owner)
 *   POST   /invitations/preview   { token } recipient preview (verified email must match)
 *   POST   /invitations/accept    { token } recipient accepts
 * Tokens travel only in JSON bodies (the link carries them in the URL fragment), never in paths.
 */
export function createMembersRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service: MembersService = new MembersService(prisma, jwtSecret),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));
  const tokenBody = z.object({ token: z.string().regex(INVITATION_TOKEN_PATTERN) }).strict();
  const createBody = invitationInput.extend({ requestId: z.string().uuid() }).strict();

  async function primaryBusiness(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new MembershipError(403, 'Set up your business first.');
    return user.businessId;
  }

  function handle(run: (req: Request, userId: string) => Promise<unknown>) {
    return async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await run(req, (req as UserAuthedRequest).userId);
        if (!res.headersSent) res.json(result);
      } catch (error) {
        if (error instanceof MembershipError) res.status(error.status).json({ error: error.message });
        else if (error instanceof z.ZodError) res.status(400).json({ error: 'Invalid invitation request.' });
        else {
          console.error('[members] request failed', error);
          res.status(500).json({ error: 'Could not complete the membership action. Try again.' });
        }
      }
    };
  }

  router.post(
    '/invitations/preview',
    handle((req, userId) => service.preview(userId, tokenBody.parse(req.body).token)),
  );
  router.post(
    '/invitations/accept',
    handle((req, userId) => service.accept(userId, tokenBody.parse(req.body).token)),
  );
  router.get(
    '/',
    handle(async (req, userId) => {
      const businessId = await primaryBusiness(userId);
      if (selectedWorkspace(req, req.res!, businessId)) return service.list(userId, businessId);
    }),
  );
  router.post(
    '/invitations',
    handle(async (req, userId) => {
      const { requestId, ...input } = createBody.parse(req.body);
      const businessId = await primaryBusiness(userId);
      return prisma.$transaction((tx) => service.createInvitation(tx, userId, businessId, input, requestId));
    }),
  );
  router.delete(
    '/invitations/:id',
    handle(async (req, userId) => {
      const businessId = await primaryBusiness(userId);
      return prisma.$transaction((tx) =>
        service.revokeInvitation(tx, userId, businessId, String(req.params.id)),
      );
    }),
  );
  router.delete(
    '/:membershipId',
    handle(async (req, userId) => {
      const businessId = await primaryBusiness(userId);
      return prisma.$transaction((tx) =>
        service.revokeMember(tx, userId, businessId, String(req.params.membershipId)),
      );
    }),
  );
  return router;
}
