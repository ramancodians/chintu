import type { NextFunction, Request, Response } from 'express';

/**
 * Keeps our error bodies visible through Cloudflare.
 *
 * Cloudflare replaces any 502 or 504 the origin returns with its own error
 * page - a 16-byte `error code: 502` for API clients - so a route that answers
 * `502 { error: "Plivo rejected the endpoint (401)" }` reaches the browser as
 * nothing at all. Every 502 in this codebase means "an upstream provider
 * failed", which the body already explains, so the status is downgraded to a
 * 500 the edge passes through untouched. Mounted once, ahead of every router.
 */
const EDGE_OVERRIDDEN = new Set([502, 504]);

export function cloudflareSafeStatus(_req: Request, res: Response, next: NextFunction): void {
  const status = res.status.bind(res);
  const sendStatus = res.sendStatus.bind(res);
  res.status = (code: number) => status(EDGE_OVERRIDDEN.has(code) ? 500 : code);
  res.sendStatus = (code: number) => sendStatus(EDGE_OVERRIDDEN.has(code) ? 500 : code);
  next();
}
