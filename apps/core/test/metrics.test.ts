import { describe, expect, it } from 'vitest';
import { createCoreMetrics, formatCoreMetricsPrometheus } from '../src/metrics.js';

describe('CoreMetrics', () => {
  it('считает HTTP-статусы и форматирует Prometheus exposition format', () => {
    const metrics = createCoreMetrics();
    metrics.recordStatus(200);
    metrics.recordStatus(204);
    metrics.recordStatus(404);
    metrics.recordStatus(429);
    metrics.recordStatus(503);

    const snap = metrics.read({
      dbPool: { total: 4, idle: 3, waiting: 0 },
      activeSessionCacheSize: 2,
      reviewWorkerOnline: true,
    });
    expect(snap.http).toEqual({ status2xx: 2, status4xx: 2, status429: 1, status5xx: 1 });
    expect(snap.dbPool).toEqual({ total: 4, idle: 3, waiting: 0 });
    expect(snap.reviewWorkerOnline).toBe(true);

    const prom = formatCoreMetricsPrometheus(snap);
    expect(prom).toContain('ghosttalk_core_http_responses_total{class="2xx"} 2');
    expect(prom).toContain('ghosttalk_core_http_responses_total{class="4xx"} 2');
    expect(prom).toContain('ghosttalk_core_http_responses_total{class="5xx"} 1');
    expect(prom).toContain('ghosttalk_core_rate_limited_total 1');
    expect(prom).toContain('ghosttalk_core_db_pool_connections{state="total"} 4');
    expect(prom).toContain('ghosttalk_core_active_session_cache_size 2');
    expect(prom).toContain('ghosttalk_core_review_worker_online 1');
  });
});
