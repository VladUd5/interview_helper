/** Process-local transport counters, deliberately free of meeting/provider credentials and content. */
export interface SpeechConnectionMetrics {
  provider: 'deepgram' | 'nexara' | 'fake';
  active: number;
  opened: number;
  closed: number;
  failed: number;
  audioBytesSent: number;
}

export interface SpeechConnectionRecorder {
  opened(): void;
  audioSent(bytes: number): void;
  finish(failed: boolean): void;
}

export interface SpeechConnectionsRecorder {
  read(): SpeechConnectionMetrics;
  connection(): SpeechConnectionRecorder;
}

export function createSpeechConnections(provider: SpeechConnectionMetrics['provider']): SpeechConnectionsRecorder {
  const counts: SpeechConnectionMetrics = { provider, active: 0, opened: 0, closed: 0, failed: 0, audioBytesSent: 0 };
  return {
    read: () => ({ ...counts }),
    connection() {
      let opened = false;
      let finished = false;
      return {
        opened() {
          if (provider === 'fake' || opened || finished) return;
          opened = true;
          counts.opened++;
          counts.active++;
        },
        audioSent(bytes) {
          // A successful send callback may arrive after intentional close; those bytes still went out.
          if (opened && Number.isSafeInteger(bytes) && bytes > 0) counts.audioBytesSent += bytes;
        },
        finish(failed) {
          if (provider === 'fake' || finished) return;
          finished = true;
          if (opened) { counts.active--; counts.closed++; }
          if (failed) counts.failed++;
        },
      };
    },
  };
}
