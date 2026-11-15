import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import pino from 'pino';
import { DeepgramSpeech } from '../../src/providers/speech-deepgram.js';
import type { SpeechSignal } from '../../src/providers/speech.js';
import { AudioLane } from '../../src/engine/lane.js';
import { loadEngineConfig } from '../../src/config.js';

const realSetTimeout = setTimeout;

interface Conn {
  req: IncomingMessage; ws: WebSocket;
  send(m: unknown): void; terminate(): void; texts(): string[]; nextBinary(): Promise<Buffer>;
}

class StubServer {
  wss: WebSocketServer;
  private delay = 0;
  private reject = 0;
  private waiting: ((c: Conn) => void)[] = [];
  private ready: Conn[] = [];
  private sockets = new Set<WebSocket>();
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_i, cb) => { realSetTimeout(() => { if (this.reject) cb(false, this.reject, 'Unauthorized'); else cb(true); }, this.delay); } });
    this.wss.on('connection', (ws, req) => {
      this.sockets.add(ws);
      const text: string[] = []; const bins: Buffer[] = []; const binWaiters: ((b: Buffer) => void)[] = [];
      ws.on('message', (d, isBinary) => {
        if (!isBinary) { text.push(d.toString()); return; }
        const b = d as Buffer;
        const w = binWaiters.shift();
        if (w) w(b); else bins.push(b);
      });
      const c: Conn = {
        req, ws,
        send: (m) => ws.send(JSON.stringify(m)),
        terminate: () => ws.terminate(),
        texts: () => text,
        nextBinary: () => new Promise((r) => { const b = bins.shift(); if (b) r(b); else binWaiters.push(r); }),
      };
      const w = this.waiting.shift();
      if (w) w(c); else this.ready.push(c);
    });
  }
  listening(): Promise<void> { return new Promise((r) => this.wss.once('listening', () => r())); }
  get url(): string { return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/v1/listen`; }
  delayAccept(ms: number): void { this.delay = ms; }
  rejectUpgrade(status: number): void { this.reject = status; }
  nextConnection(): Promise<Conn> {
    const c = this.ready.shift();
    return c ? Promise.resolve(c) : new Promise((r) => this.waiting.push(r));
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

const results = (o: { is_final: boolean; speech_final?: boolean; transcript: string; confidence?: number; words?: { start: number; end: number }[] }) => ({
  type: 'Results', is_final: o.is_final, speech_final: o.speech_final ?? false,
  channel: { alternatives: [{ transcript: o.transcript, confidence: o.confidence ?? 0, words: o.words ?? [] }] },
});
const settle = (): Promise<void> => new Promise((r) => realSetTimeout(r, 50));

describe('DeepgramSpeech', () => {
  let server: StubServer;
  let signals: SpeechSignal[];
  const streams: { close(): void }[] = [];

  async function setup(): Promise<void> { server = new StubServer(); await server.listening(); signals = []; }
  function open(o: { model?: string; terms?: string[] }) {
    const mine = signals;
    const p = new DeepgramSpeech({ apiKey: 'test-key', url: server.url, config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }) });
    const s = p.open({ lane: 'me', model: o.model ?? 'nova-3', language: 'multi', terms: o.terms ?? [], onSignal: (x) => mine.push(x) });
    streams.push(s);
    return s;
  }
  afterEach(async () => {
    vi.useRealTimers();
    for (const s of streams.splice(0)) s.close();
    await server.close();
  });

  it('строка запроса и заголовок', async () => {
    await setup();
    open({ model: 'nova-3', terms: ['goroutine', 'Kafka'] });
    const req = (await server.nextConnection()).req;
    const q = new URL(req.url!, 'ws://x').searchParams;
    expect(Object.fromEntries([...q].filter(([k]) => k !== 'keyterm'))).toEqual({ model: 'nova-3', language: 'multi', encoding: 'linear16',
      sample_rate: '16000', channels: '1', interim_results: 'true', endpointing: '200', utterance_end_ms: '1000',
      smart_format: 'true', punctuate: 'true', vad_events: 'true' });
    expect(q.getAll('keyterm')).toEqual(['goroutine', 'Kafka']);
    expect(req.headers.authorization).toBe('Token test-key');
  });

  it('язык ответа ru не меняет язык распознавания — на проводе multi', async () => {
    await setup();
    const provider = new DeepgramSpeech({ apiKey: 'test-key', url: server.url, config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }) });
    const lane = new AudioLane({
      lane: 'them', provider, model: { key: 'k', provider: 'deepgram', model: 'nova-3' }, language: 'ru', terms: [],
      config: loadEngineConfig({}), events: { draft: () => {}, pause: () => {}, utterance: () => {}, reconnect: () => {} },
    });
    streams.push({ close: () => lane.close() });
    const q = new URL((await server.nextConnection()).req.url!, 'ws://x').searchParams;
    expect(q.get('language')).toBe('multi');
  });

  it('сообщения провайдера превращаются в сигналы', async () => {
    await setup();
    open({}); const c = await server.nextConnection();
    c.send(results({ is_final: false, transcript: 'как' }));
    c.send(results({ is_final: true, speech_final: true, transcript: 'Как дела?', confidence: 0.9, words: [{ start: 1.2, end: 1.5 }, { start: 1.5, end: 2.0 }] }));
    c.send({ type: 'UtteranceEnd' }); await settle();
    expect(signals).toEqual([{ kind: 'draft', text: 'как' },
      { kind: 'piece', text: 'Как дела?', confidence: 0.9, startSec: 1.2, endSec: 2.0 }, { kind: 'pause' }, { kind: 'utterance_end' }]);
  });

  it('пустой окончательный результат с speech_final даёт только паузу', async () => {
    await setup();
    open({}); const c = await server.nextConnection();
    c.send(results({ is_final: true, speech_final: true, transcript: '' })); await settle();
    expect(signals).toEqual([{ kind: 'pause' }]);
  });

  it('UtteranceEnd с last_word_end -1 игнорируется', async () => {
    await setup();
    open({}); const c = await server.nextConnection();
    c.send({ type: 'UtteranceEnd', last_word_end: -1 }); c.send({ type: 'SpeechStarted' }); await settle();
    expect(signals).toEqual([]);
  });

  it('звук до открытия сокета не теряется', async () => {
    await setup();
    server.delayAccept(200); const s = open({}); s.write(Buffer.alloc(3200, 1)); const c = await server.nextConnection();
    expect((await c.nextBinary()).length).toBe(3200);
  });

  it('копится не больше 5 секунд звука до открытия', async () => {
    await setup();
    server.delayAccept(200); const s = open({});
    for (let i = 0; i < 7; i++) s.write(Buffer.alloc(32_000, 1));
    const c = await server.nextConnection();
    let total = 0;
    while (total < 160_000) total += (await c.nextBinary()).length;
    await settle();
    expect(total).toBe(160_000);
  });

  it('в тишине уходит KeepAlive, close шлёт CloseStream', async () => {
    await setup();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] }); const s = open({}); const c = await server.nextConnection();
    await vi.advanceTimersByTimeAsync(5100); expect(c.texts()).toContain('{"type":"KeepAlive"}');
    s.close(); vi.useRealTimers();
    await vi.waitFor(() => expect(signals.at(-1)).toEqual({ kind: 'closed' }), { timeout: 3000 });
    expect(c.texts().at(-1)).toBe('{"type":"CloseStream"}');
  });

  it('обрыв со стороны провайдера — closed с ошибкой', async () => {
    await setup();
    open({}); (await server.nextConnection()).terminate(); await settle();
    expect(signals.at(-1)).toMatchObject({ kind: 'closed', error: expect.any(Error) });
  });

  it('ключ не попадает в сообщение об ошибке', async () => {
    await setup();
    const url = server.url.replace(/:\d+/, ':1');
    const p = new DeepgramSpeech({ apiKey: 'test-key', url, config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }) });
    streams.push(p.open({ lane: 'me', model: 'nova-3', language: 'multi', terms: [], onSignal: (x) => signals.push(x) }));
    await settle(); await settle();
    const last = signals.at(-1) as { kind: string; error?: Error };
    expect(last.kind).toBe('closed');
    expect(last.error?.message).not.toContain('test-key');
  });

  it('сервер не принял соединение за время рукопожатия — closed с ошибкой', async () => {
    await setup();
    server.delayAccept(1_000);
    const p = new DeepgramSpeech({ apiKey: 'test-key', url: server.url, config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }), handshakeTimeoutMs: 30 });
    streams.push(p.open({ lane: 'me', model: 'nova-3', language: 'multi', terms: [], onSignal: (x) => signals.push(x) }));
    await settle(); await settle();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: 'closed', error: expect.any(Error) });
    expect((signals[0] as { error: Error }).error.message).not.toContain('test-key');
  });

  it('звук уходит, ответа нет 10 секунд — closed с ошибкой', async () => {
    await setup();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] });
    const s = open({}); const c = await server.nextConnection(); await settle();
    s.write(Buffer.alloc(3200, 1)); await c.nextBinary();
    await vi.advanceTimersByTimeAsync(9_000); expect(signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: 'closed', error: expect.any(Error) });
  });

  it('ответы приходят — watchdog молчит; после close он не срабатывает', async () => {
    await setup();
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] });
    const s = open({}); const c = await server.nextConnection(); await settle();
    for (let i = 0; i < 4; i++) {
      s.write(Buffer.alloc(3200, 1)); await c.nextBinary();
      await vi.advanceTimersByTimeAsync(4_000);
      c.send(results({ is_final: false, transcript: '' })); await settle();
    }
    expect(signals).toEqual([]);
    s.write(Buffer.alloc(3200, 1)); await c.nextBinary();
    s.close(); await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signals).toEqual([{ kind: 'closed' }]);
    expect(c.ws.readyState).toBe(3);
  });

  it('close во время подключения — один closed без ошибки', async () => {
    await setup();
    server.delayAccept(200);
    const s = open({}); s.close(); await settle(); await settle();
    expect(signals).toEqual([{ kind: 'closed' }]);
  });

  it('отказ сервера 401 — closed с ошибкой без ключа', async () => {
    await setup();
    server.rejectUpgrade(401);
    open({}); await settle(); await settle();
    const last = signals.at(-1) as { kind: string; error?: Error };
    expect(last.kind).toBe('closed');
    expect(last.error).toBeInstanceOf(Error);
    expect(last.error?.message).not.toContain('test-key');
  });
});
