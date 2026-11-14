import type { Logger } from 'pino';
import { CoreError, newId, type CoreApi, type MeetingEvent, type MeetingEventInput } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { EventSink } from './deps.js';

const RETRY_MS = [1000, 2000, 4000, 8000, 16_000, 30_000];
const STOP_CAP_MS = 5000;

/** Bounded queue of meeting events: sends batches to the core, retries failures with growing pauses. */
export class Outbox implements EventSink {
  private queue: MeetingEvent[] = [];
  private lastAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private backoff = false;
  private failures = 0;
  private lastDelay = 0;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly core: CoreApi;
  private readonly config: Pick<EngineConfig, 'outboxFlushMs' | 'outboxBatch' | 'outboxMax'>;
  private readonly log: Logger;

  constructor(a: { core: CoreApi; config: Pick<EngineConfig, 'outboxFlushMs' | 'outboxBatch' | 'outboxMax'>; log: Logger }) {
    this.core = a.core;
    this.config = a.config;
    this.log = a.log;
  }

  push(e: MeetingEventInput): void {
    const at = Math.max(Date.now(), this.lastAt + 1);
    this.lastAt = at;
    this.queue.push({ ...e, id: newId(), at } as MeetingEvent);
    this.enforceMax();
    if (this.backoff || this.stopping) return;
    if (this.queue.length >= this.config.outboxBatch) this.start();
    else if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.start(); }, this.config.outboxFlushMs);
  }

  size(): number { return this.queue.length; }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearTimer();
    this.backoff = false;
    this.failures = 0; // the stop ladder always starts at 1 s
    if (this.queue.length === 0 && !this.running) return;
    const deadline = Date.now() + STOP_CAP_MS;
    let cap: NodeJS.Timeout | undefined;
    let pause: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((r) => { cap = setTimeout(r, STOP_CAP_MS); });
    const work = async (): Promise<void> => {
      for (;;) {
        await this.start();
        if (this.queue.length === 0 || Date.now() + this.lastDelay >= deadline) return;
        await new Promise<void>((r) => { pause = setTimeout(r, this.lastDelay); });
      }
    };
    try { await Promise.race([work(), limit]); } finally { clearTimeout(cap); clearTimeout(pause); }
    if (this.queue.length > 0) this.log.warn({ unsent: this.queue.length }, 'outbox stopped with unsent events');
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private enforceMax(): void {
    let dropped = 0;
    while (this.queue.length > this.config.outboxMax) {
      const i = this.queue.findIndex((e) => e.type === 'service');
      this.queue.splice(i === -1 ? 0 : i, 1);
      dropped += 1;
    }
    if (dropped > 0) this.log.warn({ dropped }, 'outbox overflow, oldest events dropped');
  }

  private start(): Promise<void> {
    this.clearTimer();
    return (this.running ??= this.drain().finally(() => { this.running = null; }));
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.slice(0, this.config.outboxBatch);
      try {
        await this.core.pushEvents(batch);
      } catch (err) {
        if (err instanceof CoreError && err.code === 'invalid') {
          this.remove(batch);
          this.log.warn({ dropped: batch.length }, 'core rejected event batch as invalid, dropped');
          continue;
        }
        const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)]!;
        this.failures += 1;
        this.lastDelay = delay;
        const reason = err instanceof Error ? err.message : String(err);
        if (this.stopping) {
          this.log.warn({ err: reason, queued: this.queue.length }, 'event batch not delivered while stopping');
        } else {
          this.log.warn({ err: reason, retryInMs: delay, queued: this.queue.length }, 'event batch not delivered, will retry');
          this.clearTimer();
          this.backoff = true;
          this.timer = setTimeout(() => { this.timer = null; this.backoff = false; this.start(); }, delay);
        }
        return;
      }
      this.failures = 0;
      this.remove(batch);
    }
  }

  private remove(batch: MeetingEvent[]): void {
    const sent = new Set(batch);
    this.queue = this.queue.filter((e) => !sent.has(e));
  }
}
