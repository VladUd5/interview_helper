import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

  it('passes diarize=true when requested and extracts optional speaker labels from top-level or words', async () => {
    let observedUrl = '';
    const url = await setup((ws, request) => {
      observedUrl = request.url ?? '';
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 100 }));
          ws.close(1000);
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({ apiKey: 'local-contract-key', url, log: pino({ level: 'silent' }) });
    stream = provider.open({
      lane: 'me',
      model: 'nexara-realtime',
      language: 'ru',
      terms: [],
      diarize: true,
      onSignal: (s) => signals.push(s),
    });

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    expect(new URLSearchParams(observedUrl.split('?')[1]).get('diarize')).toBe('true');

    // Turn 0: speaker provided at top level (`speaker_id: 0`), turn.end inherits tracked speaker if omitted
    socket!.send(JSON.stringify({
      type: 'transcript',
      turn: 0,
      speaker_id: 0,
      text: 'Расскажите про опыт?',
      words: [{ start: 0, end: 500 }],
    }));
    socket!.send(JSON.stringify({
      type: 'turn.end',
      turn: 0,
      start: 0,
      end: 500,
      confidence: 0.94,
      text: 'Расскажите про опыт?',
    }));

    // Turn 1: speaker provided on words (`words[0].speaker = 'SPEAKER_01'`)
    socket!.send(JSON.stringify({
      type: 'turn.end',
      turn: 1,
      start: 600,
      end: 1400,
      confidence: 0.9,
      text: 'Я разрабатывал распределённые сервисы.',
      words: [
        { start: 600, end: 950, speaker: 'SPEAKER_01' },
        { start: 960, end: 1400, speaker: 'SPEAKER_01' },
      ],
    }));

    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));

    expect(signals).toContainEqual({
      kind: 'transcript',
      text: 'Расскажите про опыт?',
      startSec: 0,
      endSec: 0.5,
      speaker: '0',
    });
    expect(signals).toContainEqual({
      kind: 'turn_end',
      text: 'Расскажите про опыт?',
      startSec: 0,
      endSec: 0.5,
      confidence: 0.94,
      turn: 0,
      speaker: '0',
    });
    expect(signals).toContainEqual({
      kind: 'turn_end',
      text: 'Я разрабатывал распределённые сервисы.',
      startSec: 0.6,
      endSec: 1.4,
      confidence: 0.9,
      turn: 1,
      speaker: 'SPEAKER_01',
    });
  });

  it('loads Nexara key pool from NEXARA_API_KEYS and NEXARA_API_KEYS_FILE via createProviders', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-registry-'));
    try {
      const keysFile = path.join(tmpDir, 'api_keys_nexara');
      fs.writeFileSync(keysFile, 'login:test@example.com\napi:nx-file-a\napi:nx-file-b\n', 'utf8');
      const fromFile = createProviders({
        SPEECH_PROVIDER: 'nexara',
        NEXARA_API_KEYS_FILE: keysFile,
        NEXARA_MAX_STREAMS: '4',
      }).speech as NexaraSpeech;
      expect(fromFile.capacity).toEqual({ active: 0, max: 8, available: 8 });
      expect(fromFile.canOpenLanes(8)).toBe(true);
      expect(fromFile.canOpenLanes(9)).toBe(false);

      const fromEnv = createProviders({
        SPEECH_PROVIDER: 'nexara',
        NEXARA_API_KEYS: 'nx-env-1, nx-env-2;nx-env-3',
        NEXARA_MAX_STREAMS: '2',
      }).speech as NexaraSpeech;
      expect(fromEnv.capacity).toEqual({ active: 0, max: 6, available: 6 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails over transparently on HTTP 401/402 handshake rejection without closing the stream or leaking secrets', async () => {
    const authHeaders: string[] = [];
    const url = await setup(
      (ws, req) => {
        authHeaders.push(req.headers.authorization ?? '');
        ws.on('message', (data, isBinary) => {
          if (!isBinary && data.toString().includes('input_audio.end')) {
            ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 80 }));
            ws.close(1000);
          }
        });
        ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
      },
      (info, callback) => {
        const auth = info.req.headers.authorization ?? '';
        if (auth === 'Bearer nx-dead-key-secret') {
          authHeaders.push(auth);
          callback(false, 402);
          return;
        }
        callback(true);
      },
    );

    const logWarnings: unknown[] = [];
    const log = {
      warn: vi.fn((...args: unknown[]) => logWarnings.push(args)),
    } as unknown as pino.Logger;
    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({
      apiKeys: ['nx-dead-key-secret', 'nx-good-key-secret'],
      url,
      maxStreams: 2,
      log,
    });
    stream = provider.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true), { timeout: 3000 });
    expect(authHeaders).toEqual(['Bearer nx-dead-key-secret', 'Bearer nx-good-key-secret']);
    expect(signals.filter((s) => s.kind === 'status').map((s) => s.kind === 'status' ? s.state : '')).toEqual([
      'connecting',
      'reconnecting',
      'connected',
    ]);
    // Dead key removed from max capacity; only good key remains (1 active, 1 available)
    expect(provider.capacity).toEqual({ active: 1, max: 2, available: 1 });
    expect(JSON.stringify(logWarnings)).not.toContain('nx-dead-key-secret');
    expect(JSON.stringify(logWarnings)).not.toContain('nx-good-key-secret');

    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));
  });

  it('fails over on WS close 4402 (insufficient_balance) and 4010 (concurrent_session_limit)', async () => {
    const authHeaders: string[] = [];
    const url = await setup((ws, req) => {
      const auth = req.headers.authorization ?? '';
      authHeaders.push(auth);
      if (auth === 'Bearer nx-empty-balance') {
        ws.close(4402, 'insufficient_balance');
        return;
      }
      if (auth === 'Bearer nx-busy-key') {
        ws.close(4010, 'concurrent_session_limit');
        return;
      }
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 0 }));
          ws.close(1000);
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({
      apiKeys: ['nx-empty-balance', 'nx-busy-key', 'nx-healthy-key'],
      url,
      maxStreams: 2,
      keyCooldownMs: 60_000,
      log: pino({ level: 'silent' }),
    });
    stream = provider.open({ lane: 'them', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true), { timeout: 3000 });
    expect(authHeaders).toEqual(['Bearer nx-empty-balance', 'Bearer nx-busy-key', 'Bearer nx-healthy-key']);
    // nx-empty-balance is dead (excluded from max), nx-busy-key is in cooldown (in max, 0 available), nx-healthy-key has 1 active / 1 available
    expect(provider.capacity).toEqual({ active: 1, max: 4, available: 1 });

    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));
  });

  it('fails over on JSON error events (insufficient_balance) and closes unavailable when all keys are exhausted', async () => {
    const authHeaders: string[] = [];
    const url = await setup((ws, req) => {
      authHeaders.push(req.headers.authorization ?? '');
      ws.send(JSON.stringify({ type: 'error', code: 'insufficient_balance' }));
    });

    const signals: SpeechSignal[] = [];
    const provider = new NexaraSpeech({
      apiKeys: ['nx-k1', 'nx-k2'],
      url,
      maxStreams: 2,
      log: pino({ level: 'silent' }),
    });
    stream = provider.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true), { timeout: 3000 });
    expect(authHeaders).toEqual(['Bearer nx-k1', 'Bearer nx-k2']);
    expect(signals.filter((s) => s.kind === 'status').map((s) => s.kind === 'status' ? s.state : '')).toEqual([
      'connecting',
      'reconnecting',
      'unavailable',
    ]);
    expect(provider.capacity).toEqual({ active: 0, max: 0, available: 0 });
  });

  it('distributes openPair lanes across multiple keys in the pool', async () => {
    const authHeaders: string[] = [];
    const url = await setup((ws, req) => {
      authHeaders.push(req.headers.authorization ?? '');
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 0 }));
          ws.close(1000);
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    const provider = new NexaraSpeech({
      apiKeys: ['nx-pool-1', 'nx-pool-2'],
      url,
      maxStreams: 1,
      log: pino({ level: 'silent' }),
    });
    expect(provider.canOpenLanes(2)).toBe(true);
    const [s1, s2] = provider.openPair(
      { lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: () => undefined },
      { lane: 'them', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: () => undefined },
    );
    extraStreams.push(s1, s2);
    await vi.waitFor(() => expect(authHeaders).toHaveLength(2), { timeout: 3000 });
    expect(new Set(authHeaders)).toEqual(new Set(['Bearer nx-pool-1', 'Bearer nx-pool-2']));
    expect(provider.capacity).toEqual({ active: 2, max: 2, available: 0 });
  });

  it('records billedMs and byte-based fallback usage into NexaraKeyPool summary', async () => {
    let connectionCount = 0;
    const url = await setup((ws) => {
      connectionCount++;
      const current = connectionCount;
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          if (current === 1) {
            // Session 1 reports explicit billed_ms (60 seconds = 1.0 min)
            ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 60_000 }));
            ws.close(1000);
          } else {
            // Session 2 closes abruptly without session.ended -> fallback to sent bytes
            ws.terminate();
          }
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    const provider = new NexaraSpeech({
      apiKeys: ['nx-usage-key'],
      url,
      defaultBudgetMinutes: 100,
      maxReconnects: 0,
      log: pino({ level: 'silent' }),
    });

    // Session 1: explicit billed_ms = 60_000 (1 min)
    const signals1: SpeechSignal[] = [];
    const s1 = provider.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (s) => signals1.push(s) });
    await vi.waitFor(() => expect(signals1.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    s1.write(Buffer.alloc(2560, 1));
    s1.close();
    await vi.waitFor(() => expect(signals1.some((s) => s.kind === 'closed')).toBe(true));
    expect(provider.keyPoolSummary()).toMatchObject({
      activatedKeys: 1,
      totalRemainingMinutes: 99,
      activatedRemainingMinutes: 99,
    });
    expect(provider.keyPoolSummary().keys[0]?.usedMinutes).toBe(1);

    // Session 2: no session.ended -> fallback to sent bytes (32000 * 60 = 1_920_000 bytes -> 60s -> 1.0 min, use 6s = 192_000 bytes = 0.1 min)
    const signals2: SpeechSignal[] = [];
    const s2 = provider.open({ lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal: (s) => signals2.push(s) });
    await vi.waitFor(() => expect(signals2.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    s2.write(Buffer.alloc(32_000 * 6, 2)); // 6 seconds = 0.1 min
    s2.close();
    await vi.waitFor(() => expect(signals2.some((s) => s.kind === 'closed')).toBe(true));
    expect(provider.keyPoolSummary().keys[0]?.usedMinutes).toBe(1.1);
    expect(provider.keyPoolSummary().totalRemainingMinutes).toBe(98.9);

    await provider.shutdown();
  });
});
