import express from 'express';
import {
  BadRequestError,
  ErrorDetail,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  ValidationError,
} from './errorHandler';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;
const ALLOWED_EMAIL_TYPES = new Set([
  'CREDENTIALS',
  'TEST_ASSIGNED',
  'TEST_RESULT_NOTIFICATION',
  'ADMIN_RESET_OTP',
]);

const ALLOWED_PARSE_MIME_PREFIXES = [
  'application/pdf',
  'application/octet-stream',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.oasis.opendocument.text',
  'application/json',
  'text/plain',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
];

const MAX_RAW_TEXT_LENGTH = 500_000; // 500 KB text cap
const MAX_BASE64_LENGTH = 20 * 1024 * 1024; // ~15 MB binary file

/**
 * Escapes HTML special characters to prevent HTML/XSS injection in email templates or HTML responses.
 */
export function escapeHtml(input: unknown): string {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips CR/LF and control characters from header/subject fields to prevent header injection.
 */
export function sanitizeSingleLine(input: unknown, maxLength = 200): string {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/[\r\n\0\t]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Validates that a dynamic URL uses only http: or https: and contains no dangerous schemes.
 */
export function sanitizeHttpUrl(input: unknown, fallback: string): string {
  if (typeof input !== 'string' || !input.trim()) return fallback;
  const trimmed = input.trim();
  if (trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Validates Host header against strict hostname[:port] format to prevent Host/command injection.
 */
export function sanitizeHostHeader(host: string | undefined, fallback = 'localhost:3000'): string {
  if (!host || typeof host !== 'string') return fallback;
  const trimmed = host.trim();
  if (trimmed.length > 253 || !SAFE_HOST_REGEX.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Recursively inspects an object payload for prototype pollution keys or NoSQL operator keys ($...).
 */
export function findDangerousKey(value: unknown, depth = 0): string | null {
  if (depth > 12 || value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findDangerousKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith('$')) {
      return key;
    }
    const hit = findDangerousKey((value as Record<string, unknown>)[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * Middleware: Ensures POST/PUT/PATCH JSON endpoints receive valid application/json content
 * and contain no prototype pollution or operator-injection keys.
 */
export function requireJsonBody(req: express.Request, _res: express.Response, next: express.NextFunction) {
  if (['POST', 'PUT', 'PATCH'].includes(req.method.toUpperCase())) {
    const contentLength = Number(req.headers['content-length'] || 0);
    const contentType = (req.headers['content-type'] || '').toLowerCase();

    if (contentLength > 0 && !contentType.includes('application/json')) {
      return next(new UnsupportedMediaTypeError('Content-Type must be application/json.'));
    }

    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body !== 'object' || Array.isArray(req.body)) {
        return next(new BadRequestError('Request body must be a valid JSON object.'));
      }
      const dangerousKey = findDangerousKey(req.body);
      if (dangerousKey) {
        return next(
          new BadRequestError('Request body contains disallowed property key.', [
            { field: dangerousKey, message: 'Forbidden key pattern detected.' },
          ])
        );
      }
    }
  }
  return next();
}

/**
 * Validator middleware for POST /api/send-email.
 */
export function validateSendEmailRequest(req: express.Request, _res: express.Response, next: express.NextFunction) {
  const body = req.body || {};
  const { type, candidateEmail, candidateName, details, simulateOnly } = body;

  if (!candidateEmail || typeof candidateEmail !== 'string' || !candidateEmail.trim()) {
    return next(new BadRequestError('Candidate email address is required.'));
  }

  const errors: ErrorDetail[] = [];
  const trimmedEmail = candidateEmail.trim();

  if (trimmedEmail.length > 254 || /[\r\n\0]/.test(trimmedEmail) || !EMAIL_REGEX.test(trimmedEmail)) {
    errors.push({ field: 'candidateEmail', message: 'Must be a valid email address.' });
  }

  if (type !== undefined && (typeof type !== 'string' || !ALLOWED_EMAIL_TYPES.has(type))) {
    errors.push({
      field: 'type',
      message: `Must be one of: ${Array.from(ALLOWED_EMAIL_TYPES).join(', ')}.`,
    });
  }

  if (candidateName !== undefined && (typeof candidateName !== 'string' || candidateName.length > 150)) {
    errors.push({ field: 'candidateName', message: 'Candidate name must be a string up to 150 characters.' });
  }

  if (simulateOnly !== undefined && typeof simulateOnly !== 'boolean') {
    errors.push({ field: 'simulateOnly', message: 'simulateOnly must be a boolean.' });
  }

  if (details !== undefined) {
    if (typeof details !== 'object' || details === null || Array.isArray(details)) {
      errors.push({ field: 'details', message: 'Details must be an object.' });
    } else {
      if (details.scorePercentage !== undefined) {
        const pct = Number(details.scorePercentage);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          errors.push({ field: 'details.scorePercentage', message: 'Score percentage must be between 0 and 100.' });
        }
      }
      if (details.duration !== undefined) {
        const dur = Number(details.duration);
        if (!Number.isFinite(dur) || dur < 1 || dur > 600) {
          errors.push({ field: 'details.duration', message: 'Duration must be between 1 and 600 minutes.' });
        }
      }
      if (details.pdfBase64 !== undefined && typeof details.pdfBase64 !== 'string') {
        errors.push({ field: 'details.pdfBase64', message: 'pdfBase64 must be a base64 string.' });
      } else if (typeof details.pdfBase64 === 'string' && details.pdfBase64.length > MAX_BASE64_LENGTH) {
        return next(new PayloadTooLargeError('Attached PDF exceeds maximum allowed size.'));
      }
      if (details.otpCode !== undefined && (typeof details.otpCode !== 'string' || !/^[a-zA-Z0-9-]{4,16}$/.test(details.otpCode.trim()))) {
        errors.push({ field: 'details.otpCode', message: 'OTP code must be 4–16 alphanumeric characters.' });
      }
    }
  }

  if (errors.length > 0) {
    return next(new ValidationError('Invalid email notification payload.', errors));
  }

  return next();
}

/**
 * Validator middleware for POST /api/parse-test-paper.
 */
export function validateParseTestPaperRequest(req: express.Request, _res: express.Response, next: express.NextFunction) {
  const body = req.body || {};
  const { fileData, mimeType, rawText, subject, targetBlock, defaultTimeLimit } = body;

  if (!fileData && !rawText) {
    return next(new BadRequestError('Please provide either file data or text content.'));
  }

  const errors: ErrorDetail[] = [];

  if (rawText !== undefined) {
    if (typeof rawText !== 'string') {
      errors.push({ field: 'rawText', message: 'rawText must be a string.' });
    } else if (rawText.length > MAX_RAW_TEXT_LENGTH) {
      return next(new PayloadTooLargeError('rawText exceeds the 500 KB maximum character limit.'));
    }
  }

  if (fileData !== undefined) {
    if (typeof fileData !== 'string') {
      errors.push({ field: 'fileData', message: 'fileData must be a base64-encoded string.' });
    } else if (fileData.length > MAX_BASE64_LENGTH) {
      return next(new PayloadTooLargeError('Uploaded file exceeds the 15 MB maximum limit.'));
    }
  }

  if (mimeType !== undefined) {
    if (typeof mimeType !== 'string' || mimeType.length > 150) {
      errors.push({ field: 'mimeType', message: 'mimeType must be a valid MIME type string.' });
    } else if (mimeType.trim()) {
      const normalized = mimeType.toLowerCase().trim();
      const isAllowed =
        ALLOWED_PARSE_MIME_PREFIXES.includes(normalized) ||
        normalized.startsWith('image/') ||
        normalized.startsWith('text/');
      if (!isAllowed) {
        return next(
          new UnsupportedMediaTypeError(`Unsupported file MIME type "${sanitizeSingleLine(normalized, 60)}".`)
        );
      }
    }
  }

  if (subject !== undefined && (typeof subject !== 'string' || subject.length > 120)) {
    errors.push({ field: 'subject', message: 'subject must be a string up to 120 characters.' });
  }

  if (targetBlock !== undefined && (typeof targetBlock !== 'string' || targetBlock.length > 120)) {
    errors.push({ field: 'targetBlock', message: 'targetBlock must be a string up to 120 characters.' });
  }

  if (defaultTimeLimit !== undefined) {
    const limit = Number(defaultTimeLimit);
    if (!Number.isFinite(limit) || limit < 1 || limit > 300) {
      errors.push({ field: 'defaultTimeLimit', message: 'defaultTimeLimit must be between 1 and 300 minutes.' });
    }
  }

  if (errors.length > 0) {
    return next(new ValidationError('Invalid test paper parsing payload.', errors));
  }

  return next();
}
