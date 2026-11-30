import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import {
  ContactError,
  createContact,
  deleteContact,
  getContact,
  searchContacts,
  updateContact,
  type ContactInput,
} from './service';

/**
 * Mounted at /api/contacts (signed-in users). The business is always the caller's own (User.businessId).
 *   GET    /?q=&limit=   search contacts + active customers + active staff (empty q lists the first entries)
 *   GET    /:id          one entry (`contact:…` | `customer:…` | `staff:…`)
 *   POST   /             { name, phone?, email?, label?, notes? }       → Contact row
 *   PATCH  /:id          same fields; "" or null clears                 (Contact rows only)
 *   DELETE /:id                                                         (Contact rows only)
 */
export function createContactsRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const scope = async (req: Request) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new ContactError('NOT_FOUND', 'Create your business first.');
    return { userId, businessId: user.businessId };
  };
  const handle =
    (fn: (req: Request, s: { userId: string; businessId: string }) => Promise<unknown>, status = 200) =>
    async (req: Request, res: Response) => {
      try {
        res.status(status).json(await fn(req, await scope(req)));
      } catch (error) {
        if (error instanceof ContactError)
          res.status(error.status).json({ error: error.message, code: error.code, details: error.details });
        else {
          console.error('[contacts] request failed', error);
          res.status(500).json({ error: 'Contacts request failed.' });
        }
      }
    };
  const input = (req: Request): ContactInput => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pick = (key: string) => {
      const v = body[key];
      return typeof v === 'string' ? v : v === null ? null : undefined;
    };
    return {
      name: typeof body.name === 'string' ? body.name : undefined,
      phone: pick('phone'),
      email: pick('email'),
      label: pick('label'),
      notes: pick('notes'),
    };
  };
  const id = (req: Request) => String(req.params.id);

  router.get(
    '/',
    handle(async (req, s) => ({
      contacts: await searchContacts(
        prisma,
        s.businessId,
        typeof req.query.q === 'string' ? req.query.q : '',
        Number(req.query.limit) || undefined,
      ),
    })),
  );
  router.get(
    '/:id',
    handle(async (req, s) => {
      const contact = await getContact(prisma, s.businessId, id(req));
      if (!contact) throw new ContactError('NOT_FOUND', 'Contact not found in this business.');
      return { contact };
    }),
  );
  router.post(
    '/',
    handle(async (req, s) => ({ contact: await createContact(prisma, s, input(req)) }), 201),
  );
  router.patch(
    '/:id',
    handle(async (req, s) => ({ contact: await updateContact(prisma, s.businessId, id(req), input(req)) })),
  );
  router.delete(
    '/:id',
    handle(async (req, s) => ({
      deleted: true,
      contact: await deleteContact(prisma, s.businessId, id(req)),
    })),
  );
  return router;
}
