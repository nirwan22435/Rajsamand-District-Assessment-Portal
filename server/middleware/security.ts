import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { TooManyRequestsError } from './errorHandler';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}

/**
 * Sliding/fixed-window in-memory rate limiter with automatic stale-entry cleanup.
 * Emits standard X-RateLimit-* and Retry-After headers and returns 429 on abuse.
 */
export function createRateLimiter(options: RateLimiterOptions): express.RequestHandler {
  const buckets = new Map<string, RateLimitBucket>();

  // Periodically prune expired buckets to guarantee bounded memory
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (now >= bucket.resetAt) {
        buckets.delete(key);
      }
    }
  }, Math.max(30_000, options.windowMs));
  cleanupTimer.unref?.();

  return (req, res, next) => {
    const now = Date.now();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${clientIp}`;

    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, options.maxRequests - bucket.count);
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > options.maxRequests) {
      return next(new TooManyRequestsError(retryAfterSec));
    }

    return next();
  };
}

/**
 * Generates a correlation X-Request-Id and tracks server response duration header.
 */
export function requestContextMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  const incomingId = req.headers['x-request-id'];
  const requestId =
    typeof incomingId === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();

  (req as any).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startNs = process.hrtime.bigint();
  const originalEnd = res.end.bind(res);
  res.end = ((...args: any[]) => {
    if (!res.headersSent) {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      res.setHeader('X-Response-Time', `${durationMs.toFixed(2)}ms`);
    }
    return originalEnd(...args);
  }) as any;

  next();
}

/**
 * Hardened HTTP Security Headers middleware compatible with AI Studio iframe preview & PWA.
 */
export function securityHeadersMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  if (req.path.startsWith('/api/')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  } else {
    // Balanced CSP for SPA + Firebase + Google Fonts while remaining compatible with embedded preview iframes
    const isDev = process.env.NODE_ENV !== 'production';
    const scriptSrc = isDev
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
      : "script-src 'self' 'unsafe-inline'";
    const connectSrc = isDev
      ? "connect-src 'self' ws: wss: https://*.googleapis.com https://*.firebaseio.com https://*.firebaseapp.com https://fonts.googleapis.com https://fonts.gstatic.com"
      : "connect-src 'self' wss: https://*.googleapis.com https://*.firebaseio.com https://*.firebaseapp.com https://fonts.googleapis.com https://fonts.gstatic.com";
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com https://fonts.cdnfonts.com",
        "img-src 'self' data: blob: https:",
        connectSrc,
        "worker-src 'self' blob:",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ')
    );
  }

  next();
}

/**
 * Origin-validated CORS policy for API endpoints (avoids blind wildcard reflection on mutating APIs).
 */
export function apiCorsMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const configuredAppUrl = process.env.APP_URL;

  const allowedOrigins = new Set<string>([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://rajsamandassessment.netlify.app',
  ]);

  if (configuredAppUrl) {
    try {
      allowedOrigins.add(new URL(configuredAppUrl).origin);
    } catch {
      // ignore invalid APP_URL
    }
  }

  if (typeof host === 'string' && host.trim()) {
    allowedOrigins.add(`https://${host.trim()}`);
    allowedOrigins.add(`http://${host.trim()}`);
  }

  if (origin && (allowedOrigins.has(origin) || /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Request-Id, X-User-ID');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, X-Request-Id, X-Response-Time, X-Cache, X-Instance-Id, X-RateLimit-Limit, X-RateLimit-Remaining');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  return next();
}

/**
 * Verifies a resolved file path stays strictly within one of the allowed base directories.
 */
export function isPathConfined(targetPath: string, allowedBaseDirs: string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  return allowedBaseDirs.some((base) => {
    const resolvedBase = path.resolve(base);
    return resolvedTarget.startsWith(resolvedBase + path.sep);
  });
}
