import { describe, it, expect } from 'vitest';
import {
  escapeHtml,
  findDangerousKey,
  sanitizeHostHeader,
  sanitizeHttpUrl,
  sanitizeSingleLine,
} from '../../server/middleware/validation';
import { LRUCache, computeETag } from '../../server/middleware/cache';
import { UpstreamLoadBalancer } from '../../server/middleware/loadBalancer';
import { isPathConfined } from '../../server/middleware/security';
import {
  isSafeHttpUrl,
  mapHttpStatusToMessage,
  validateEmail,
  validatePhone,
  validateRegistrationId,
  validateUploadFile,
} from '../../src/utils/validation';

describe('Unit Tests: Security, Validation, Caching & Load Balancing', () => {
  describe('Server Sanitization & Security Guards', () => {
    it('escapes HTML special characters to block injection in email templates', () => {
      const malicious = `<script>alert("xss")</script> & 'test'`;
      const escaped = escapeHtml(malicious);
      expect(escaped).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;');
    });

    it('rejects javascript: and data: URLs and allows valid http/https URLs', () => {
      expect(sanitizeHttpUrl('javascript:alert(1)', 'https://fallback.example')).toBe('https://fallback.example');
      expect(sanitizeHttpUrl('data:text/html,<script>', 'https://fallback.example')).toBe('https://fallback.example');
      expect(sanitizeHttpUrl('https://rajsamand.gov.in/portal', 'https://fallback.example')).toBe(
        'https://rajsamand.gov.in/portal'
      );
    });

    it('sanitizes Host headers to prevent command injection in generated scripts', () => {
      expect(sanitizeHostHeader('localhost:3000')).toBe('localhost:3000');
      expect(sanitizeHostHeader('portal.rajsamand.gov.in')).toBe('portal.rajsamand.gov.in');
      expect(sanitizeHostHeader('evil.com & calc.exe', 'localhost:3000')).toBe('localhost:3000');
      expect(sanitizeHostHeader('evil.com\r\nX-Injected: 1', 'localhost:3000')).toBe('localhost:3000');
    });

    it('detects prototype pollution and NoSQL operator keys recursively', () => {
      const protoPayload = JSON.parse('{"nested":{"__proto__":{"admin":true}}}');
      expect(findDangerousKey(protoPayload)).toBe('__proto__');
      expect(findDangerousKey({ filter: { $gt: '' } })).toBe('$gt');
      expect(findDangerousKey({ candidateEmail: 'a@b.com', details: { score: 90 } })).toBeNull();
    });

    it('strips CRLF characters from single-line header fields', () => {
      expect(sanitizeSingleLine('Hello\r\nBcc: attacker@evil.com')).toBe('Hello Bcc: attacker@evil.com');
    });

    it('enforces directory path confinement against path traversal', () => {
      expect(isPathConfined('/app/public/RDAA.apk', ['/app/public'])).toBe(true);
      expect(isPathConfined('/app/public/../.env', ['/app/public'])).toBe(false);
    });
  });

  describe('Server LRU + TTL Cache', () => {
    it('stores, serves hits, computes weak ETags, and evicts oldest LRU entry', () => {
      const cache = new LRUCache<string>(2);
      cache.set('k1', 'v1', 10_000);
      cache.set('k2', 'v2', 10_000);
      expect(cache.get('k1')?.value).toBe('v1'); // refreshes k1 as most recent
      cache.set('k3', 'v3', 10_000); // should evict k2

      expect(cache.get('k2')).toBeUndefined();
      expect(cache.get('k1')?.value).toBe('v1');
      expect(cache.get('k3')?.value).toBe('v3');
      expect(computeETag('hello')).toMatch(/^W\/"[a-f0-9]{20}"$/);
    });

    it('expires entries past their TTL', async () => {
      const cache = new LRUCache<string>(5);
      cache.set('short', 'val', 15);
      await new Promise((r) => setTimeout(r, 25));
      expect(cache.get('short')).toBeUndefined();
    });
  });

  describe('Upstream Load Balancer & Circuit Breaker', () => {
    it('fails over seamlessly to healthy nodes and trips circuit after consecutive failures', async () => {
      const lb = new UpstreamLoadBalancer(
        [
          { id: 'node-a', weight: 2 },
          { id: 'node-b', weight: 1 },
        ],
        { failureThreshold: 2, cooldownMs: 5000 }
      );

      // Call 1 hits node-a (fails #1) -> fails over to node-b
      // Call 2 rotates via round-robin straight to node-b (succeeds without touching node-a)
      // Call 3 rotates back to node-a (fails #2, tripping circuit) -> fails over to node-b
      for (let i = 0; i < 3; i++) {
        const res = await lb.executeWithFailover(async (id) => {
          if (id === 'node-a') throw new Error('node-a down');
          return `served-by-${id}`;
        });
        expect(res.result).toBe('served-by-node-b');
      }

      const snapshot = lb.getSnapshot();
      const nodeA = snapshot.find((n) => n.id === 'node-a');
      expect(nodeA?.status).toBe('CIRCUIT_OPEN');
    });
  });

  describe('Client Validation & HTTP Status Mapping', () => {
    it('validates emails, phones, registration IDs, URLs, and upload sizes', () => {
      expect(validateEmail('officer@rajsamand.gov.in').valid).toBe(true);
      expect(validateEmail('not-an-email').valid).toBe(false);
      expect(validatePhone('9876543210').valid).toBe(true);
      expect(validatePhone('12345').valid).toBe(false);
      expect(validateRegistrationId('RJ-2026-101').valid).toBe(true);
      expect(validateRegistrationId('bad id!').valid).toBe(false);
      expect(isSafeHttpUrl('https://rajsamand.gov.in')).toBe(true);
      expect(isSafeHttpUrl('javascript:void(0)')).toBe(false);
      expect(validateUploadFile({ name: 'paper.pdf', size: 20 * 1024 * 1024, type: 'application/pdf' }).valid).toBe(
        false
      );
      expect(mapHttpStatusToMessage(429)).toContain('Too many requests');
      expect(mapHttpStatusToMessage(503)).toContain('temporarily busy');
    });
  });

  describe('Administrator Credential Isolation', () => {
    it('rejects candidate emails and unauthorized emails on Administrator login and allows only official admin credentials', async () => {
      const { verifyAdminCredentials, getStoredAdminPassword, isAuthorizedAdminEmail } = await import(
        '../../src/services/firestoreService'
      );
      const mockCandidates = [
        {
          id: 'cand-1',
          registrationId: 'RJ-2026-101',
          name: 'Test Candidate',
          email: 'candidate@rajsamand.gov.in',
          phone: '9876543210',
          activeStatus: true,
          password: 'CandPass@123',
          createdAt: new Date().toISOString(),
        },
      ];

      const adminPass = getStoredAdminPassword();

      // Candidate email + admin password must fail
      const candWithAdminPass = verifyAdminCredentials('candidate@rajsamand.gov.in', adminPass, mockCandidates);
      expect(candWithAdminPass.valid).toBe(false);
      expect(candWithAdminPass.error).toContain('Candidate credentials cannot be used');

      // Candidate email + candidate password must fail
      const candWithCandPass = verifyAdminCredentials('candidate@rajsamand.gov.in', 'CandPass@123', mockCandidates);
      expect(candWithCandPass.valid).toBe(false);

      // Random unauthorized email + admin password must fail
      const unknownEmail = verifyAdminCredentials('someone@example.com', adminPass, mockCandidates);
      expect(unknownEmail.valid).toBe(false);
      expect(unknownEmail.error).toContain('Unauthorized email address');

      // Official admin email + wrong/candidate password must fail
      const adminWrongPass = verifyAdminCredentials('admin@rajsamand.gov.in', 'CandPass@123', mockCandidates);
      expect(adminWrongPass.valid).toBe(false);

      // Official admin emails + valid admin password must succeed
      expect(isAuthorizedAdminEmail('devkarannirwan01@gmail.com')).toBe(true);
      expect(isAuthorizedAdminEmail('admin@rajsamand.gov.in')).toBe(true);
      expect(isAuthorizedAdminEmail('candidate@rajsamand.gov.in')).toBe(false);
      expect(verifyAdminCredentials('admin@rajsamand.gov.in', adminPass, mockCandidates).valid).toBe(true);
      expect(verifyAdminCredentials('devkarannirwan01@gmail.com', adminPass, mockCandidates).valid).toBe(true);
    });
  });
});
