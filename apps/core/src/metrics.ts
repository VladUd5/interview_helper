import type { DbPoolStats } from './db.js';

export interface CoreHttpMetrics {
  status2xx: number;
  status4xx: number;
  status429: number;
  status5xx: number;
}

export interface CoreMetricsSnapshot {
  http: CoreHttpMetrics;
  dbPool: DbPoolStats;
  activeSessionCacheSize: number;
  heapUsedMb: number;
  rssMb: number;
  reviewWorkerOnline: boolean | null;
}

export interface CoreMetricsRecorder {
  recordStatus(statusCode: number): void;
  read(a: {
    dbPool: DbPoolStats;
    activeSessionCacheSize: number;
    reviewWorkerOnline: boolean | null;
  }): CoreMetricsSnapshot;
}

const BYTES_PER_MB = 1024 * 1024;

export function createCoreMetrics(): CoreMetricsRecorder {
  let status2xx = 0;
  let status4xx = 0;
  let status429 = 0;
  let status5xx = 0;
  return {
    recordStatus(statusCode: number) {
      if (statusCode >= 200 && statusCode < 300) status2xx += 1;
      else if (statusCode === 429) { status4xx += 1; status429 += 1; }
      else if (statusCode >= 400 && statusCode < 500) status4xx += 1;
      else if (statusCode >= 500) status5xx += 1;
    },
    read(a) {
      const mem = process.memoryUsage();
      return {
        http: { status2xx, status4xx, status429, status5xx },
        dbPool: a.dbPool,
        activeSessionCacheSize: a.activeSessionCacheSize,
        heapUsedMb: mem.heapUsed / BYTES_PER_MB,
        rssMb: mem.rss / BYTES_PER_MB,
        reviewWorkerOnline: a.reviewWorkerOnline,
      };
    },
  };
}

export function formatCoreMetricsPrometheus(m: CoreMetricsSnapshot): string {
  const lines = [
    '# HELP ghosttalk_core_http_responses_total HTTP responses served by core by status class.',
    '# TYPE ghosttalk_core_http_responses_total counter',
    `ghosttalk_core_http_responses_total{class="2xx"} ${m.http.status2xx}`,
    `ghosttalk_core_http_responses_total{class="4xx"} ${m.http.status4xx}`,
    `ghosttalk_core_http_responses_total{class="5xx"} ${m.http.status5xx}`,
    '# HELP ghosttalk_core_rate_limited_total HTTP 429 rate-limited responses.',
    '# TYPE ghosttalk_core_rate_limited_total counter',
    `ghosttalk_core_rate_limited_total ${m.http.status429}`,
    '# HELP ghosttalk_core_db_pool_connections PostgreSQL pool connections by state.',
    '# TYPE ghosttalk_core_db_pool_connections gauge',
    `ghosttalk_core_db_pool_connections{state="total"} ${m.dbPool.total}`,
    `ghosttalk_core_db_pool_connections{state="idle"} ${m.dbPool.idle}`,
    `ghosttalk_core_db_pool_connections{state="waiting"} ${m.dbPool.waiting}`,
    '# HELP ghosttalk_core_active_session_cache_size Entries in active session cache.',
    '# TYPE ghosttalk_core_active_session_cache_size gauge',
    `ghosttalk_core_active_session_cache_size ${m.activeSessionCacheSize}`,
    '# HELP ghosttalk_core_heap_used_mb Core V8 heap used in MiB.',
    '# TYPE ghosttalk_core_heap_used_mb gauge',
    `ghosttalk_core_heap_used_mb ${m.heapUsedMb.toFixed(3)}`,
    '# HELP ghosttalk_core_rss_mb Core resident set size in MiB.',
    '# TYPE ghosttalk_core_rss_mb gauge',
    `ghosttalk_core_rss_mb ${m.rssMb.toFixed(3)}`,
  ];
  if (m.reviewWorkerOnline !== null) {
    lines.push(
      '# HELP ghosttalk_core_review_worker_online Whether review-worker heartbeat is healthy (1) or offline (0).',
      '# TYPE ghosttalk_core_review_worker_online gauge',
      `ghosttalk_core_review_worker_online ${m.reviewWorkerOnline ? 1 : 0}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
