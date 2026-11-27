import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

export interface UserAuthedRequest extends Request {
  userId: string;
}

/**
 * Accept only a full signed-in user session. D10 also signs narrowly scoped JWTs
 * (for example the phone-verification token), so signature verification alone
 * is not sufficient authorization for business settings.
 */
export function requireUserAuth(jwtSecret: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const payload = jwt.verify(auth.slice(7), jwtSecret) as {
        userId?: unknown;
        step?: unknown;
        actor?: unknown;
      };
      if (
        typeof payload.userId !== 'string' ||
        !payload.userId ||
        payload.step !== undefined ||
        payload.actor !== undefined
      ) {
        throw new Error('Invalid user token');
      }
      (req as UserAuthedRequest).userId = payload.userId;
      next();
    } catch {
      res.status(401).json({ error: 'Invalid token' });
    }
  };
}
