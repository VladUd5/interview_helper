import * as grpc from '@grpc/grpc-js';

export const AudioTrack = { MICROPHONE: 1, SYSTEM: 2 } as const;
export type AudioTrack = typeof AudioTrack[keyof typeof AudioTrack];
export interface AudioUtterance { id: string; track: AudioTrack; text: string; startMs: number; endMs: number }
export type AudioRequest = { open: { meetingId: string; track: AudioTrack; expectedEpoch?: number; commandLease?: string } } | { pcm: Buffer };
export type AudioResponse = { event: 'ready'; ready: object } | { event: 'utterance'; utterance: AudioUtterance };
export type AudioWireStream = grpc.ClientDuplexStream<AudioRequest, AudioResponse>;
export const NATIVE_AUDIO_TIMEOUT_MS = 30_000;
const MAX_PCM_BYTES = 6_400;
const FILE_CHUNK_BYTES = 3_200; // 100 ms PCM S16LE, 16 kHz, mono.
export const LOSS_MESSAGE = 'Audio interrupted; some audio was not transmitted. Reconnect explicitly; unsent audio is not replayed.';
export function isNativeAudioLoss(error: unknown): boolean {
  return error instanceof Error && error.message === LOSS_MESSAGE;
}

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  // Lifecycle promises can fail before the caller starts waiting on them.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** One track, one bounded write in flight. No replay, hidden reconnect or meeting creation. */
export class NativeAudioStream {
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  private phase: 'opening' | 'ready' | 'finished' | 'lost' = 'opening';
  private readonly opened = deferred();
  private readonly completed = deferred();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopWrite: ((error: Error) => void) | undefined;
  private pending: Promise<void> | undefined;
  private openingWrite: Promise<void>;
  private finishing: Promise<void> | undefined;
  private ending = false;
  private halfClosed = false;

  constructor(
    private readonly stream: AudioWireStream,
    meetingId: string,
    private readonly track: AudioTrack,
    private readonly utterance: (message: AudioUtterance) => void,
    private readonly onClosed: () => void = () => undefined,
    private readonly signal?: AbortSignal,
    sessionScope?: { expectedEpoch: number; commandLease: string },
  ) {
    this.ready = this.opened.promise; this.done = this.completed.promise;
    stream.on('data', this.onData);
    // Guarded listener remains after cancellation for grpc's late CANCELLED event.
    stream.on('error', this.onError);
    stream.on('status', this.onStatus);
    stream.on('close', this.onClose);
    this.timer = setTimeout(() => this.fail(), NATIVE_AUDIO_TIMEOUT_MS);
    this.openingWrite = Promise.resolve();
    if (!meetingId.trim() || (track !== AudioTrack.MICROPHONE && track !== AudioTrack.SYSTEM) || signal?.aborted) {
      this.fail(); return;
    }
    signal?.addEventListener('abort', this.cancel, { once: true });
    this.openingWrite = this.writeFrame({ open: { meetingId, track, ...sessionScope } });
    void this.openingWrite.catch(() => this.fail());
  }

  get state(): 'opening' | 'ready' | 'finished' | 'lost' { return this.phase; }

  write(pcm: Buffer): Promise<void> {
    if (this.phase === 'lost' || this.phase === 'finished' || this.ending) return Promise.reject(new Error(LOSS_MESSAGE));
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > MAX_PCM_BYTES) return Promise.reject(new Error('Invalid PCM chunk.'));
    if (this.pending) { this.fail(); return Promise.reject(new Error(LOSS_MESSAGE)); }
    const bytes = Buffer.from(pcm);
    const writing = this.phase === 'ready'
      ? this.writeFrame({ pcm: bytes })
      : (async () => {
          await this.ready; await this.openingWrite;
          if (this.phase !== 'ready') throw new Error(LOSS_MESSAGE);
          await this.writeFrame({ pcm: bytes });
        })();
    this.pending = writing;
    void writing.then(() => { if (this.pending === writing) this.pending = undefined; }, () => { if (this.pending === writing) this.pending = undefined; });
    return writing;
  }

  /** Half-close is only transport completion, not an acknowledgement of speech recognition. */
  finish(): Promise<void> {
    if (this.finishing) return this.finishing;
    if (this.phase === 'lost' || this.phase === 'finished') return this.done;
    this.ending = true;
    this.finishing = (async () => {
      await this.ready; await this.openingWrite; await this.pending;
      if (this.phase !== 'ready') return this.done;
      this.timer = setTimeout(() => this.fail(), NATIVE_AUDIO_TIMEOUT_MS);
      this.halfClosed = true;
      try { this.stream.end(); } catch { this.fail(); }
      return this.done;
    })();
    return this.finishing;
  }

  cancel = (): void => { this.fail(); };

  private onData = (message: AudioResponse): void => {
    if (this.phase === 'lost' || this.phase === 'finished') return;
    if (message.event === 'ready' && this.phase === 'opening') {
      clearTimeout(this.timer); this.timer = undefined;
      this.phase = 'ready'; this.opened.resolve(); return;
    }
    if (message.event === 'utterance' && this.phase === 'ready' && message.utterance.track === this.track) {
      try { this.utterance(message.utterance); } catch { this.fail(); }
      return;
    }
    this.fail();
  };
  private onError = (): void => { this.fail(); };
  private onClose = (): void => { this.fail(); };
  private onStatus = (status: grpc.StatusObject): void => {
    if (status.code !== grpc.status.OK || !this.halfClosed) { this.fail(); return; }
    if (this.phase === 'lost' || this.phase === 'finished') return;
    this.phase = 'finished'; this.cleanup(); this.completed.resolve();
  };

  private fail(): void {
    if (this.phase === 'lost' || this.phase === 'finished') return;
    this.phase = 'lost';
    const error = new Error(LOSS_MESSAGE);
    this.stopWrite?.(error);
    this.cleanup(); this.opened.reject(error); this.completed.reject(error);
    this.stream.cancel();
  }
  private cleanup(): void {
    clearTimeout(this.timer); this.timer = undefined;
    this.signal?.removeEventListener('abort', this.cancel);
    this.stream.removeListener('data', this.onData);
    this.stream.removeListener('status', this.onStatus);
    this.stream.removeListener('close', this.onClose);
    this.onClosed();
  }

  private writeFrame(frame: AudioRequest): Promise<void> {
    return new Promise((resolve, reject) => {
      let callbackDone = false, drained = false, returned = false, settled = false;
      const finish = (error?: Error): void => {
        if (settled || (!error && !(returned && callbackDone && drained))) return;
        settled = true; clearTimeout(timer);
        this.stream.removeListener('drain', onDrain);
        this.stopWrite = undefined;
        if (error) reject(error); else resolve();
      };
      const onDrain = (): void => { drained = true; finish(); };
      const timer = setTimeout(() => this.fail(), NATIVE_AUDIO_TIMEOUT_MS);
      this.stopWrite = (error) => finish(error);
      this.stream.on('drain', onDrain);
      try {
        const writable = this.stream.write(frame, (error?: Error | null) => {
          if (error) { this.fail(); return; }
          callbackDone = true; finish();
        });
        drained ||= writable; returned = true; finish();
      } catch { this.fail(); }
    });
  }
}

/** A file source waits; callers must not enqueue another write while this is running. */
export async function playNativePcm(audio: NativeAudioStream, pcm: Buffer): Promise<void> {
  if (pcm.length % 2) throw new Error('Invalid PCM chunk.');
  for (let at = 0; at < pcm.length; at += FILE_CHUNK_BYTES) await audio.write(pcm.subarray(at, at + FILE_CHUNK_BYTES));
}
