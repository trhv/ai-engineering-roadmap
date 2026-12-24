export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly expose: boolean;

  constructor(
    message: string,
    options: {
      statusCode: number;
      code: string;
      details?: unknown;
      expose?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.details = options.details;
    this.expose = options.expose ?? options.statusCode < 500;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details,
      expose: true,
    });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Missing or invalid X-User-Id header') {
    super(message, {
      statusCode: 401,
      code: 'UNAUTHORIZED',
      expose: true,
    });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have access to this resource') {
    super(message, {
      statusCode: 403,
      code: 'FORBIDDEN',
      expose: true,
    });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, {
      statusCode: 404,
      code: 'NOT_FOUND',
      expose: true,
    });
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message = 'A request with this Idempotency-Key is currently in progress') {
    super(message, {
      statusCode: 409,
      code: 'IDEMPOTENCY_CONFLICT_IN_PROGRESS',
      expose: true,
    });
  }
}

export class IdempotencyMismatchError extends AppError {
  constructor(message = 'Idempotency-Key was already used with a different request payload') {
    super(message, {
      statusCode: 422,
      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
      expose: true,
    });
  }
}

export class UpstreamLlmError extends AppError {
  constructor(message: string, statusCode = 502, cause?: unknown) {
    super(message, {
      statusCode,
      code: statusCode === 504 ? 'LLM_TIMEOUT' : 'LLM_UPSTREAM_ERROR',
      expose: true,
      cause,
    });
  }
}
