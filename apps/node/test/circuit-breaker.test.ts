import { describe, expect, it, vi } from 'vitest';
import type { TextChoice } from '@ia/shared';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  isCircuitBreakerFailure,
  wrapTextProviderWithCircuitBreaker,
} from '../src/providers/circuit-breaker.js';
import { TextStatusError } from '../src/providers/text-openai.js';
import type { TextEvent, TextProvider, TextRequest } from '../src/providers/text.js';
import { generate } from '../src/engine/generation.js';

function makeRequest(model = 'm1', signal = new AbortController().signal): TextRequest {
  return { model, reasoning: 'off', system: 'sys', messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }], signal };
}

describe('CircuitBreaker', () => {
  it('opens after failureThreshold consecutive failures and recovers via half-open probe', () => {
    let clock = 1_000;
    const trips: string[] = [];
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 30_000,
      now: () => clock,
      onTrip: (key) => trips.push(key),
    });

    expect(breaker.state('p:m1')).toBe('closed');
    expect(breaker.canAttempt('p:m1')).toBe(true);

    breaker.recordFailure('p:m1');
    breaker.recordFailure('p:m1');
    expect(breaker.state('p:m1')).toBe('closed');
    expect(trips).toEqual([]);

    breaker.recordFailure('p:m1');
    expect(breaker.state('p:m1')).toBe('open');
    expect(breaker.canAttempt('p:m1')).toBe(false);
    expect(trips).toEqual(['p:m1']);

    // Still open before cooldown expires
    clock += 29_999;
    expect(breaker.canAttempt('p:m1')).toBe(false);

    // Transitions to half-open after cooldown; only one probe allowed at a time
    clock += 1;
    expect(breaker.state('p:m1')).toBe('half-open');
    expect(breaker.canAttempt('p:m1')).toBe(true);
    expect(breaker.canAttempt('p:m1')).toBe(false);

    // Probe succeeds -> closes circuit
    breaker.recordSuccess('p:m1');
    expect(breaker.state('p:m1')).toBe('closed');
    expect(breaker.canAttempt('p:m1')).toBe(true);
  });

  it('re-opens immediately if a half-open probe fails', () => {
    let clock = 0;
    const trips: string[] = [];
    const breaker = new CircuitBreaker({
      failureThreshold: 1,
      cooldownMs: 10_000,
      now: () => clock,
      onTrip: (key) => trips.push(key),
    });

    breaker.recordFailure('p:m1');
    expect(breaker.state('p:m1')).toBe('open');

    clock += 10_000;
    expect(breaker.canAttempt('p:m1')).toBe(true);
    breaker.recordFailure('p:m1');

    expect(breaker.state('p:m1')).toBe('open');
    expect(breaker.canAttempt('p:m1')).toBe(false);
    expect(trips).toEqual(['p:m1', 'p:m1']);
  });

  it('classifies upstream failure errors properly and ignores caller aborts', () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(isCircuitBreakerFailure(new Error('network'), aborted.signal)).toBe(false);
    expect(isCircuitBreakerFailure(new CircuitBreakerOpenError('p:m1'))).toBe(false);
    expect(isCircuitBreakerFailure(new TextStatusError(400))).toBe(false);
    expect(isCircuitBreakerFailure(new TextStatusError(429))).toBe(true);
    expect(isCircuitBreakerFailure(new TextStatusError(503))).toBe(true);
    expect(isCircuitBreakerFailure(new TextStatusError(401))).toBe(true);
    expect(isCircuitBreakerFailure(new Error('ECONNRESET'))).toBe(true);
  });

  it('skips open primary provider in generate() immediately and falls back', async () => {
    const clock = 100;
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 30_000, now: () => clock });
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const primaryRaw: TextProvider = {
      async *stream(): AsyncGenerator<TextEvent> {
        primaryCalls++;
        throw new TextStatusError(503);
      },
    };
    const fallbackRaw: TextProvider = {
      async *stream(): AsyncGenerator<TextEvent> {
        fallbackCalls++;
        yield { type: 'delta', text: 'fallback answer' };
      },
    };

    const primary = wrapTextProviderWithCircuitBreaker(primaryRaw, { breaker, keyFor: (m) => `p1:${m}` });
    const fallback = wrapTextProviderWithCircuitBreaker(fallbackRaw, { breaker, keyFor: (m) => `p2:${m}` });

    const choice: TextChoice = {
      primary: { key: 'k1', provider: 'p1', model: 'm1', reasoning: 'off', firstTokenDeadlineMs: 10_000 },
      fallbacks: [
        { key: 'k2', provider: 'p2', model: 'm2', reasoning: 'off', firstTokenDeadlineMs: 10_000 },
        { key: 'k3', provider: 'p2', model: 'm3', reasoning: 'off', firstTokenDeadlineMs: 10_000 },
      ],
    };

    const runOnce = () => {
      const deltas: string[] = [];
      return generate({
        choice,
        body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
        providers: (name) => (name === 'p1' ? primary : fallback),
        signal: new AbortController().signal,
        raceOnDeadline: true,
        hooks: { onRequest: vi.fn(), onFirst: vi.fn(), onDelta: (t) => deltas.push(t) },
      }).then((res) => ({ res, deltas }));
    };

    // First 2 calls hit primary (fails with 503), tripping the breaker, and fall back to p2
    const r1 = await runOnce();
    const r2 = await runOnce();
    expect(r1.res.outcome).toBe('done');
    expect(r1.res.fallbackIndex).toBe(1);
    expect(r2.res.outcome).toBe('done');
    expect(primaryCalls).toBe(2);
    expect(breaker.state('p1:m1')).toBe('open');

    // 3rd call must NOT even touch primaryRaw — skips straight to fallback!
    const r3 = await runOnce();
    expect(r3.res.outcome).toBe('done');
    expect(r3.res.fallbackIndex).toBe(1);
    expect(r3.deltas.join('')).toBe('fallback answer');
    expect(primaryCalls).toBe(2);
    expect(fallbackCalls).toBe(3);
  });

  it('releases half-open probe when caller aborts', async () => {
    let clock = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: () => clock });
    breaker.recordFailure('p:m1');
    clock += 5_000;

    const ac = new AbortController();
    const provider = wrapTextProviderWithCircuitBreaker({
      async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
        ac.abort();
        req.signal.throwIfAborted();
        yield { type: 'delta', text: 'never' };
      },
    }, { breaker, keyFor: (m) => `p:${m}` });

    await expect(async () => {
      for await (const _ of provider.stream(makeRequest('m1', ac.signal))) {
        // noop
      }
    }).rejects.toThrow();

    // Probe slot was released so another request can still probe
    expect(breaker.state('p:m1')).toBe('half-open');
    expect(breaker.canAttempt('p:m1')).toBe(true);
  });

  it('releases half-open probe when consumer breaks out of stream early', async () => {
    let clock = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: () => clock });
    breaker.recordFailure('p:m1');
    clock += 5_000;

    const provider = wrapTextProviderWithCircuitBreaker({
      async *stream(): AsyncGenerator<TextEvent> {
        yield { type: 'delta', text: 'first' };
        yield { type: 'delta', text: 'second' };
      },
    }, { breaker, keyFor: (m) => `p:${m}` });

    const seen: string[] = [];
    for await (const ev of provider.stream(makeRequest('m1'))) {
      if (ev.type === 'delta') seen.push(ev.text);
      break;
    }

    expect(seen).toEqual(['first']);
    expect(breaker.state('p:m1')).toBe('half-open');
    expect(breaker.canAttempt('p:m1')).toBe(true);
  });
});
