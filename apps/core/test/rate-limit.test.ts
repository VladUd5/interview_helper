import { describe, expect, it } from 'vitest';
import { classifyRateLimitRoute, extractCandidateToken, RateLimiter, resolveClientIp } from '../src/rate-limit.js';

describe('RateLimiter', () => {
  it('пропускает запросы в пределах лимита, затем возвращает 429 и сбрасывается после окна', () => {
    let now = 1_000;
    const limiter = new RateLimiter({ windowMs: 10_000, now: () => now });

    expect(limiter.check('auth:1.2.3.4', 2)).toEqual({ allowed: true, limit: 2, remaining: 1, retryAfterSec: 0 });
    expect(limiter.check('auth:1.2.3.4', 2)).toEqual({ allowed: true, limit: 2, remaining: 0, retryAfterSec: 0 });

    const blocked = limiter.check('auth:1.2.3.4', 2);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBe(10);

    // Другой ключ не затронут
    expect(limiter.check('auth:5.6.7.8', 2).allowed).toBe(true);

    // После истечения окна лимит сбрасывается
    now += 10_000;
    expect(limiter.check('auth:1.2.3.4', 2)).toEqual({ allowed: true, limit: 2, remaining: 1, retryAfterSec: 0 });
  });

  it('ограничивает число бакетов для защиты памяти', () => {
    const limiter = new RateLimiter({ windowMs: 60_000, maxBuckets: 20 });
    for (let i = 0; i < 50; i += 1) {
      limiter.check(`public:10.0.0.${i}`, 10);
    }
    expect(limiter.size).toBeLessThanOrEqual(20);
  });
});

describe('classifyRateLimitRoute', () => {
  it('разделяет auth, public и внутренние маршруты', () => {
    expect(classifyRateLimitRoute('/cabinet/api/auth/request-code')).toBe('auth');
    expect(classifyRateLimitRoute('/desktop/v1/browser-auth/start?foo=1')).toBe('auth');
    expect(classifyRateLimitRoute('/cabinet/api/meetings')).toBe('public');
    expect(classifyRateLimitRoute('/desktop/v1/account')).toBe('public');
    expect(classifyRateLimitRoute('/api/public/status')).toBe('public');
    expect(classifyRateLimitRoute('/downloads/GhostTalk_0.1.15_amd64.deb')).toBe('download');
    expect(classifyRateLimitRoute('/internal/review-worker/claim')).toBeNull();
    expect(classifyRateLimitRoute('/service/document-search')).toBeNull();
    expect(classifyRateLimitRoute('/healthz')).toBeNull();
    expect(classifyRateLimitRoute('/cabinet/style.css')).toBeNull();
  });
});

describe('resolveClientIp', () => {
  it('доверяет X-Forwarded-For только от приватного прокси и берёт крайний правый IP', () => {
    expect(resolveClientIp('172.18.0.2', '198.51.100.99, 203.0.113.10')).toBe('203.0.113.10');
    expect(resolveClientIp('172.18.0.2', ['198.51.100.99', '203.0.113.20'])).toBe('203.0.113.20');
    expect(resolveClientIp('127.0.0.1', '198.51.100.7')).toBe('198.51.100.7');
    expect(resolveClientIp('203.0.113.50', '1.1.1.1')).toBe('203.0.113.50');
  });
});

describe('extractCandidateToken', () => {
  it('извлекает Bearer-токен и cookie cabinet_session', () => {
    const jwt = 'eyJhbGciOiJFZERTQSJ9.eyJ1c2VySWQiOiIxIn0.signature1234567890';
    expect(extractCandidateToken({ authorization: `Bearer ${jwt}` })).toBe(jwt);
    expect(extractCandidateToken({ cookie: `foo=bar; cabinet_session=${jwt}; theme=dark` })).toBe(jwt);
    expect(extractCandidateToken({ cookie: 'cabinet_session=short' })).toBeNull();
    expect(extractCandidateToken({})).toBeNull();
  });
});
