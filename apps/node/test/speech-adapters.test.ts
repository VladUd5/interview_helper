import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import pino from 'pino';
import { NexaraSpeech } from '../src/providers/speech-nexara.js';
import { createSpeechConnections } from '../src/providers/speech-connections.js';
import { createProviders } from '../src/providers/registry.js';
import type { SpeechSignal, SpeechStream } from '../src/providers/speech.js';

describe('Nexara realtime speech adapter', () => {
  let server: WebSocketServer;
  let socket: WebSocket | undefined;
  let stream: SpeechStream | undefined;
  const extraStreams: SpeechStream[] = [];

  async function setup(
    onConnection?: (ws: WebSocket, request: IncomingMessage) => void,
    verifyClient?: (info: { origin: string; secure: boolean; req: IncomingMessage }, callback: (accepted: boolean, code?: number) => void) => void,
  ): Promise<string> {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', ...(verifyClient ? { verifyClient } : {}) });
    server.on('connection', (ws, request) => { socket = ws; onConnection?.(ws, request); });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/transcribe`;
  }

  afterEach(async () => {
    stream?.close();
    stream = undefined;
    for (const active of extraStreams.splice(0)) active.close();
    socket?.terminate();
    socket = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('routes Nexara from server environment, reports missing key safely, and rejects alternate delay', () => {
    const withoutKey = createProviders({ SPEECH_PROVIDER: 'nexara' });
    const onSignal = vi.fn();
    const stream = withoutKey.speech.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal });
    stream.write(Buffer.alloc(2560));
    stream.close();
    expect(withoutKey.speech.authoritativeTurns).toBe(true);
    expect(onSignal.mock.calls).toEqual([[{ kind: 'status', state: 'unavailable' }]]);
    expect(() => createProviders({ SPEECH_PROVIDER: 'nexara', NEXARA_API_KEY: 'x', NEXARA_DELAY_MS: '240' })).toThrow(/fixed/);
    expect(() => createProviders({ SPEECH_PROVIDER: 'nexara', NEXARA_API_KEY: 'x', NEXARA_MAX_STREAMS: '9' })).toThrow(/NEXARA_MAX_STREAMS/);
    expect(() => createProviders({ SPEECH_PROVIDER: 'fake', NODE_ENV: 'production' })).toThrow(/not allowed in production/);
    expect(createProviders({ SPEECH_PROVIDER: 'nexara', NEXARA_API_KEY: 'x', NEXARA_DELAY_MS: '80' }).speech).toBeInstanceOf(NexaraSpeech);
  });

  it('reserves a bounded number of simultaneous lane streams and releases slots on close', async () => {
    const url = await setup();
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, maxStreams: 2, log: pino({ level: 'silent' }) });
    const open = (): SpeechStream => provider.open({ lane: 'me', model: 'ignored', language: 'ru', terms: [], onSignal: () => undefined });
    const first = open(), second = open();
    extraStreams.push(first, second);
    expect(open).toThrow(/capacity/);
    first.close();
    const third = open();
    extraStreams.push(third);
    second.close(); third.close();
  });

  it('times out the provider if upgrade succeeds without session.created', async () => {
    const url = await setup();
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, handshakeTimeoutMs: 500,
      maxReconnects: 0, log: pino({ level: 'silent' }) });
    const signals: SpeechSignal[] = [];
    stream = provider.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (signal) => signals.push(signal) });
    await vi.waitFor(() => expect(signals.find((signal) => signal.kind === 'closed'))
      .toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining('readiness') }) }), { timeout: 2500 });
    expect(signals).toContainEqual({ kind: 'status', state: 'unavailable', lostAudioBytes: 0 });
  });

  it('shutdown drains active sessions and resolves only after session.ended', async () => {
    const controls: string[] = [];
    const url = await setup((ws) => {
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          controls.push(data.toString());
          if (data.toString().includes('input_audio.end')) {
            ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 0 }));
            ws.close(1000);
          }
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });
    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, log: pino({ level: 'silent' }) });
    provider.open({ lane: 'them', model: 'ignored', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    await provider.shutdown();
    expect(controls).toContain('{"type":"input_audio.end"}');
    expect(signals.find((s) => s.kind === 'closed')).toMatchObject({ kind: 'closed', billedMs: 0 });
  });

  it('measures provider transport RTT using a control ping on the existing paused session', async () => {
    let controlPings = 0;
    const url = await setup((ws) => {
      ws.on('ping', () => { controlPings++; });
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) ws.send(JSON.stringify({ type: 'session.ended' }));
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });
    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, log: pino({ level: 'silent' }) });
    stream = provider.open({ lane: 'me', model: 'ignored', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    const internal = stream as unknown as { lastAudioAt: number; sendKeepalive(): void };
    internal.lastAudioAt = Date.now() - 11_000;
    internal.sendKeepalive();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected' && typeof s.rttMs === 'number')).toBe(true));
    expect(controlPings).toBe(1);
    await provider.shutdown();
  });

  it('sends only 80ms mono PCM protocol, waits for session.created, and maps immutable text + final turn once', async () => {
    const observed: { url?: string; auth?: string; frames: Buffer[]; controls: string[] } = { frames: [], controls: [] };
    const url = await setup((ws, request) => {
      observed.url = request.url ?? '';
      observed.auth = request.headers.authorization;
      ws.on('message', (data, isBinary) => {
        if (isBinary) observed.frames.push(Buffer.from(data as Buffer));
        else {
          const control = data.toString();
          observed.controls.push(control);
          if (control.includes('input_audio.end')) {
            const finalTurn = JSON.stringify({ type: 'turn.end', turn: 0, start: 10, end: 210, confidence: 0.91, text: 'hello world', words: [{ text: 'hello', start: 10, end: 90 }, { text: 'world', start: 130, end: 210 }] });
            ws.send(finalTurn);
            ws.send(finalTurn);
            ws.send(JSON.stringify({ type: 'session.ended', text: 'hello world', billed_ms: 160 }));
            ws.close(1000);
          }
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });
    const signals: SpeechSignal[] = [];
    const metrics = createSpeechConnections('nexara');
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, log: pino({ level: 'silent' }), connections: metrics });
    stream = provider.open({ lane: 'me', model: 'ignored-profile-model', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });
    stream.write(Buffer.alloc(5120, 7));
    await vi.waitFor(() => expect(socket).toBeDefined());
    await vi.waitFor(() => expect(metrics.read().audioBytesSent).toBe(5120));
    socket!.send(JSON.stringify({ type: 'speech.started', turn: 0, start: 0 }));
    socket!.send(JSON.stringify({ type: 'transcript', turn: 0, text: ' hello', words: [{ text: 'hello', start: 10, end: 90 }] }));
    socket!.send(JSON.stringify({ type: 'speech.ended', turn: 0, end: 90 }));
    socket!.send(JSON.stringify({ type: 'speech.started', turn: 0, start: 120 }));
    socket!.send(JSON.stringify({ type: 'transcript', turn: 0, text: ' world', words: [{ text: 'world', start: 130, end: 210 }] }));
    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));

    expect(new URLSearchParams(observed.url?.split('?')[1])).toEqual(new URLSearchParams({
      encoding: 'pcm_s16le', sample_rate: '16000', channels: '1', diarize: 'false', turn_detection: 'smart', delay_ms: '80',
    }));
    expect(observed.auth).toBe('Bearer local-contract-key');
    expect(observed.frames).toEqual([Buffer.alloc(2560, 7), Buffer.alloc(2560, 7)]);
    expect(observed.controls).toContain('{"type":"input_audio.end"}');
    expect(signals).toContainEqual({ kind: 'transcript', text: ' hello', startSec: 0.01, endSec: 0.09, firstWordMs: expect.any(Number) });
    expect(signals).toContainEqual({ kind: 'speech_ended', endSec: 0.09, turn: 0 });
    expect(signals).toContainEqual({ kind: 'speech_resumed', turn: 0, startSec: 0.12 });
    expect(signals).toContainEqual({ kind: 'transcript', text: ' world', startSec: 0.13, endSec: 0.21 });
    expect(signals).toContainEqual({ kind: 'turn_end', text: 'hello world', startSec: 0.01, endSec: 0.21, confidence: 0.91, turn: 0 });
    expect(signals.filter((s) => s.kind === 'turn_end')).toHaveLength(1);
    expect(signals.find((s) => s.kind === 'closed')).toMatchObject({ kind: 'closed', billedMs: 160 });
    expect(metrics.read()).toMatchObject({ provider: 'nexara', opened: 1, closed: 1, failed: 0, audioBytesSent: 5120 });
  });

  it('recovers transient service restarts with a fresh session and never replays sent audio', async () => {
    const sockets: WebSocket[] = [];
    const resumedFrames: Buffer[] = [];
    const url = await setup((ws) => {
      sockets.push(ws);
      if (sockets.length === 1) {
        ws.on('message', (data, isBinary) => { if (isBinary) ws.close(1012, 'service restart'); });
      } else {
        ws.on('message', (data, isBinary) => {
          if (isBinary) resumedFrames.push(Buffer.from(data as Buffer));
          else if (data.toString().includes('input_audio.end')) ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 80 }));
        });
      }
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });
    const signals: SpeechSignal[] = [];
    stream = new NexaraSpeech({ apiKey: 'local-contract-key', url, maxReconnects: 1, log: pino({ level: 'silent' }) })
      .open({ lane: 'me', model: 'ignored', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });
    await vi.waitFor(() => expect(signals.filter((s) => s.kind === 'status' && s.state === 'connected')).toHaveLength(1));
    stream.write(Buffer.alloc(2560, 1));
    await vi.waitFor(() => expect(sockets[0]?.readyState).not.toBe(WebSocket.OPEN));
    await vi.waitFor(() => expect(signals.filter((s) => s.kind === 'status' && s.state === 'connected')).toHaveLength(2), { timeout: 3000 });
    expect(signals.some((s) => s.kind === 'status' && s.state === 'reconnecting' && (s.lostAudioBytes ?? 0) >= 2560)).toBe(true);
    stream.write(Buffer.alloc(2560, 2));
    await vi.waitFor(() => expect(resumedFrames).toEqual([Buffer.alloc(2560, 2)]));
    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));
  });

  it('fails closed if the server acknowledges a non-80ms profile', async () => {
    const url = await setup((ws) => ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 240 })));
    const signals: SpeechSignal[] = [];
    stream = new NexaraSpeech({ apiKey: 'local-contract-key', url, log: pino({ level: 'silent' }) })
      .open({ lane: 'them', model: 'ignored', language: 'en', terms: [], onSignal: (s) => signals.push(s) });
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));
    expect(signals.find((s) => s.kind === 'closed')).toMatchObject({ kind: 'closed', error: expect.any(Error) });
  });

  it('does not retry an HTTP 401 handshake rejection', async () => {
    let attempts = 0;
    const url = await setup(undefined, (_info, callback) => { attempts++; callback(false, 401); });
    const signals: SpeechSignal[] = [];
    stream = new NexaraSpeech({ apiKey: 'invalid-local-test-key', url, log: pino({ level: 'silent' }) })
      .open({ lane: 'me', model: 'ignored', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));
    expect(attempts).toBe(1);
    expect(signals.filter((s) => s.kind === 'status').map((s) => s.kind === 'status' ? s.state : '')).toEqual(['connecting', 'unavailable']);
  });
});
