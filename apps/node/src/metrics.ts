import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface Metrics {
  meetings: number; lanes: number; audioChunksIn: number; audioBytesDropped: number;
  eventLoopDelayP99Ms: number; heapUsedMb: number; rssMb: number; outbox: number;
  overheadMs: { p50: number; p95: number } | null;
}

export interface MetricsRecorder {
  chunkIn(): void;
  bytesDropped(n: number): void;
  overhead(ms: number): void;
  read(a: { meetings: number; lanes: number; outbox: number }): Metrics;
  close(): void;
}

const MAX_SAMPLES = 1000;
const BYTES_PER_MB = 1024 * 1024;

export function createMetrics(): MetricsRecorder {
  let chunks = 0;
  let dropped = 0;
  const samples: number[] = [];
  const delay = monitorEventLoopDelay();
  delay.enable();
  return {
    chunkIn() { chunks++; },
    bytesDropped(n: number) { dropped += n; },
    overhead(ms: number) { samples.push(ms); if (samples.length > MAX_SAMPLES) samples.shift(); },
    read(counts: { meetings: number; lanes: number; outbox: number }): Metrics {
      const sorted = [...samples].sort((a, b) => a - b);
      const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
      const memory = process.memoryUsage();
      const eventLoopDelayP99Ms = delay.percentile(99) / 1e6;
      delay.reset();
      return { ...counts, audioChunksIn: chunks, audioBytesDropped: dropped, eventLoopDelayP99Ms,
        heapUsedMb: memory.heapUsed / BYTES_PER_MB, rssMb: memory.rss / BYTES_PER_MB,
        overheadMs: sorted.length ? { p50: percentile(0.5), p95: percentile(0.95) } : null };
    },
    close() { delay.disable(); },
  };
}
