import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { NexaraKeyPoolSummary } from './providers/nexara-key-pool.js';
import type { OpenRouterBalanceSnapshot } from './providers/openrouter-balance.js';

export interface SpeechConnectionMetricsSnapshot {
  provider: string;
  active: number;
  opened: number;
  closed: number;
  failed: number;
  audioBytesSent: number;
}

export interface Metrics {
  meetings: number; lanes: number; audioChunksIn: number; audioBytesDropped: number;
  eventLoopDelayP99Ms: number; heapUsedMb: number; rssMb: number; outbox: number;
  overheadMs: { p50: number; p95: number } | null;
  answersTotal?: number;
  answersFailed?: number;
  answerFallbacks?: number;
  providerErrors?: number;
  laneReconnects?: number;
  circuitBreakerTrips?: number;
  speechConnections?: SpeechConnectionMetricsSnapshot;
  nexaraKeys?: NexaraKeyPoolSummary;
  openrouter?: OpenRouterBalanceSnapshot;
}

export interface MetricsRecorder {
  chunkIn(): void;
  bytesDropped(n: number): void;
  overhead(ms: number): void;
  answer(a: { outcome: string; fallbackIndex: number }): void;
  providerError(): void;
  laneReconnect(): void;
  circuitBreakerTrip(): void;
  read(a: { meetings: number; lanes: number; outbox: number }): Metrics;
  close(): void;
}

const MAX_SAMPLES = 1000;
const BYTES_PER_MB = 1024 * 1024;

