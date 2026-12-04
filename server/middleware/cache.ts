import express from 'express';
import crypto from 'crypto';
import zlib from 'zlib';

interface CacheEntry<T> {
  value: T;
  etag: string;
  contentType: string;
  expiresAt: number;
  createdAt: number;
}

export interface CacheStats {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  hitRate: number;
}

/**
 * Bounded LRU + TTL in-memory cache safe for multi-user production traffic.
 */
export class LRUCache<T = unknown> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  public get(key: string): CacheEntry<T> | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses++;
      return undefined;
    }
    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return entry;
  }

  public set(key: string, value: T, ttlMs: number, contentType = 'application/json', customEtag?: string): CacheEntry<T> {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      // Evict oldest (least recently used) entry
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    const etag = customEtag || computeETag(value);
    const now = Date.now();
    const entry: CacheEntry<T> = {
      value,
      etag,
      contentType,
      expiresAt: now + ttlMs,
      createdAt: now,
    };
    this.store.set(key, entry);
    return entry;
  }

  public delete(key: string): void {
    this.store.delete(key);
  }

  public clear(): void {
    this.store.clear();
  }

  public getStats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Math.round((this.hits / total) * 1000) / 10 : 0,
    };
  }
}

export function computeETag(payload: unknown): string {
  const hash = crypto.createHash('sha1');
  if (Buffer.isBuffer(payload)) {
    hash.update(payload);
  } else if (typeof payload === 'string') {
    hash.update(payload, 'utf8');
  } else {
    hash.update(JSON.stringify(payload ?? ''), 'utf8');
  }
  return `W/"${hash.digest('hex').slice(0, 20)}"`;
}

export const serverCache = new LRUCache<any>(250);

/**
 * Middleware: Sets strict no-store cache headers on mutating or sensitive endpoints.
 */
export function noStoreCache(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Cache', 'BYPASS');
  next();
}

/**
 * Middleware: Caches GET JSON responses in memory with TTL, ETag, and 304 Not Modified support.
 */
export function cacheJsonResponse(ttlSeconds: number, scope: 'public' | 'private' = 'public'): express.RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET') {
      return next();
    }

    const cacheKey = `json:${req.originalUrl}`;
    const cached = serverCache.get(cacheKey);
    res.setHeader('Vary', 'Accept-Encoding, Origin');

    if (cached) {
      res.setHeader('ETag', cached.etag);
      res.setHeader('Cache-Control', `${scope}, max-age=${ttlSeconds}, stale-while-revalidate=${ttlSeconds * 2}`);
      res.setHeader('X-Cache', 'HIT');

      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && ifNoneMatch.trim() === cached.etag) {
        return res.status(304).end();
      }
      return res.status(200).json(cached.value);
    }

    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const entry = serverCache.set(cacheKey, body, ttlSeconds * 1000, 'application/json');
        res.setHeader('ETag', entry.etag);
        res.setHeader('Cache-Control', `${scope}, max-age=${ttlSeconds}, stale-while-revalidate=${ttlSeconds * 2}`);
        res.setHeader('X-Cache', 'MISS');
      }
      return originalJson(body);
    }) as any;

    return next();
  };
}

/**
 * Lightweight zero-dependency gzip response compression middleware for text & JSON payloads >= 1 KB.
 */
export function responseCompression(req: express.Request, res: express.Response, next: express.NextFunction) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip') || req.method === 'HEAD') {
    return next();
  }

  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (res.headersSent) {
      return originalJson(body);
    }
    const jsonString = JSON.stringify(body);
    if (!jsonString || Buffer.byteLength(jsonString, 'utf8') < 1024) {
      return originalJson(body);
    }
    try {
      const compressed = zlib.gzipSync(Buffer.from(jsonString, 'utf8'), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      return res.end(compressed);
    } catch {
      return originalJson(body);
    }
  }) as any;

  return next();
}
