export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimiterOptions {
  windowMs: number;
  maxBuckets?: number;
  now?: () => number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const DEFAULT_MAX_BUCKETS = 10_000;

/**
 * Bounded fixed-window in-memory rate limiter with lazy eviction (no background timers).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;
  private lastSweepAt = 0;

  constructor(opts: RateLimiterOptions) {
    this.windowMs = Math.max(1_000, opts.windowMs);
    this.maxBuckets = Math.max(16, opts.maxBuckets ?? DEFAULT_MAX_BUCKETS);
    this.now = opts.now ?? (() => Date.now());
  }

  check(key: string, limit: number): RateLimitDecision {
    const now = this.now();
    if (now - this.lastSweepAt >= this.windowMs || this.buckets.size >= this.maxBuckets) {
      this.sweep(now);
    }

    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (!existing && this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - 1),
        retryAfterSec: 0,
      };
    }

    if (existing.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1_000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSec,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - existing.count),
      retryAfterSec: 0,
    };
  }

  clear(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }

  private sweep(now: number): void {
    this.lastSweepAt = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      }
    }
  }
}

export type RateLimitGroup = 'auth' | 'auth-poll' | 'public' | 'download' | null;

export function classifyRateLimitRoute(url: string): RateLimitGroup {
  const path = url.split('?', 1)[0] ?? '';
  if (
    path === '/desktop/v1/auth/browser/poll'
    || path === '/desktop/v1/browser-auth/poll'
  ) {
    return 'auth-poll';
  }
  if (
    path.startsWith('/cabinet/api/auth/')
    || path.startsWith('/desktop/v1/auth/')
    || path.startsWith('/desktop/v1/browser-auth/')
  ) {
    return 'auth';
  }
  if (path.startsWith('/downloads/')) {
    return 'download';
  }
  if (
    path.startsWith('/cabinet/api/')
    || path.startsWith('/desktop/v1/')
    || path.startsWith('/api/public/')
  ) {
    return 'public';
  }
  return null;
}

const SESSION_COOKIE_PREFIX = 'cabinet_session=';

/** Extracts a candidate Bearer or cabinet_session JWT without verifying its signature. */
export function extractCandidateToken(headers: {
  authorization?: string | string[];
  cookie?: string | string[];
}): string | null {
  const rawAuth = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (rawAuth && /^Bearer\s+(\S+)$/i.test(rawAuth.trim())) {
    const token = rawAuth.trim().slice(7).trim();
    if (token.length >= 20 && token.length <= 4096) return token;
  }
  const rawCookie = Array.isArray(headers.cookie) ? headers.cookie.join('; ') : headers.cookie;
  if (rawCookie) {
    for (const part of rawCookie.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(SESSION_COOKIE_PREFIX)) {
        const value = trimmed.slice(SESSION_COOKIE_PREFIX.length).trim();
        if (value.length >= 20 && value.length <= 4096) return value;
      }
    }
  }
  return null;
}

function isTrustedProxyIp(ip: string): boolean {
  return ip === '127.0.0.1'
    || ip === '::1'
    || ip === '::ffff:127.0.0.1'
    || ip.startsWith('10.')
    || ip.startsWith('::ffff:10.')
    || ip.startsWith('192.168.')
    || ip.startsWith('::ffff:192.168.')
    || /^(:{2}ffff:)?172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

export function resolveClientIp(reqIp: string, xForwardedFor: string | string[] | undefined): string {
  const normalizedIp = reqIp || 'unknown';
  if (isTrustedProxyIp(normalizedIp) && xForwardedFor) {
    const raw = Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : xForwardedFor;
    const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost && rightmost.length <= 64) return rightmost;
  }
  return normalizedIp;
}
