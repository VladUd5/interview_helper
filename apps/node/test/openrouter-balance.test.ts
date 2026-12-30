import { describe, expect, it, vi } from 'vitest';
import { createOpenRouterBalanceMonitor } from '../src/providers/openrouter-balance.js';

describe('OpenRouterBalanceMonitor', () => {
  it('fetches /key and optional /credits, caches by TTL, and never leaks apiKey', async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.endsWith('/key')) {
        return new Response(
          JSON.stringify({
            data: {
              usage: 4.5,
              usage_daily: 0.75,
              usage_monthly: 3.2,
              limit: 20,
              limit_remaining: 15.5,
              is_free_tier: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/credits')) {
        return new Response(
          JSON.stringify({ data: { total_credits: 50, total_usage: 12.25 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const monitor = createOpenRouterBalanceMonitor({
      apiKey: 'sk-or-secret-test-key-999',
      baseUrl: 'https://openrouter.test/api/v1',
      ttlMs: 300_000,
      fetchImpl,
      now: () => now,
    });

    const first = await monitor.read();
    expect(first).toEqual({
      configured: true,
      usage: 4.5,
      usageDaily: 0.75,
      usageMonthly: 3.2,
      limit: 20,
      limitRemaining: 15.5,
      isFreeTier: false,
      totalCredits: 50,
      totalUsage: 12.25,
      creditsRemaining: 37.75,
      fetchedAt: 1_000_000,
    });
    expect(JSON.stringify(first)).not.toContain('sk-or-secret');
    expect(calls).toHaveLength(2);

    // Within TTL -> returns cached without fetching
    now += 60_000;
    const second = await monitor.read();
    expect(second).toEqual(first);
    expect(calls).toHaveLength(2);

    // Past TTL -> refetches
    now += 300_000;
    await monitor.read();
    expect(calls).toHaveLength(4);
    monitor.stop();
  });

  it('gracefully falls back when /credits returns 403 and handles /key errors', async () => {
    let now = 2_000_000;
    let keyStatus = 200;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/key')) {
        if (keyStatus !== 200) return new Response('unauthorized', { status: keyStatus });
        return new Response(
          JSON.stringify({ data: { usage: 1.2, limit: null, limit_remaining: null, is_free_tier: false } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('forbidden', { status: 403 });
    }) as unknown as typeof fetch;

    const monitor = createOpenRouterBalanceMonitor({
      apiKey: 'sk-or-test',
      ttlMs: 10_000,
      fetchImpl,
      now: () => now,
    });

    const snap = await monitor.read();
    expect(snap).toEqual({
      configured: true,
      usage: 1.2,
      limit: null,
      limitRemaining: null,
      isFreeTier: false,
      fetchedAt: 2_000_000,
    });

    // Subsequent failure preserves last known usage and attaches error code
    now += 20_000;
    keyStatus = 502;
    const failed = await monitor.read();
    expect(failed.usage).toBe(1.2);
    expect(failed.error).toBe('http_502');
    monitor.stop();
  });
});
