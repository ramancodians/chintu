import { Router, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { flowListQuery, WhatsAppFlowError, type WhatsAppFlowManager } from './whatsapp-flows';

type ResolveManager = (req: Request, res: Response) => Promise<WhatsAppFlowManager | null>;
type Operation = (manager: WhatsAppFlowManager, req: Request) => Promise<unknown>;

/** Mounted behind the WhatsApp owner's JWT and business scope. */
export function createWhatsAppFlowsRouter(resolveManager: ResolveManager): Router {
  const router = Router();
  const perform =
    (operation: Operation, status = 200) =>
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const manager = await resolveManager(req, res);
        if (!manager) return;
        res.status(status).json(await operation(manager, req));
      } catch (error) {
        if (error instanceof WhatsAppFlowError) {
          res.status(error.status).json({
            error: error.message,
            providerCode: error.providerCode,
            providerSubcode: error.providerSubcode,
          });
          return;
        }
        if (error instanceof ZodError) {
          res.status(400).json({ error: 'Invalid WhatsApp Flow request.', details: error.issues });
          return;
        }
        res.status(500).json({ error: 'WhatsApp Flow management failed.' });
      }
    };

  router.get(
    '/',
    perform((manager, req) => manager.list(flowListQuery.parse(req.query))),
  );
  router.post(
    '/',
    perform((manager, req) => manager.create(req.body), 201),
  );
  router.get(
    '/:flowId',
    perform((manager, req) => manager.get(String(req.params.flowId))),
  );
  router.patch(
    '/:flowId',
    perform((manager, req) => manager.update(String(req.params.flowId), req.body)),
  );
  router.put(
    '/:flowId/json',
    perform((manager, req) => manager.upload(String(req.params.flowId), req.body)),
  );
  router.get(
    '/:flowId/preview',
    perform((manager, req) => manager.preview(String(req.params.flowId))),
  );
  router.post(
    '/:flowId/publish',
    perform((manager, req) => manager.publish(String(req.params.flowId))),
  );
  router.post(
    '/:flowId/deprecate',
    perform((manager, req) => manager.deprecate(String(req.params.flowId))),
  );
  router.delete(
    '/:flowId',
    perform((manager, req) => manager.delete(String(req.params.flowId))),
  );
  return router;
}
