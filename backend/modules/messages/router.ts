import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { normalizePhone } from '../../lib/phone';
import { MessageNotFoundError, MessagesService } from './service';

const channelSchema = z.enum(['WHATSAPP', 'SMS', 'WEB', 'INTERNAL']);
const bodySchema = z.string().trim().min(1).max(4096);

const listQuerySchema = z.object({
  channel: channelSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).optional(),
});

const messagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.string().min(1).optional(),
});

const sendSchema = z.object({ body: bodySchema });

const startSchema = z.object({
  channel: channelSchema,
  contactPhone: z.string().trim().min(1).max(64),
  contactName: z.string().trim().min(1).max(200).optional(),
  customerId: z.string().min(1).optional(),
  body: bodySchema,
});

/**
 * Mounted at /api/messages. Every route is scoped to the caller's primary
 * business (User.businessId).
 */
export function createMessagesRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service: MessagesService = new MessagesService(prisma),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  async function resolveBusiness(
    req: Request,
    res: Response,
  ): Promise<{ userId: string; businessId: string } | null> {
    const userId = (req as UserAuthedRequest).userId;
    // Primary business (User.businessId), else the oldest business the user owns.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        businessId: true,
        businesses: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 },
      },
    });
    const businessId = user?.businessId ?? user?.businesses[0]?.id;
    if (!businessId) {
      res.status(403).json({ error: 'Set up your business first.' });
      return null;
    }
    return { userId, businessId };
  }

  router.get('/conversations', async (req: Request, res: Response) => {
    const query = listQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: 'Invalid query', issues: query.error.issues });
      return;
    }
    const ctx = await resolveBusiness(req, res);
    if (!ctx) return;
    res.json(await service.listConversations(ctx.businessId, query.data));
  });

  router.get('/conversations/:id', async (req: Request<{ id: string }>, res: Response) => {
    const query = messagesQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: 'Invalid query', issues: query.error.issues });
      return;
    }
    const ctx = await resolveBusiness(req, res);
    if (!ctx) return;
    const result = await service.getConversation(ctx.businessId, req.params.id, query.data);
    if (!result) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    res.json(result);
  });

  router.post('/conversations/:id/messages', async (req: Request<{ id: string }>, res: Response) => {
    const parsed = sendSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid body', issues: parsed.error.issues });
      return;
    }
    const ctx = await resolveBusiness(req, res);
    if (!ctx) return;
    try {
      const message = await service.sendOutbound(ctx.businessId, req.params.id, parsed.data.body, {
        author: 'STAFF',
        authorUserId: ctx.userId,
      });
      res.status(201).json({ message });
    } catch (error) {
      if (error instanceof MessageNotFoundError) {
        res.status(404).json({ error: error.message });
        return;
      }
      throw error;
    }
  });

  router.post('/conversations', async (req: Request, res: Response) => {
    const parsed = startSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid body', issues: parsed.error.issues });
      return;
    }
    const { channel, contactPhone, contactName, customerId, body } = parsed.data;
    // Phone channels need a dialable E.164 address; WEB/INTERNAL take an opaque handle.
    let address = contactPhone;
    if (channel === 'WHATSAPP' || channel === 'SMS') {
      const phone = normalizePhone(contactPhone);
      if (!phone) {
        res.status(400).json({ error: 'Invalid contactPhone' });
        return;
      }
      address = phone.e164;
    }
    const ctx = await resolveBusiness(req, res);
    if (!ctx) return;
    const result = await service.startConversation(
      { businessId: ctx.businessId, channel, contactPhone: address, contactName, customerId, body },
      { author: 'STAFF', authorUserId: ctx.userId },
    );
    res.status(201).json(result);
  });

  return router;
}