export function createMetrics(): MetricsRecorder {
  let chunks = 0;
  let dropped = 0;
  let answersTotal = 0;
  let answersFailed = 0;
  let answerFallbacks = 0;
  let providerErrors = 0;
  let laneReconnects = 0;
  let circuitBreakerTrips = 0;
  const samples: number[] = [];
  const delay = monitorEventLoopDelay();
  delay.enable();
  return {
    chunkIn() { chunks++; },
    bytesDropped(n: number) { dropped += n; },
    overhead(ms: number) { samples.push(ms); if (samples.length > MAX_SAMPLES) samples.shift(); },
    answer(a: { outcome: string; fallbackIndex: number }) {
      answersTotal++;
      if (a.outcome === 'failed') answersFailed++;
      if (a.fallbackIndex > 0) answerFallbacks++;
    },
    providerError() { providerErrors++; },
    laneReconnect() { laneReconnects++; },
    circuitBreakerTrip() { circuitBreakerTrips++; },
    read(counts: { meetings: number; lanes: number; outbox: number }): Metrics {
      const sorted = [...samples].sort((a, b) => a - b);
      const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
      const memory = process.memoryUsage();
      const eventLoopDelayP99Ms = delay.percentile(99) / 1e6;
      delay.reset();
      return {
        ...counts, audioChunksIn: chunks, audioBytesDropped: dropped, eventLoopDelayP99Ms,
        heapUsedMb: memory.heapUsed / BYTES_PER_MB, rssMb: memory.rss / BYTES_PER_MB,
        overheadMs: sorted.length ? { p50: percentile(0.5), p95: percentile(0.95) } : null,
        answersTotal, answersFailed, answerFallbacks, providerErrors, laneReconnects, circuitBreakerTrips,
      };
    },
    close() { delay.disable(); },
  };
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function finite(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

export function formatNodeMetricsPrometheus(m: Metrics): string {
  const lines: string[] = [
    '# HELP ghosttalk_node_meetings_active Active meetings on this node.',
    '# TYPE ghosttalk_node_meetings_active gauge',
    `ghosttalk_node_meetings_active ${finite(m.meetings)}`,
    '# HELP ghosttalk_node_lanes_active Active audio lanes on this node.',
    '# TYPE ghosttalk_node_lanes_active gauge',
    `ghosttalk_node_lanes_active ${finite(m.lanes)}`,
    '# HELP ghosttalk_node_outbox_size Queued events waiting for core delivery.',
    '# TYPE ghosttalk_node_outbox_size gauge',
    `ghosttalk_node_outbox_size ${finite(m.outbox)}`,
    '# HELP ghosttalk_node_audio_chunks_in_total Total incoming audio chunks.',
    '# TYPE ghosttalk_node_audio_chunks_in_total counter',
    `ghosttalk_node_audio_chunks_in_total ${finite(m.audioChunksIn)}`,
    '# HELP ghosttalk_node_audio_bytes_dropped_total Total dropped audio bytes.',
    '# TYPE ghosttalk_node_audio_bytes_dropped_total counter',
    `ghosttalk_node_audio_bytes_dropped_total ${finite(m.audioBytesDropped)}`,
    '# HELP ghosttalk_node_event_loop_delay_p99_ms Event loop delay p99 in milliseconds.',
    '# TYPE ghosttalk_node_event_loop_delay_p99_ms gauge',
    `ghosttalk_node_event_loop_delay_p99_ms ${finite(m.eventLoopDelayP99Ms).toFixed(3)}`,
    '# HELP ghosttalk_node_heap_used_mb Node.js V8 heap used in MiB.',
    '# TYPE ghosttalk_node_heap_used_mb gauge',
    `ghosttalk_node_heap_used_mb ${finite(m.heapUsedMb).toFixed(3)}`,
    '# HELP ghosttalk_node_rss_mb Node.js resident set size in MiB.',
    '# TYPE ghosttalk_node_rss_mb gauge',
    `ghosttalk_node_rss_mb ${finite(m.rssMb).toFixed(3)}`,
    '# HELP ghosttalk_node_answers_total Total completed/terminated answers.',
    '# TYPE ghosttalk_node_answers_total counter',
    `ghosttalk_node_answers_total ${finite(m.answersTotal)}`,
    '# HELP ghosttalk_node_answers_failed_total Total failed answers.',
    '# TYPE ghosttalk_node_answers_failed_total counter',
    `ghosttalk_node_answers_failed_total ${finite(m.answersFailed)}`,
    '# HELP ghosttalk_node_answer_fallbacks_total Total answers served by fallback models.',
    '# TYPE ghosttalk_node_answer_fallbacks_total counter',
    `ghosttalk_node_answer_fallbacks_total ${finite(m.answerFallbacks)}`,
    '# HELP ghosttalk_node_provider_errors_total Total provider errors observed.',
    '# TYPE ghosttalk_node_provider_errors_total counter',
    `ghosttalk_node_provider_errors_total ${finite(m.providerErrors)}`,
    '# HELP ghosttalk_node_lane_reconnects_total Total STT lane reconnects.',
    '# TYPE ghosttalk_node_lane_reconnects_total counter',
    `ghosttalk_node_lane_reconnects_total ${finite(m.laneReconnects)}`,
    '# HELP ghosttalk_node_circuit_breaker_trips_total Total LLM circuit breaker trips.',
    '# TYPE ghosttalk_node_circuit_breaker_trips_total counter',
    `ghosttalk_node_circuit_breaker_trips_total ${finite(m.circuitBreakerTrips)}`,
  ];

  if (m.overheadMs) {
    lines.push(
      '# HELP ghosttalk_node_overhead_ms Node processing overhead before LLM request in milliseconds.',
      '# TYPE ghosttalk_node_overhead_ms gauge',
      `ghosttalk_node_overhead_ms{quantile="0.5"} ${finite(m.overheadMs.p50).toFixed(3)}`,
      `ghosttalk_node_overhead_ms{quantile="0.95"} ${finite(m.overheadMs.p95).toFixed(3)}`,
    );
  }

  if (m.speechConnections) {
    const p = escapeLabelValue(m.speechConnections.provider);
    lines.push(
      '# HELP ghosttalk_node_speech_connections_active Active speech provider connections.',
      '# TYPE ghosttalk_node_speech_connections_active gauge',
      `ghosttalk_node_speech_connections_active{provider="${p}"} ${finite(m.speechConnections.active)}`,
      '# HELP ghosttalk_node_speech_connections_opened_total Total opened speech provider connections.',
      '# TYPE ghosttalk_node_speech_connections_opened_total counter',
      `ghosttalk_node_speech_connections_opened_total{provider="${p}"} ${finite(m.speechConnections.opened)}`,
      '# HELP ghosttalk_node_speech_connections_failed_total Total failed speech provider connections.',
      '# TYPE ghosttalk_node_speech_connections_failed_total counter',
      `ghosttalk_node_speech_connections_failed_total{provider="${p}"} ${finite(m.speechConnections.failed)}`,
      '# HELP ghosttalk_node_speech_audio_bytes_sent_total Total audio bytes sent to speech provider.',
      '# TYPE ghosttalk_node_speech_audio_bytes_sent_total counter',
      `ghosttalk_node_speech_audio_bytes_sent_total{provider="${p}"} ${finite(m.speechConnections.audioBytesSent)}`,
    );
  }

  if (m.nexaraKeys) {
    lines.push(
      '# HELP ghosttalk_node_nexara_keys_healthy Healthy Nexara API keys in pool.',
      '# TYPE ghosttalk_node_nexara_keys_healthy gauge',
      `ghosttalk_node_nexara_keys_healthy ${finite(m.nexaraKeys.healthyKeys)}`,
      '# HELP ghosttalk_node_nexara_keys_dead Dead or exhausted Nexara API keys in pool.',
      '# TYPE ghosttalk_node_nexara_keys_dead gauge',
      `ghosttalk_node_nexara_keys_dead ${finite(m.nexaraKeys.deadKeys)}`,
      '# HELP ghosttalk_node_nexara_remaining_minutes_total Estimated total remaining Nexara minutes across pool.',
      '# TYPE ghosttalk_node_nexara_remaining_minutes_total gauge',
      `ghosttalk_node_nexara_remaining_minutes_total ${finite(m.nexaraKeys.totalRemainingMinutes).toFixed(1)}`,
      '# HELP ghosttalk_node_nexara_activated_remaining_minutes Estimated remaining Nexara minutes on activated keys.',
      '# TYPE ghosttalk_node_nexara_activated_remaining_minutes gauge',
      `ghosttalk_node_nexara_activated_remaining_minutes ${finite(m.nexaraKeys.activatedRemainingMinutes).toFixed(1)}`,
    );
  }

  return `${lines.join('\n')}\n`;
}
