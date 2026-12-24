import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/app-errors.js';
import { logger } from '../services/logger.service.js';
import type { AuthenticatedRequest } from './auth.middleware.js';

export function errorHandlerMiddleware(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const authReq = req as AuthenticatedRequest;
  const requestId = authReq.requestId ?? 'unknown';

  if (res.headersSent) {
    logger.error(
      { requestId, err: err instanceof Error ? err.message : String(err) },
      'Error occurred after HTTP headers were already sent',
    );
    return;
  }

  if (err instanceof AppError) {
    logger.warn(
      {
        requestId,
        code: err.code,
        statusCode: err.statusCode,
        message: err.message,
      },
      'Handled application error',
    );

    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        requestId,
      },
    });
    return;
  }

  // Express JSON body parse error (e.g., malformed JSON or payload too large)
  if (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number'
  ) {
    const status = (err as { status: number }).status;
    if (status === 400 || status === 413) {
      res.status(status).json({
        error: {
          code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
          message:
            status === 413
              ? 'Request payload exceeds 64kb limit'
              : 'Malformed JSON in request body',
          requestId,
        },
      });
      return;
    }
  }

  logger.error(
    {
      requestId,
      err: err instanceof Error ? { name: err.name, message: err.message } : String(err),
    },
    'Unhandled internal server error',
  );

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal error occurred',
      requestId,
    },
  });
}
