/**
 * Shared Client-Side Input Validation & Sanitization Utilities
 */

const EMAIL_PATTERN =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const PHONE_PATTERN = /^[6-9]\d{9}$/;
const REG_ID_PATTERN = /^[A-Za-z0-9_-]{3,40}$/;

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

export function sanitizeText(value: string, maxLength = 200): string {
  return value.replace(/[\0\r\n\t]+/g, ' ').trim().slice(0, maxLength);
}

export function validateEmail(email: string): ValidationResult {
  const trimmed = (email || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Email address is required.' };
  }
  if (trimmed.length > 254 || !EMAIL_PATTERN.test(trimmed)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  return { valid: true };
}

export function validatePhone(phone: string): ValidationResult {
  const digits = (phone || '').replace(/[\s+-]/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!digits) {
    return { valid: false, error: 'Mobile number is required.' };
  }
  if (!PHONE_PATTERN.test(digits)) {
    return { valid: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
  }
  return { valid: true };
}

export function validateRegistrationId(regId: string): ValidationResult {
  const trimmed = (regId || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Registration ID is required.' };
  }
  if (!REG_ID_PATTERN.test(trimmed)) {
    return { valid: false, error: 'Registration ID must be 3–40 letters, numbers, hyphens, or underscores.' };
  }
  return { valid: true };
}

export function validatePassword(password: string, minLength = 4, maxLength = 128): ValidationResult {
  if (!password) {
    return { valid: false, error: 'Password is required.' };
  }
  if (password.length < minLength) {
    return { valid: false, error: `Password must be at least ${minLength} characters.` };
  }
  if (password.length > maxLength) {
    return { valid: false, error: `Password must not exceed ${maxLength} characters.` };
  }
  return { valid: true };
}

export function isSafeHttpUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateUploadFile(
  file: { name: string; size: number; type: string },
  options: { maxSizeMb?: number; allowedTypes?: string[] } = {}
): ValidationResult {
  const maxSizeMb = options.maxSizeMb ?? 15;
  const maxBytes = maxSizeMb * 1024 * 1024;

  if (file.size <= 0) {
    return { valid: false, error: 'Uploaded file appears to be empty.' };
  }
  if (file.size > maxBytes) {
    return { valid: false, error: `File size exceeds the ${maxSizeMb} MB limit.` };
  }

  if (options.allowedTypes && options.allowedTypes.length > 0 && file.type) {
    const mime = file.type.toLowerCase();
    const ok = options.allowedTypes.some((allowed) =>
      allowed.endsWith('/*') ? mime.startsWith(allowed.slice(0, -1)) : mime === allowed
    );
    if (!ok) {
      return { valid: false, error: `Unsupported file format (${file.type}).` };
    }
  }
  return { valid: true };
}

/**
 * Maps HTTP status codes to clear, user-friendly error messages.
 */
export function mapHttpStatusToMessage(status: number, serverMessage?: string): string {
  if (serverMessage && serverMessage.trim().length > 0 && status < 500) {
    return serverMessage;
  }
  switch (status) {
    case 400:
      return 'The request contained invalid data. Please review your inputs and try again.';
    case 401:
      return 'Your session is not authorized. Please sign in again.';
    case 403:
      return 'You do not have permission to perform this action.';
    case 404:
      return 'The requested service or resource could not be found.';
    case 405:
      return 'This action is not supported by the endpoint.';
    case 413:
      return 'The uploaded file or data is too large. Please keep uploads under 15 MB.';
    case 415:
      return 'Unsupported file or content format.';
    case 422:
      return serverMessage || 'One or more fields failed validation. Please check your entries.';
    case 429:
      return 'Too many requests in a short time. Please wait a few seconds and try again.';
    case 502:
      return 'An upstream service returned an error. Please try again shortly.';
    case 503:
      return 'The server is temporarily busy or unavailable. Please retry in a moment.';
    case 504:
      return 'The server took too long to respond. Please check your connection and retry.';
    default:
      return serverMessage || 'An unexpected server error occurred. Please try again.';
  }
}
