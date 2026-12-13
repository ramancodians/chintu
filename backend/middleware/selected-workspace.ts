import type { Request, Response } from 'express';

/** Bind an optional mobile read to the exact tenant resolved by the route's own authorization. */
export function selectedWorkspace(req: Request, res: Response, resolved: string | null | undefined) {
  const wanted = req.get('X-Chintu-Workspace');
  if (!wanted) return true;
  res.set('Cache-Control', 'no-store');
  if (!resolved || wanted !== resolved) {
    res.status(403).json({ code: 'WORKSPACE_CHANGED' });
    return false;
  }
  res.set('X-Chintu-Workspace', resolved);
  return true;
}
