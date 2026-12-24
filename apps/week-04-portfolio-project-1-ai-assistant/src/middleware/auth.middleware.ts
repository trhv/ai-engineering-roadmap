import type { NextFunction, Request, Response } from 'express';
import { AuthenticationError } from '../errors/app-errors.js';

export interface AuthenticatedRequest extends Request {
  userId?: string;
  requestId?: string;
}

const USER_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

export function requireUserMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): void {
  const rawHeader = req.header('x-user-id')?.trim();
  if (!rawHeader || !USER_ID_PATTERN.test(rawHeader)) {
    next(
      new AuthenticationError(
        'Missing or invalid X-User-Id header (must match ^[a-zA-Z0-9._-]{1,64}$)',
      ),
    );
    return;
  }
  req.userId = rawHeader;
  next();
}
