import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../errors/app-errors.js';
import { UserIdSchema } from '../schemas/chat.schema.js';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export function requireUserMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const rawHeader = req.header('x-user-id');
  if (!rawHeader) {
    next(new UnauthorizedError('Missing X-User-Id header'));
    return;
  }

  const parsed = UserIdSchema.safeParse(rawHeader);
  if (!parsed.success) {
    next(
      new UnauthorizedError(
        parsed.error.issues[0]?.message ?? 'Invalid X-User-Id header',
      ),
    );
    return;
  }

  req.userId = parsed.data;
  next();
}
