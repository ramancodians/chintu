import { Router, type Request, type Response } from 'express';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { KnowledgeBaseError, type KnowledgeBaseService } from './service';

const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,512}$/;

/**
 * Mounted at /api/knowledge-base (signed-in users). The business is always the caller's own (User.businessId);
 * no route takes a business id from the client.
 *   GET /business-profile             the business's stored `Business Profile.md` (404 until generated)
 *   GET /business-profile?placeId=…   onboarding: stored note when the place is the business's own, else an unsaved
 *                                     preview rendered from the public profile (`stored: false`)
 *   GET /notes                        list notes (.md / .base) in the business's vault
 *   GET /note?path=…                  one note: raw markdown + parsed frontmatter
 * Notes are written only by server-side generation.
 */
export function createKnowledgeBaseRouter(jwtSecret: string, service: KnowledgeBaseService): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const fail = (res: Response, error: unknown) => {
    if (error instanceof KnowledgeBaseError) res.status(error.status).json({ error: error.message });
    else {
      console.error('[knowledge-base] request failed', error);
      res.status(500).json({ error: 'Could not load the knowledge base. Try again.' });
    }
  };

  const ownBusiness = async (req: Request) => {
    const businessId = await service.businessIdForUser((req as UserAuthedRequest).userId);
    if (!businessId) throw new KnowledgeBaseError(403, 'Create your business first.');
    return businessId;
  };

  router.get('/business-profile', async (req: Request, res: Response) => {
    try {
      const placeId = typeof req.query.placeId === 'string' ? req.query.placeId.trim() : '';
      if (placeId) {
        if (!PLACE_ID_PATTERN.test(placeId)) throw new KnowledgeBaseError(400, 'Invalid place id.');
        const note = await service.businessProfileForPlace((req as UserAuthedRequest).userId, placeId);
        if (!note) throw new KnowledgeBaseError(404, 'The profile is not ready yet.');
        res.json({ note });
        return;
      }
      const businessId = await ownBusiness(req);
      await service.syncBusinessProfile(businessId);
      const note = await service.getBusinessProfileNote(businessId);
      if (!note) throw new KnowledgeBaseError(404, 'No business profile yet.');
      res.json({ note });
    } catch (error) {
      fail(res, error);
    }
  });

  router.get('/notes', async (req: Request, res: Response) => {
    try {
      res.json({ notes: await service.listNotes(await ownBusiness(req)) });
    } catch (error) {
      fail(res, error);
    }
  });

  router.get('/note', async (req: Request, res: Response) => {
    try {
      const businessId = await ownBusiness(req);
      const note = await service.getNote(businessId, req.query.path);
      if (!note) throw new KnowledgeBaseError(404, 'Note not found.');
      res.json({ note });
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}
