import { describe, it, expect } from 'vitest';

const BASE_URL = process.env.TEST_SERVER_URL || 'http://localhost:3000';

describe('Integration Tests: Security Headers, HTTP Status Codes, Caching & Load Balancer Probes', () => {
  it('exposes liveness and readiness load-balancer health probes with correlation headers', async () => {
    const liveRes = await fetch(`${BASE_URL}/api/health/live`);
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get('x-request-id')).toBeTruthy();
    expect(liveRes.headers.get('x-instance-id')).toBeTruthy();
    expect(liveRes.headers.get('x-response-time')).toBeTruthy();

    const readyRes = await fetch(`${BASE_URL}/api/health/ready`);
    expect(readyRes.status).toBe(200);
    const readyBody = await readyRes.json();
    expect(readyBody.ready).toBe(true);
  });

  it('sets hardened security headers and omits X-Powered-By', async () => {
    const res = await fetch(`${BASE_URL}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-ratelimit-limit')).toBeTruthy();
  });

  it('returns 405 Method Not Allowed with Allow header on unsupported methods', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, { method: 'GET' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toContain('POST');
    const body = await res.json();
    expect(body.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('returns 415 Unsupported Media Type when POSTing non-JSON content to JSON API', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'candidateEmail=test@example.com',
    });
    expect(res.status).toBe(415);
    const body = await res.json();
    expect(body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('returns 400 Bad Request on malformed JSON payloads', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"candidateEmail": "broken-json',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INVALID_JSON');
  });

  it('returns 422 Unprocessable Entity for invalid email format or invalid notification type', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'INVALID_TYPE',
        candidateEmail: 'not-an-email',
      }),
    });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects prototype pollution / operator injection keys with 400 Bad Request', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"candidateEmail":"user@example.com","details":{"$ne":"hack"}}',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('BAD_REQUEST');
  });

  it('caches generated desktop setup binary with ETag and supports 304 Not Modified', async () => {
    const first = await fetch(`${BASE_URL}/api/download/rajsamand-desktop-setup.exe`);
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(first.headers.get('cache-control')).toContain('max-age=3600');

    const second = await fetch(`${BASE_URL}/api/download/rajsamand-desktop-setup.exe`, {
      headers: { 'If-None-Match': etag! },
    });
    expect(second.status).toBe(304);
  });

  it('enforces no-store caching on sensitive mutating endpoints', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'CREDENTIALS',
        simulateOnly: true,
        candidateEmail: 'cache.check@rajsamand.gov.in',
        candidateName: 'Cache Check',
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('rejects ADMIN_RESET_OTP requests for candidate/non-admin emails with 403 Forbidden', async () => {
    const res = await fetch(`${BASE_URL}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'ADMIN_RESET_OTP',
        simulateOnly: true,
        candidateEmail: 'candidate.user@rajsamand.gov.in',
        details: { otpCode: '123456' },
      }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('FORBIDDEN');
  });
});
