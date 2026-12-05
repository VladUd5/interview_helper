import type { Lane } from '@ia/shared';
import { connect } from './raw.js';

export interface AudioPair {
  readonly disconnected: boolean;
  onTranscript(cb: (t: any) => void): void;
  write(lane: Lane, pcm: Buffer): void;
  flush(): Promise<void>;
  end(): void;
  finish(): Promise<void>;
}
export interface AnswerResult { text: string; firstChunkAt: number; endedAt: number; error: string | null }

const CHUNK_BYTES = 3200; // 100 ms of 16 kHz mono 16-bit
const CHUNK_MS = 100;
const RPC_TIMEOUT_MS = 30_000;
const SPEAKER: Record<Lane, string> = { me: 'user', them: 'interviewer' };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits for all queued audio writes and aborts the streams if a transport callback stalls. */
export async function flushAudioWrites(writes: Promise<void>[], timeoutMs: number, cancel: () => void): Promise<void> {
  if (writes.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(writes).then(() => undefined),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => {
          cancel();
          reject(new Error('audio write flush timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function unary(client: any, method: string, request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    client[method](request, { deadline: Date.now() + RPC_TIMEOUT_MS }, (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res)));
  });
}

/** Behaves like the real client; protocol code and gRPC come from the client's own bundle. */
export class TestClient {
  private conn: { client: any; close(): void };
  private readonly conns: { close(): void }[] = [];
  private readonly open: any[] = [];
  private readonly addr: string;
  private readonly secure: boolean;
  private readonly caFile: string | undefined;
  private closed = false;

  constructor(a: { addr: string; secure?: boolean; caFile?: string }) {
    this.addr = a.addr;
    this.secure = a.secure ?? false;
    this.caFile = a.caFile;
    this.conn = this.connect();
  }

  private connect(token?: string): { client: any; close(): void } {
    const c = connect(this.addr, { ...(token ? { token } : {}), secure: this.secure, caFile: this.caFile });
    this.conns.push(c);
    return c;
  }

  async login(email: string, code: string): Promise<void> {
    await this.requestLoginCode(email);
    await this.confirmLogin(email, code);
  }

  async requestLoginCode(email: string): Promise<void> {
    await unary(this.conn.client, 'startEmailLogin', { email, timezone: '' });
  }

  async confirmLogin(email: string, code: string): Promise<void> {
    const r = await unary(this.conn.client, 'confirmEmailLogin', { email, code, timezone: '', referralCode: '' });
    this.conn = this.connect(r.token as string);
  }

  async createSession(title: string, autoAnswer: boolean): Promise<string> {
    const r = await unary(this.conn.client, 'createSession', { title, autoDetectionEnabled: autoAnswer, resumeSessionId: '' });
    return r.id as string;
  }

  /** One audio stream per lane, as the real client opens them. */
  openAudio(sessionId: string): AudioPair {
    const streams = new Map<Lane, any>();
    const statuses = new Map<any, number>();
    const errors = new Map<any, Error>();
    let ending = false;
    let disconnected = false;
    const broken = (): void => { if (!this.closed) disconnected = true; };
    const closedEarly = (): void => { if (!ending) broken(); };
    const listeners: ((t: any) => void)[] = [];
    const writes = new Set<Promise<void>>();
    const chunk = (lane: Lane, data: Buffer) =>
      ({ sessionId, data, format: 'pcm', isLast: false, speaker: SPEAKER[lane], ragEnabled: false });
    const stream = (lane: Lane): any => {
      let st = streams.get(lane);
      if (!st) {
        st = this.conn.client.streamAudio();
        st.on('error', (error: Error) => { errors.set(st, error); broken(); });
        st.on('end', closedEarly);
        st.on('close', closedEarly);
        st.on('status', (status: { code: number }) => { statuses.set(st, status.code); if (status.code !== 0) broken(); });
        st.on('data', (t: unknown) => { for (const cb of listeners) cb(t); });
        streams.set(lane, st);
        this.open.push(st);
        st.write(chunk(lane, Buffer.alloc(0)));
      }
      return st;
    };
    return {
      get disconnected() { return disconnected; },
      onTranscript: (cb) => { listeners.push(cb); },
      write: (lane, pcm) => {
        const st = stream(lane);
        const p = new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => { cleanup(); reject(error); };
          const cleanup = (): void => st.removeListener('error', onError);
          st.once('error', onError);
          st.write(chunk(lane, pcm), (error?: Error | null) => {
            cleanup();
            if (error) reject(error); else resolve();
          });
        });
        writes.add(p);
        void p.finally(() => writes.delete(p)).catch(() => undefined);
      },
      flush: async () => {
        while (writes.size) {
          const batch = [...writes];
          await flushAudioWrites(batch, RPC_TIMEOUT_MS, () => { for (const st of streams.values()) st.cancel(); });
        }
      },
      end: () => { ending = true; for (const st of streams.values()) st.end(); },
      finish: async () => {
        ending = true;
        const active = [...streams.values()];
        const aborts: (() => void)[] = [];
        const ended = active.map((st) => new Promise<void>((resolve, reject) => {
          if (errors.has(st)) { reject(errors.get(st)); return; }
          if (statuses.has(st)) {
            if (statuses.get(st) === 0) resolve(); else reject(new Error('audio stream disconnected'));
            return;
          }
          const timer = setTimeout(() => { st.cancel(); done(new Error('audio stream close timed out')); }, RPC_TIMEOUT_MS);
          const done = (error?: Error): void => {
            clearTimeout(timer);
            st.removeListener('status', onStatus);
            st.removeListener('error', onError);
            st.removeListener('close', onClose);
            if (error) reject(error); else resolve();
          };
          const onStatus = (status: { code: number }): void => done(status.code === 0 ? undefined : new Error('audio stream disconnected'));
          const onError = (error: Error): void => done(error);
          const onClose = (): void => done(new Error('audio stream disconnected'));
          aborts.push(() => done(new Error('audio stream finish aborted')));
          st.once('close', onClose);
          st.once('status', onStatus);
          st.once('error', onError);
        }));
        for (const st of active) st.end();
        try {
          await Promise.all(ended);
        } catch (error) {
          for (const abort of aborts) abort();
          for (const st of active) st.cancel();
          throw error;
        }
      },
    };
  }

  /** Sends the audio in 100 ms fragments at the speed of speech. */
  async play(audio: AudioPair, lane: Lane, pcm: Buffer): Promise<void> {
    for (let at = 0; at < pcm.length; at += CHUNK_BYTES) {
      audio.write(lane, pcm.subarray(at, at + CHUNK_BYTES));
      await sleep(CHUNK_MS);
    }
  }

  /** Like the real client on an announcement: two requests, the first is cut off; the result is the second one's. */
  async respondToTrigger(sessionId: string, detected: string, order: 'text-first' | 'empty-first' = 'text-first'): Promise<AnswerResult> {
    const first = this.manual(sessionId, order === 'text-first' ? detected : '');
    await sleep(100);
    first.cancel();
    return this.collect(this.manual(sessionId, order === 'text-first' ? '' : detected));
  }

  ask(sessionId: string, text: string): Promise<AnswerResult> {
    return this.collect(this.manual(sessionId, text));
  }

  async complete(): Promise<void> {
    await unary(this.conn.client, 'completeSession', {});
  }

  close(): void {
    this.closed = true;
    for (const st of this.open) st.cancel?.();
    for (const c of this.conns) c.close();
  }

  private manual(sessionId: string, text: string): any {
    const st = this.conn.client.sendManualMessage({ sessionId, text, ragEnabled: false }, { deadline: Date.now() + RPC_TIMEOUT_MS });
    st.on('error', () => undefined);
    return st;
  }

  private collect(st: any): Promise<AnswerResult> {
    return new Promise((resolve) => {
      let text = '';
      let firstChunkAt = 0;
      const done = (error: string | null): void => resolve({ text, firstChunkAt, endedAt: Date.now(), error });
      st.on('data', (m: { content?: string }) => {
        if (m.content) { firstChunkAt ||= Date.now(); text += m.content; }
      });
      st.on('end', () => done(null));
      st.on('error', (e: { message?: string }) => done(e.message ?? 'error'));
    });
  }
}
