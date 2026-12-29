import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import pino from 'pino';
import { DEFAULT_OPENROUTER_STT_MODEL, OpenRouterSpeech, encodePcm16Wav } from '../src/providers/speech-openrouter.js';
import { FallbackSpeechProvider } from '../src/providers/speech-fallback.js';
import { NexaraSpeech } from '../src/providers/speech-nexara.js';
import type { SpeechSignal, SpeechStream } from '../src/providers/speech.js';

function makeTonePcm(durationMs: number, amplitude = 5000): Buffer {
  const sampleCount = Math.round((16_000 * durationMs) / 1000);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * amplitude);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeSilencePcm(durationMs: number): Buffer {
  const sampleCount = Math.round((16_000 * durationMs) / 1000);
  return Buffer.alloc(sampleCount * 2, 0);
}

describe('OpenRouterSpeech & FallbackSpeechProvider', () => {
  let server: WebSocketServer | undefined;
  const activeStreams: SpeechStream[] = [];

  async function setupWs(
    onConnection?: (ws: WebSocket, req: IncomingMessage) => void,
    verifyClient?: (info: { origin: string; secure: boolean; req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => void,
  ): Promise<string> {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', ...(verifyClient ? { verifyClient } : {}) });
    server.on('connection', (ws, req) => onConnection?.(ws, req));
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/transcribe`;
  }

  afterEach(async () => {
    for (const s of activeStreams.splice(0)) s.close();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('encodes valid 16kHz mono PCM WAV headers', () => {
    const pcm = makeTonePcm(100);
    const wav = encodePcm16Wav(pcm);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.length);
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.length).toBe(44 + pcm.length);
  });

  it('segments speech via VAD, sends base64 WAV input_audio to OpenRouter, emits transcript + turn_end, and closes cleanly', async () => {
    const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url, auth: headers.get('authorization'), body });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Привет, это тест OpenRouter STT.' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenRouterSpeech({
      baseUrl: 'https://openrouter.test/api/v1',
      apiKey: 'or-test-key',
      log: pino({ level: 'silent' }),
      fetchImpl,
      silenceFlushMs: 80,
      minSegmentMs: 200,
      maxSegmentMs: 3000,
      rmsThreshold: 300,
    });

    const signals: SpeechSignal[] = [];
    const stream = provider.open({
      lane: 'them',
      model: 'ignored',
      language: 'ru',
      terms: [],
      onSignal: (s) => signals.push(s),
    });
    activeStreams.push(stream);

    expect(signals[0]).toEqual({ kind: 'status', state: 'connected' });

    // Send 400ms of speech followed by 100ms of silence to trigger flush
    stream.write(makeTonePcm(400));
    stream.write(makeSilencePcm(100));

    await vi.waitFor(() => {
      expect(signals.some((s) => s.kind === 'turn_end')).toBe(true);
    }, { timeout: 2000 });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://openrouter.test/api/v1/chat/completions');
    expect(requests[0]!.auth).toBe('Bearer or-test-key');
    expect(requests[0]!.body.model).toBe(DEFAULT_OPENROUTER_STT_MODEL);
    expect(requests[0]!.body.reasoning).toEqual({ effort: 'none' });

    const messages = requests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    const userContent = messages[1]!.content as Array<{ type: string; input_audio?: { data: string; format: string } }>;
    const audioPart = userContent.find((p) => p.type === 'input_audio');
    expect(audioPart?.input_audio?.format).toBe('wav');
    const decodedWav = Buffer.from(audioPart!.input_audio!.data, 'base64');
    expect(decodedWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(decodedWav.subarray(8, 12).toString('ascii')).toBe('WAVE');

    expect(signals).toContainEqual(expect.objectContaining({
      kind: 'transcript',
      text: 'Привет, это тест OpenRouter STT.',
    }));
    expect(signals).toContainEqual(expect.objectContaining({
      kind: 'turn_end',
      text: 'Привет, это тест OpenRouter STT.',
    }));

    stream.close();
    expect(signals.some((s) => s.kind === 'closed')).toBe(true);
    await provider.shutdown();
  });

  it('uses primary (Nexara) normally without calling OpenRouter fallback', async () => {
    const url = await setupWs((ws) => {
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 100 }));
          ws.close(1000);
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    const openRouterFetch = vi.fn();
    const nexara = new NexaraSpeech({
      apiKeys: ['nx-healthy-primary'],
      url,
      log: pino({ level: 'silent' }),
    });
    const openRouter = new OpenRouterSpeech({
      baseUrl: 'https://openrouter.test/api/v1',
      apiKey: 'or-fallback-key',
      log: pino({ level: 'silent' }),
      fetchImpl: openRouterFetch as unknown as typeof fetch,
      silenceFlushMs: 50,
      minSegmentMs: 100,
    });
    const fallbackProvider = new FallbackSpeechProvider({
      primary: nexara,
      fallback: openRouter,
      log: pino({ level: 'silent' }),
      fallbackName: 'openrouter',
    });

    const signals: SpeechSignal[] = [];
    const stream = fallbackProvider.open({
      lane: 'me',
      model: 'nexara-realtime',
      language: 'ru',
      terms: [],
      onSignal: (s) => signals.push(s),
    });
    activeStreams.push(stream);

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true));
    stream.write(makeTonePcm(200));
    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true));

    expect(openRouterFetch).not.toHaveBeenCalled();
    expect(fallbackProvider.keyPoolSummary()?.activatedKeys).toBe(1);
    await fallbackProvider.shutdown();
  });

  it('seamlessly switches to OpenRouter when all Nexara keys are exhausted (HTTP 402) and transcribes subsequent audio', async () => {
    const url = await setupWs(undefined, (_info, cb) => cb(false, 402));

    const openRouterFetch = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'Транскрипт через OpenRouter fallback' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const nexara = new NexaraSpeech({
      apiKeys: ['nx-only-key'],
      url,
      log: pino({ level: 'silent' }),
    });
    const openRouter = new OpenRouterSpeech({
      baseUrl: 'https://openrouter.test/api/v1',
      apiKey: 'or-fallback-key',
      log: pino({ level: 'silent' }),
      fetchImpl: openRouterFetch,
      silenceFlushMs: 60,
      minSegmentMs: 150,
    });
    const fallbackProvider = new FallbackSpeechProvider({
      primary: nexara,
      fallback: openRouter,
      log: pino({ level: 'silent' }),
      fallbackName: 'openrouter',
    });

    const signals: SpeechSignal[] = [];
    const stream = fallbackProvider.open({
      lane: 'them',
      model: 'nexara-realtime',
      language: 'ru',
      terms: [],
      onSignal: (s) => signals.push(s),
    });
    activeStreams.push(stream);

    // Wait for seamless failover: connecting -> reconnecting -> connected (never unavailable!)
    await vi.waitFor(() => {
      const states = signals.filter((s) => s.kind === 'status').map((s) => s.kind === 'status' ? s.state : '');
      expect(states).toEqual(['connecting', 'reconnecting', 'connected']);
    }, { timeout: 3000 });
    expect(signals.some((s) => s.kind === 'status' && s.state === 'unavailable')).toBe(false);
    expect(signals.some((s) => s.kind === 'closed')).toBe(false);

    // Send audio -> handled by OpenRouter fallback
    stream.write(makeTonePcm(300));
    stream.write(makeSilencePcm(80));
    await vi.waitFor(() => {
      expect(signals).toContainEqual(expect.objectContaining({
        kind: 'turn_end',
        text: 'Транскрипт через OpenRouter fallback',
      }));
    }, { timeout: 2000 });

    stream.close();
    expect(signals.some((s) => s.kind === 'closed')).toBe(true);

    // Next open() when Nexara already has 0 live keys opens OpenRouter directly
    expect(nexara.canOpenLanes(1)).toBe(false);
    expect(fallbackProvider.canOpenLanes(2)).toBe(true);
    const signals2: SpeechSignal[] = [];
    const stream2 = fallbackProvider.open({
      lane: 'me',
      model: 'nexara-realtime',
      language: 'ru',
      terms: [],
      onSignal: (s) => signals2.push(s),
    });
    activeStreams.push(stream2);
    expect(signals2).toEqual([{ kind: 'status', state: 'connected' }]);
    stream2.close();

    await fallbackProvider.shutdown();
  });

  it('preserves fallback stream when primary emits synchronous unavailable inside open() (empty Nexara key pool)', async () => {
    const openRouterFetch = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'Аудио после синхронного fallback' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const nexara = new NexaraSpeech({
      log: pino({ level: 'silent' }),
    });
    const openRouter = new OpenRouterSpeech({
      baseUrl: 'https://openrouter.test/api/v1',
      apiKey: 'or-fallback-key',
      log: pino({ level: 'silent' }),
      fetchImpl: openRouterFetch,
      silenceFlushMs: 60,
      minSegmentMs: 150,
    });
    const fallbackProvider = new FallbackSpeechProvider({
      primary: nexara,
      fallback: openRouter,
      log: pino({ level: 'silent' }),
      fallbackName: 'openrouter',
    });

    const signals: SpeechSignal[] = [];
    const stream = fallbackProvider.open({
      lane: 'me',
      model: 'nexara-realtime',
      language: 'ru',
      terms: [],
      onSignal: (s) => signals.push(s),
    });
    activeStreams.push(stream);

    // Synchronous unavailable was intercepted and switched to OpenRouter without overwriting active stream
    expect(signals).toEqual([
      { kind: 'status', state: 'reconnecting' },
      { kind: 'status', state: 'connected' },
    ]);

    stream.write(makeTonePcm(300));
    stream.write(makeSilencePcm(80));
    await vi.waitFor(() => {
      expect(signals).toContainEqual(expect.objectContaining({
        kind: 'turn_end',
        text: 'Аудио после синхронного fallback',
      }));
    }, { timeout: 2000 });
    expect(openRouterFetch).toHaveBeenCalledTimes(1);

    stream.close();
    expect(signals.some((s) => s.kind === 'closed')).toBe(true);
    await fallbackProvider.shutdown();
  });
});
