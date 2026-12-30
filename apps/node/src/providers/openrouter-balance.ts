import pino, { type Logger } from 'pino';

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

export interface OpenRouterBalanceSnapshot {
  configured: boolean;
  usage?: number;
  usageDaily?: number;
  usageMonthly?: number;
  limit?: number | null;
  limitRemaining?: number | null;
  isFreeTier?: boolean;
  totalCredits?: number;
  totalUsage?: number;
  creditsRemaining?: number;
  fetchedAt?: number;
  error?: string;
}

export interface OpenRouterBalanceMonitorOptions {
  apiKey: string;
  baseUrl?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  log?: Logger;
  now?: () => number;
}

export interface OpenRouterBalanceMonitor {
  read(): Promise<OpenRouterBalanceSnapshot>;
  stop(): void;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNullableFiniteNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return asFiniteNumber(value);
}

function unwrapData(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

export function createOpenRouterBalanceMonitor(opts: OpenRouterBalanceMonitorOptions): OpenRouterBalanceMonitor {
  const apiKey = opts.apiKey.trim();
  const baseUrl = (opts.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? pino({ level: 'silent' });
  const now = opts.now ?? Date.now;
  const lifecycle = new AbortController();

  let cached: OpenRouterBalanceSnapshot | undefined;
  let lastAttemptAt = 0;
  let inFlight: Promise<OpenRouterBalanceSnapshot> | undefined;

  async function fetchJson(pathname: string, signal: AbortSignal): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
    const res = await fetchImpl(`${baseUrl}${pathname}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const json: unknown = await res.json();
    return { ok: true, status: res.status, data: unwrapData(json) };
  }

  async function refresh(): Promise<OpenRouterBalanceSnapshot> {
    if (lifecycle.signal.aborted) {
      return cached ?? { configured: true, error: 'stopped' };
    }
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const fetchedAt = now();
    lastAttemptAt = fetchedAt;

    try {
      const keyRes = await fetchJson('/key', signal);
      if (!keyRes.ok || !keyRes.data) {
        const errCode = `http_${keyRes.status}`;
        log.warn({ status: keyRes.status }, 'openrouter /key balance fetch failed');
        const fallback: OpenRouterBalanceSnapshot = cached
          ? { ...cached, error: errCode }
          : { configured: true, fetchedAt, error: errCode };
        cached = fallback;
        return fallback;
      }

      const d = keyRes.data;
      const usage = asFiniteNumber(d.usage);
      const usageDaily = asFiniteNumber(d.usage_daily);
      const usageMonthly = asFiniteNumber(d.usage_monthly);
      const limit = asNullableFiniteNumber(d.limit);
      const limitRemaining = asNullableFiniteNumber(d.limit_remaining);
      const isFreeTier = typeof d.is_free_tier === 'boolean' ? d.is_free_tier : undefined;

      let totalCredits: number | undefined;
      let totalUsage: number | undefined;
      let creditsRemaining: number | undefined;

      // Optional /credits endpoint (provisioning/account keys support it; standard keys may return 403)
      try {
        const creditsRes = await fetchJson('/credits', signal);
        if (creditsRes.ok && creditsRes.data) {
          totalCredits = asFiniteNumber(creditsRes.data.total_credits);
          totalUsage = asFiniteNumber(creditsRes.data.total_usage);
          if (totalCredits !== undefined && totalUsage !== undefined) {
            creditsRemaining = Math.max(0, Math.round((totalCredits - totalUsage) * 1_000_000) / 1_000_000);
          }
        }
      } catch {
        // Graceful fallback: /key data is sufficient
      }

      const snapshot: OpenRouterBalanceSnapshot = {
        configured: true,
        ...(usage !== undefined ? { usage } : {}),
        ...(usageDaily !== undefined ? { usageDaily } : {}),
        ...(usageMonthly !== undefined ? { usageMonthly } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(limitRemaining !== undefined ? { limitRemaining } : {}),
        ...(isFreeTier !== undefined ? { isFreeTier } : {}),
        ...(totalCredits !== undefined ? { totalCredits } : {}),
        ...(totalUsage !== undefined ? { totalUsage } : {}),
        ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
        fetchedAt,
      };
      cached = snapshot;
      return snapshot;
    } catch (error) {
      if (!lifecycle.signal.aborted) {
        log.warn({ err: error instanceof Error ? error.name : 'fetch_error' }, 'openrouter balance fetch error');
      }
      const fallback: OpenRouterBalanceSnapshot = cached
        ? { ...cached, error: 'fetch_error' }
        : { configured: true, fetchedAt, error: 'fetch_error' };
      cached = fallback;
      return fallback;
    }
  }

  return {
    async read(): Promise<OpenRouterBalanceSnapshot> {
      const current = now();
      if (cached && current - lastAttemptAt < ttlMs) {
        return cached;
      }
      if (!inFlight) {
        inFlight = refresh().finally(() => {
          inFlight = undefined;
        });
      }
      return inFlight;
    },
    stop(): void {
      lifecycle.abort();
    },
  };
}
