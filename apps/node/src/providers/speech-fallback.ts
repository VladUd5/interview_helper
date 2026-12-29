import type { Logger } from 'pino';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from './speech.js';
import type { NexaraKeyPoolSummary } from './nexara-key-pool.js';

export type PrimarySpeechProvider = SpeechProvider & {
  canOpenLanes?(count: number): boolean;
  transportProbe?(): Promise<{ rttMs: number | null; at: number }>;
  keyPoolSummary?(): NexaraKeyPoolSummary;
};

export type FallbackTargetSpeechProvider = SpeechProvider & {
  canOpenLanes?(count: number): boolean;
};

export interface FallbackSpeechProviderOptions {
  primary: PrimarySpeechProvider;
  fallback: FallbackTargetSpeechProvider;
  log: Logger;
  fallbackName?: string;
}

/**
 * Wraps a primary speech provider (e.g. Nexara) with a fallback provider (e.g. OpenRouter STT).
 * Transparently switches a live stream to the fallback when the primary exhausts keys or fails terminally.
 */
export class FallbackSpeechProvider implements SpeechProvider {
  readonly authoritativeTurns = true as const;
  private readonly fallbackName: string;

  constructor(private readonly opts: FallbackSpeechProviderOptions) {
    this.fallbackName = opts.fallbackName ?? 'fallback';
  }

  canOpenLanes(count: number): boolean {
    const primaryOk = this.opts.primary.canOpenLanes ? this.opts.primary.canOpenLanes(count) : true;
    if (primaryOk) return true;
    return this.opts.fallback.canOpenLanes ? this.opts.fallback.canOpenLanes(count) : true;
  }

  transportProbe(): Promise<{ rttMs: number | null; at: number }> {
    if (this.opts.primary.transportProbe) {
      return this.opts.primary.transportProbe();
    }
    return Promise.resolve({ rttMs: null, at: Date.now() });
  }

  keyPoolSummary(): NexaraKeyPoolSummary | undefined {
    return this.opts.primary.keyPoolSummary?.();
  }

  open(o: SpeechOpen): SpeechStream {
    const primaryCanOpen = this.opts.primary.canOpenLanes ? this.opts.primary.canOpenLanes(1) : true;
    if (!primaryCanOpen) {
      this.opts.log.warn({ fallback: this.fallbackName }, 'primary speech provider unavailable on open, using fallback');
      return this.opts.fallback.open(o);
    }

    let active: SpeechStream | undefined;
    let usingFallback = false;
    let closedByCaller = false;

    const switchToFallback = (reason: string): void => {
      if (usingFallback || closedByCaller) return;
      usingFallback = true;
      const prev = active;
      active = undefined;
      this.opts.log.warn({ fallback: this.fallbackName, reason }, 'primary speech provider exhausted, switching to fallback');
      o.onSignal({ kind: 'status', state: 'reconnecting' });
      active = this.opts.fallback.open(o);
      if (prev) {
        if (prev.abort) prev.abort();
        else prev.close();
      }
    };

    const onPrimarySignal = (signal: SpeechSignal): void => {
      if (usingFallback) return;
      if (!closedByCaller && signal.kind === 'status' && signal.state === 'unavailable') {
        switchToFallback('primary_unavailable');
        return;
      }
      if (!closedByCaller && signal.kind === 'closed' && signal.error) {
        switchToFallback('primary_closed_error');
        return;
      }
      o.onSignal(signal);
    };

    try {
      const primaryStream = this.opts.primary.open({ ...o, onSignal: onPrimarySignal });
      if (!usingFallback) {
        active = primaryStream;
      } else {
        if (primaryStream.abort) primaryStream.abort();
        else primaryStream.close();
      }
    } catch (error) {
      switchToFallback(error instanceof Error ? error.message : 'primary_open_failed');
    }

    return {
      write(pcm: Buffer): void {
        if (closedByCaller) return;
        active?.write(pcm);
      },
      close(): void {
        if (closedByCaller) return;
        closedByCaller = true;
        active?.close();
      },
      abort(): void {
        if (closedByCaller) return;
        closedByCaller = true;
        if (active?.abort) active.abort();
        else active?.close();
      },
    };
  }

  async shutdown(): Promise<void> {
    await Promise.all([
      this.opts.primary.shutdown?.(),
      this.opts.fallback.shutdown?.(),
    ]);
  }
}
