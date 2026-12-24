export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly cause?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: unknown,
    cause?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.cause = cause;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, 'VALIDATION_ERROR', details);
  }
}

export class AuthenticationError extends AppError {
  constructor(message = 'Missing or invalid X-User-Id header') {
    super(message, 401, 'AUTHENTICATION_ERROR');
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to access this resource') {
    super(message, 403, 'FORBIDDEN');
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404, 'NOT_FOUND');
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'CONFLICT', details);
  }
}

export class ToolPolicyError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 403, 'TOOL_POLICY_DENIED', details);
  }
}

export class StructuredOutputError extends AppError {
  constructor(message: string, details?: unknown, cause?: unknown) {
    super(message, 422, 'STRUCTURED_OUTPUT_INVALID', details, cause);
  }
}

export class TimeoutError extends AppError {
  constructor(message = 'Upstream LLM request timed out', cause?: unknown) {
    super(message, 504, 'LLM_TIMEOUT', undefined, cause);
  }
}

export class UpstreamLlmError extends AppError {
  constructor(
    message = 'Upstream LLM provider error',
    statusCode = 502,
    cause?: unknown,
  ) {
    super(message, statusCode, 'UPSTREAM_LLM_ERROR', undefined, cause);
  }
}
