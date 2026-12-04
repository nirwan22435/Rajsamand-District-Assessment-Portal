import express from 'express';

export interface ErrorDetail {
  field?: string;
  message: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: ErrorDetail[];
  public readonly isOperational: boolean;
  public readonly headers?: Record<string, string>;

  constructor(
    message: string,
    statusCode: number = 500,
    code: string = 'INTERNAL_SERVER_ERROR',
    details?: ErrorDetail[],
    headers?: Record<string, string>
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.headers = headers;
    this.isOperational = statusCode < 500;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request.', details?: ErrorDetail[]) {
    super(message, 400, 'BAD_REQUEST', details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required.') {
    super(message, 401, 'UNAUTHORIZED');
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access denied.') {
    super(message, 403, 'FORBIDDEN');
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Requested resource not found.') {
    super(message, 404, 'NOT_FOUND');
  }
}

export class MethodNotAllowedError extends AppError {
  constructor(method: string, path: string, allowed: string[]) {
    super(
      `Method ${method} is not allowed on ${path}. Allowed: ${allowed.join(', ')}.`,
      405,
      'METHOD_NOT_ALLOWED',
      undefined,
      { Allow: allowed.join(', ') }
    );
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = 'Request payload exceeds the maximum allowed size.') {
    super(message, 413, 'PAYLOAD_TOO_LARGE');
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(message = 'Unsupported Content-Type. Expected application/json.') {
    super(message, 415, 'UNSUPPORTED_MEDIA_TYPE');
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Input validation failed.', details?: ErrorDetail[]) {
    super(message, 422, 'VALIDATION_ERROR', details);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(retryAfterSeconds: number, message = 'Too many requests. Please try again shortly.') {
    super(message, 429, 'RATE_LIMIT_EXCEEDED', undefined, {
      'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))),
    });
  }
}

export class BadGatewayError extends AppError {
  constructor(message = 'Upstream service returned an invalid response.') {
    super(message, 502, 'BAD_GATEWAY');
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service is temporarily unavailable. Please retry shortly.', retryAfterSeconds = 5) {
    super(message, 503, 'SERVICE_UNAVAILABLE', undefined, {
      'Retry-After': String(Math.max(1, retryAfterSeconds)),
    });
  }
}

export class GatewayTimeoutError extends AppError {
  constructor(message = 'Upstream request timed out.') {
    super(message, 504, 'GATEWAY_TIMEOUT');
  }
}

/**
 * Wraps async Express route handlers so rejected promises always route to globalErrorHandler.
 */
export function asyncHandler(
  fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<any>
): express.RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Helper middleware to return 405 Method Not Allowed for unsupported HTTP verbs on known routes.
 */
export function allowMethods(allowed: string[]): express.RequestHandler {
  const normalized = allowed.map((m) => m.toUpperCase());
  return (req, _res, next) => {
    if (req.method === 'OPTIONS' || normalized.includes(req.method.toUpperCase())) {
      return next();
    }
    return next(new MethodNotAllowedError(req.method, req.path, normalized));
  };
}

/**
 * Global structured JSON error handler for Express.
 * Never leaks stack traces or sensitive internals in production responses.
 */
export function globalErrorHandler(
  err: any,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  if (res.headersSent) {
    return next(err);
  }

  const requestId = (req as any).requestId || res.getHeader('X-Request-Id') || 'unknown';
  const isProd = process.env.NODE_ENV === 'production';

  // Express body-parser malformed JSON SyntaxError -> 400
  if (err instanceof SyntaxError && (err as any).status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      error: 'Malformed JSON in request body.',
      code: 'INVALID_JSON',
      statusCode: 400,
      requestId,
      timestamp: new Date().toISOString(),
    });
  }

  // Express payload limit exceeded -> 413
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({
      success: false,
      error: 'Request payload exceeds the maximum allowed size limit.',
      code: 'PAYLOAD_TOO_LARGE',
      statusCode: 413,
      requestId,
      timestamp: new Date().toISOString(),
    });
  }

  // Known AppError instances
  if (err instanceof AppError) {
    if (err.headers) {
      for (const [key, value] of Object.entries(err.headers)) {
        res.setHeader(key, value);
      }
    }
    if (err.statusCode >= 500) {
      console.error(`[Error ${err.statusCode}] [${requestId}] ${req.method} ${req.path}:`, err.message);
    }
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      statusCode: err.statusCode,
      ...(err.details && err.details.length > 0 ? { details: err.details } : {}),
      requestId,
      timestamp: new Date().toISOString(),
    });
  }

  // Unexpected / unhandled server errors -> 500
  const statusCode =
    typeof err?.status === 'number' && err.status >= 400 && err.status <= 599
      ? err.status
      : typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode <= 599
      ? err.statusCode
      : 500;

  console.error(`[Unhandled Error ${statusCode}] [${requestId}] ${req.method} ${req.path}:`, err);

  return res.status(statusCode).json({
    success: false,
    error: isProd && statusCode >= 500 ? 'An unexpected server error occurred.' : err?.message || 'An unexpected server error occurred.',
    code: statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
    statusCode,
    requestId,
    timestamp: new Date().toISOString(),
  });
}
