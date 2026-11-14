import type { Lane } from '@ia/shared';
import { connect } from './raw.js';

export interface AudioPair { onTranscript(cb: (t: any) => void): void; write(lane: Lane, pcm: Buffer): void; end(): void }
export interface AnswerResult { text: string; firstChunkAt: number; endedAt: number; error: string | null }

const CHUNK_BYTES = 3200; // 100 ms of 16 kHz mono 16-bit
const CHUNK_MS = 100;
const SPEAKER: Record<Lane, string> = { me: 'user', them: 'interviewer' };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function unary(client: any, method: string, request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    client[method](request, (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res)));
  });
}

/** Behaves like the real client; protocol code and gRPC come from the client's own bundle. */
export class TestClient {
  private conn: { client: any; close(): void };
  private readonly conns: { close(): void }[] = [];
  private readonly open: any[] = [];
  private readonly addr: string;
  private readonly secure: boolean;

  constructor(a: { addr: string; secure?: boolean }) {
    this.addr = a.addr;
    this.secure = a.secure ?? false;
    this.conn = this.connect();
  }

  private connect(token?: string): { client: any; close(): void } {
    const c = connect(this.addr, { ...(token ? { token } : {}), secure: this.secure });
    this.conns.push(c);
    return c;
  }

  async login(email: string, code: string): Promise<void> {
    await unary(this.conn.client, 'startEmailLogin', { email, timezone: '' });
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
    const listeners: ((t: any) => void)[] = [];
    const chunk = (lane: Lane, data: Buffer) =>
      ({ sessionId, data, format: 'pcm', isLast: false, speaker: SPEAKER[lane], ragEnabled: false });
    const stream = (lane: Lane): any => {
      let st = streams.get(lane);
      if (!st) {
        st = this.conn.client.streamAudio();
        st.on('error', () => undefined);
        st.on('data', (t: unknown) => { for (const cb of listeners) cb(t); });
        streams.set(lane, st);
        this.open.push(st);
        st.write(chunk(lane, Buffer.alloc(0)));
      }
      return st;
    };
    return {
      onTranscript: (cb) => { listeners.push(cb); },
      write: (lane, pcm) => { stream(lane).write(chunk(lane, pcm)); },
      end: () => { for (const st of streams.values()) st.end(); },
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
    for (const st of this.open) st.cancel?.();
    for (const c of this.conns) c.close();
  }

  private manual(sessionId: string, text: string): any {
    const st = this.conn.client.sendManualMessage({ sessionId, text, ragEnabled: false });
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
