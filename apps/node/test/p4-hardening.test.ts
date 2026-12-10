import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Snapshot, TextChoice, TextModel } from '@ia/shared';
import type { Verifier } from '../src/compat/auth.js';
import { setErrorLogger, toGrpcError } from '../src/compat/errors.js';
import { answerHandlers } from '../src/compat/handlers/answer.js';
import { audioHandlers } from '../src/compat/handlers/audio.js';
import type { MeetingEngine } from '../src/engine/engine.js';
import { generate } from '../src/engine/generation.js';
import { CheckGate } from '../src/engine/prep.js';
import { buildRequest } from '../src/engine/prompt.js';
import { OpenAiText } from '../src/providers/text-openai.js';
import type { TextEvent, TextProvider } from '../src/providers/text.js';

const okVerifier: Verifier = {
  verify: async () => ({ userId: 'u1', email: 'u1@example.test', role: 'user' }),
  start: async () => {},
  stop: async () => {},
  reset: () => {},
};

function makeMetadata(): grpc.Metadata {
  const md = new grpc.Metadata();
  md.set('authorization', 'Bearer test-token');
  return md;
}

describe('Phase P4 hardening', () => {
  it('CheckGate.start unblocks waiters when call() rejects', async () => {
    const gate = new CheckGate();
    let settled = 0;
    gate.start(
      'is this a question?',
      async () => { throw new Error('classifier boom'); },
      () => { throw new Error('onResult must not run on rejection'); },
      () => { settled++; },
    );
    expect(gate.pendingFor('is this a question?')).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(settled).toBe(1);
    expect(gate.pendingFor('is this a question?')).toBe(false);
  });

  it('toGrpcError logs only errName/errCode without stack or secret message', () => {
    const records: Record<string, unknown>[] = [];
    const fakeLogger = {
      warn: (obj: Record<string, unknown>) => { records.push(obj); },
    } as unknown as pino.Logger;
    setErrorLogger(fakeLogger);
    try {
      const secretErr = Object.assign(new TypeError('Bearer SUPER_SECRET_TOKEN in prompt'), { code: 'E_CUSTOM' });
      const grpcErr = toGrpcError(secretErr);
      expect(grpcErr.code).toBe(grpc.status.INTERNAL);
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual({ errName: 'TypeError', errCode: 'E_CUSTOM' });
      expect(JSON.stringify(records[0])).not.toContain('SUPER_SECRET_TOKEN');
      expect(records[0]).not.toHaveProperty('stack');
    } finally {
      setErrorLogger(pino({ level: 'silent' }));
    }
  });

  it('compat streamAudio pauses during attachLane and rejects oversized chunks before attach', async () => {
    const attachLane = vi.fn();
    const handlers = audioHandlers({ attachLane } as unknown as MeetingEngine, okVerifier);
    const call = Object.assign(new EventEmitter(), {
      metadata: makeMetadata(),
      cancelled: false,
      paused: false,
      pause() { this.paused = true; },
      resume() { this.paused = false; },
      write: vi.fn(() => true),
      end: vi.fn(),
    });
    const errors: grpc.ServiceError[] = [];
    call.on('error', (e: grpc.ServiceError) => errors.push(e));

    (handlers.streamAudio as any)(call);
    await new Promise((r) => setTimeout(r, 10));

    // Oversized chunk (> 1 MiB) is rejected BEFORE attachLane is called
    call.emit('data', {
      sessionId: 'm1',
      data: Buffer.alloc(1_048_577, 1),
      format: 'pcm',
      isLast: false,
      speaker: 'interviewer',
    });
    expect(attachLane).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe(grpc.status.INVALID_ARGUMENT);
  });

  it('compat streamAudio pauses readable while attachLane is pending and resumes after', async () => {
    let resolveAttach!: (h: { audio: (b: Buffer) => void; close: () => void }) => void;
    const attachLane = vi.fn(() => new Promise<any>((r) => { resolveAttach = r; }));
    const handlers = audioHandlers({ attachLane } as unknown as MeetingEngine, okVerifier);
    const call = Object.assign(new EventEmitter(), {
      metadata: makeMetadata(),
      cancelled: false,
      paused: false,
      pause() { this.paused = true; },
      resume() { this.paused = false; },
      write: vi.fn(() => true),
      end: vi.fn(),
    });

    (handlers.streamAudio as any)(call);
    await new Promise((r) => setTimeout(r, 10));

    call.emit('data', { sessionId: 'm1', data: Buffer.from([1, 2, 3, 4]), format: 'pcm', isLast: false, speaker: 'user' });
    expect(call.paused).toBe(true);
    expect(attachLane).toHaveBeenCalledTimes(1);

    const received: Buffer[] = [];
    resolveAttach({ audio: (b) => received.push(b), close: () => {} });
    await new Promise((r) => setTimeout(r, 10));

    expect(call.paused).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]!.length).toBe(4);
  });

  it('compat answerHandlers enforces text limit, magic bytes, and passes bounded reader options', async () => {
    const ask = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() { yield 'ok'; },
      close: () => {},
    }));
    const handlers = answerHandlers({ ask } as unknown as MeetingEngine, okVerifier);

    const runCall = async (method: string, request: Record<string, unknown>) => {
      const call = Object.assign(new EventEmitter(), {
        metadata: makeMetadata(),
        request,
        cancelled: false,
        writableEnded: false,
        write: vi.fn(() => true),
        end: vi.fn(function (this: any) { this.writableEnded = true; }),
      });
      const errors: grpc.ServiceError[] = [];
      call.on('error', (e: grpc.ServiceError) => errors.push(e));
      (handlers[method] as any)(call);
      await new Promise((r) => setTimeout(r, 15));
      return { call, errors };
    };

    // Text > 4000 chars rejected before engine.ask
    const tooLong = await runCall('sendManualMessage', { sessionId: 'm1', text: 'a'.repeat(4001) });
    expect(tooLong.errors[0]?.code).toBe(grpc.status.INVALID_ARGUMENT);
    expect(ask).not.toHaveBeenCalled();

    // Bogus PNG bytes rejected before engine.ask
    const badImg = await runCall('sendImage', { sessionId: 'm1', imageData: Buffer.from('not-a-png-at-all'), imageFormat: 'png' });
    expect(badImg.errors[0]?.code).toBe(grpc.status.INVALID_ARGUMENT);
    expect(ask).not.toHaveBeenCalled();

    // Valid request passes maxBufferedBytes to engine.ask
    const ok = await runCall('sendManualMessage', { sessionId: 'm1', text: 'valid question' });
    expect(ok.errors).toHaveLength(0);
    expect(ask).toHaveBeenCalledTimes(1);
    expect((ask.mock.calls[0] as any)[0].reader?.maxBufferedBytes).toBe(256 * 1024);
  });

  it('buildRequest truncates oversized question in qaSection', () => {
    const snapshot = {
      language: 'ru',
      context: { text: 'ctx', terms: [] },
    } as unknown as Snapshot;
    const req = buildRequest({
      kind: 'manual',
      snapshot,
      transcript: [],
      qa: [{ question: 'Q'.repeat(3000), answer: 'A' }],
      question: 'short',
      images: [],
      prompts: { base: 'b', auto: 'a', manual: 'm', screenshot: 's', short: 'sh', classifier: 'c' },
      config: { transcriptChars: 1000, qaPairs: 3, qaAnswerChars: 200, desktopDocumentChars: 1000 } as any,
    });
    const textPart = req.messages[0]!.parts[0] as { type: 'text'; text: string };
    expect(textPart.text).toContain(`${'Q'.repeat(1000)}…`);
    expect(textPart.text).not.toContain('Q'.repeat(1001));
  });

  it('sequential() times out slow primary on firstTokenDeadlineMs and falls back', async () => {
    const model = (key: string, name: string, deadline: number): TextModel => ({
      key, provider: 'p', model: name, reasoning: 'off', firstTokenDeadlineMs: deadline,
    });
    const choice: TextChoice = {
      primary: model('k1', 'hang', 40),
      fallbacks: [model('k2', 'fast', 500), model('k3', 'backup', 500)],
    };
    const provider: TextProvider = {
      async *stream(req): AsyncGenerator<TextEvent> {
        if (req.model === 'hang') {
          await new Promise<void>((_, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        }
        yield { type: 'delta', text: 'fallback ok' };
      },
    };
    const deltas: string[] = [];
    const res = await generate({
      choice,
      body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => provider,
      signal: new AbortController().signal,
      raceOnDeadline: false,
      hooks: { onRequest: () => {}, onFirst: () => {}, onDelta: (t) => deltas.push(t) },
    });
    expect(res.outcome).toBe('done');
    expect(res.fallbackIndex).toBe(1);
    expect(deltas.join('')).toBe('fallback ok');
  });

  it('OpenAiText.stream() exits cleanly after [DONE] even when server does not close socket, and aborts on post-first-token idle stall', async () => {
    let mode: 'hang-after-done' | 'stall-mid-stream' = 'hang-after-done';
    const openResponses: import('node:http').ServerResponse[] = [];
    const server: Server = createServer((_req, res) => {
      openResponses.push(res);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
      if (mode === 'hang-after-done') {
        res.write('data: [DONE]\n\n');
        // intentionally keep socket open
      }
      // in stall-mid-stream mode, send nothing further
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const client = new OpenAiText({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test',
      log: pino({ level: 'silent' }),
      streamIdleMs: 80,
      maxStreamMs: 1_000,
      doneDrainMs: 50,
    });
    try {
      // 1. Exits cleanly after [DONE] within ~50ms even though server never calls res.end()
      mode = 'hang-after-done';
      const chunks: string[] = [];
      for await (const ev of client.stream({
        model: 'm1', reasoning: 'off', system: 's',
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        signal: new AbortController().signal,
      })) {
        if (ev.type === 'delta') chunks.push(ev.text);
      }
      expect(chunks).toEqual(['hello']);

      // 2. Aborts on post-first-token idle stall within ~80ms
      mode = 'stall-mid-stream';
      const stalled: string[] = [];
      await expect(async () => {
        for await (const ev of client.stream({
          model: 'm1', reasoning: 'off', system: 's',
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
          signal: new AbortController().signal,
        })) {
          if (ev.type === 'delta') stalled.push(ev.text);
        }
      }).rejects.toThrow();
      expect(stalled).toEqual(['hello']);
    } finally {
      for (const r of openResponses) r.destroy();
      await client.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
