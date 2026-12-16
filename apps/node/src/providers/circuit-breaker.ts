import { TextStatusError } from './text-openai.js';
import type { TextEvent, TextProvider, TextRequest } from './text.js';

export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
  onTrip?: (key: string) => void;
}

interface Entry {
  state: CircuitBreakerState;
  failures: number;
  openedUntil: number;
  probeInFlight: boolean;
}

export class CircuitBreakerOpenError extends Error {
  readonly code = 'circuit-breaker-open';
  constructor(readonly routeKey: string) {
    super('Text provider circuit breaker is open');
  }
}

function isFirstTokenTimeout(signal?: AbortSignal): boolean {
  const reason = signal?.reason;
  return reason instanceof Error && reason.name === 'FirstTokenTimeout';
}

/** Returns true for upstream errors that should count toward tripping the circuit breaker. */
export function isCircuitBreakerFailure(error: unknown, signal?: AbortSignal): boolean {
  if (isFirstTokenTimeout(signal)) return true;
  if (signal?.aborted) return false;
  if (error instanceof CircuitBreakerOpenError) return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  if (error instanceof TextStatusError) {
    return error.status === 401 || error.status === 402 || error.status === 403
      || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return true;
}

/**
 * Per-route circuit breaker (`closed -> open -> half-open`) with zero background timers.
 * Prevents cascading latency when an upstream LLM provider or model is failing.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onTrip?: (key: string) => void;
  private readonly entries = new Map<string, Entry>();

  constructor(options: CircuitBreakerOptions) {
    this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold));
    this.cooldownMs = Math.max(1_000, Math.floor(options.cooldownMs));
    this.now = options.now ?? (() => performance.now());
    this.onTrip = options.onTrip;
  }

  state(key: string): CircuitBreakerState {
    const entry = this.entries.get(key);
    if (!entry) return 'closed';
    if (entry.state === 'open' && this.now() >= entry.openedUntil) {
      return 'half-open';
    }
    return entry.state;
  }

  canAttempt(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state === 'closed') return true;
    const now = this.now();
    if (entry.state === 'open') {
      if (now < entry.openedUntil) return false;
      entry.state = 'half-open';
      entry.probeInFlight = true;
      return true;
    }
    if (entry.probeInFlight) return false;
    entry.probeInFlight = true;
    return true;
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  recordFailure(key: string): void {
    const now = this.now();
    const existing = this.entries.get(key);
    if (!existing) {
      if (this.failureThreshold <= 1) {
        this.entries.set(key, {
          state: 'open',
          failures: 1,
          openedUntil: now + this.cooldownMs,
          probeInFlight: false,
        });
        this.onTrip?.(key);
      } else {
        this.entries.set(key, {
          state: 'closed',
          failures: 1,
          openedUntil: 0,
          probeInFlight: false,
        });
      }
      return;
    }

    if (existing.state === 'half-open') {
      existing.state = 'open';
      existing.failures += 1;
      existing.openedUntil = now + this.cooldownMs;
      existing.probeInFlight = false;
      this.onTrip?.(key);
      return;
    }

    if (existing.state === 'open') {
      existing.openedUntil = now + this.cooldownMs;
      existing.probeInFlight = false;
      return;
    }

    existing.failures += 1;
    if (existing.failures >= this.failureThreshold) {
      existing.state = 'open';
      existing.openedUntil = now + this.cooldownMs;
      existing.probeInFlight = false;
      this.onTrip?.(key);
    }
  }

  /** Releases a half-open probe slot if the caller aborted before the provider answered. */
  releaseProbe(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.state === 'half-open') {
      entry.probeInFlight = false;
    }
  }
}

export function wrapTextProviderWithCircuitBreaker(
  provider: TextProvider,
  options: { breaker: CircuitBreaker; keyFor: (model: string) => string },
): TextProvider {
  const { breaker, keyFor } = options;
  return {
    async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
      const key = keyFor(req.model);
      if (!breaker.canAttempt(key)) {
        throw new CircuitBreakerOpenError(key);
      }
      let sawDelta = false;
      let settled = false;
      try {
        for await (const event of provider.stream(req)) {
          if (event.type === 'delta' && event.text.trim()) {
            sawDelta = true;
          }
          yield event;
        }
        settled = true;
        breaker.recordSuccess(key);
      } catch (error) {
        settled = true;
        if ((req.signal.aborted && !isFirstTokenTimeout(req.signal)) || !isCircuitBreakerFailure(error, req.signal)) {
          breaker.releaseProbe(key);
        } else if (!sawDelta) {
          breaker.recordFailure(key);
        } else {
          // Provider started streaming before cutting out; still release any half-open probe.
          breaker.releaseProbe(key);
        }
        throw error;
      } finally {
        if (!settled) {
          breaker.releaseProbe(key);
        }
      }
    },
    ...(provider.warm ? { warm: () => provider.warm!() } : {}),
    ...(provider.transportProbe ? { transportProbe: () => provider.transportProbe!() } : {}),
    ...(provider.answerSections ? { answerSections: (req: TextRequest) => provider.answerSections!(req) } : {}),
  };
}
