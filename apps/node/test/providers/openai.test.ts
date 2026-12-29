import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { OpenAiText, reasoningParam } from '../../src/providers/text-openai.js';
import { createProviders } from '../../src/providers/registry.js';
import type { TextEvent, TextProvider, TextRequest } from '../../src/providers/text.js';
import { findMissing } from '../../src/scripts/check-catalog.js';
import { Meeting } from '../../src/engine/meeting.js';
import { EMPTY_PROMPTS } from '../../src/engine/deps.js';
import { loadEngineConfig } from '../../src/config.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import type { CoreApi, Snapshot, TextModel } from '@ia/shared';

type Mode = { kind: 'chunks'; chunks: string[]; destroy: boolean; noDone: boolean } | { kind: 'status'; code: number } | { kind: 'hang' };

class Aggregator {
  server = http.createServer((req, res) => this.handle(req, res));
  sockets = new Set<Socket>();
  connections = 0;
  lastBody: unknown = null;
  lastHeaders: http.IncomingHttpHeaders = {};
  lastUrl = '';
  listBytes = 0;
  mode: Mode = { kind: 'chunks', chunks: ['[DONE]'], destroy: false, noDone: false };
  private waiters: (() => void)[] = [];
  private pending = 0;
  private closedWaiters: ((v: boolean) => void)[] = [];
  private closedFlag = false;
  constructor() {
    this.server.on('connection', (s) => { this.connections++; this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }
  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }
  reply(chunks: string[], o: { destroy?: boolean; noDone?: boolean } = {}): void { this.mode = { kind: 'chunks', chunks, destroy: o.destroy ?? false, noDone: o.noDone ?? false }; }
  status(code: number): void { this.mode = code === 200 ? { kind: 'chunks', chunks: ['[DONE]'], destroy: false, noDone: false } : { kind: 'status', code }; }
  replyThenDestroy(chunks: string[]): void { this.reply(chunks, { destroy: true }); }
  hang(): void { this.mode = { kind: 'hang' }; }
  nextRequest(): Promise<void> { return new Promise((r) => { if (this.pending > 0) { this.pending--; r(); } else this.waiters.push(r); }); }
  closedByClient(): Promise<boolean> { return this.closedFlag ? Promise.resolve(true) : new Promise((r) => this.closedWaiters.push(r)); }
  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.lastUrl = `${req.method} ${req.url}`;
    this.lastHeaders = req.headers;
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => parts.push(d));
    req.on('end', () => {
      if (parts.length) this.lastBody = JSON.parse(Buffer.concat(parts).toString());
      const w = this.waiters.shift();
      if (w) w(); else this.pending++;
      const m = this.mode;
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(this.listBytes ? JSON.stringify({ data: [{ id: 'x'.repeat(this.listBytes) }] }) : '{"data":[]}'); return; }
      if (m.kind === 'status') { res.writeHead(m.code, { 'content-type': 'application/json' }); res.end('{"error":{"message":"secret-body"}}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (m.kind === 'hang') {
        res.write(': OPENROUTER PROCESSING\n\n');
        res.on('close', () => { this.closedFlag = true; for (const c of this.closedWaiters.splice(0)) c(true); });
        return;
      }
      res.write(': OPENROUTER PROCESSING\n\n');
      for (const c of m.chunks) res.write(c === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${c}\n\n`);
      if (m.destroy) { setTimeout(() => res.socket?.destroy(), 30); return; }
      res.end();
    });
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

const collect = async (it: AsyncIterable<TextEvent>): Promise<TextEvent[]> => { const out: TextEvent[] = []; for await (const e of it) out.push(e); return out; };
const req = (o: Partial<TextRequest>): TextRequest => ({
  model: 'vendor/m', reasoning: 'off', system: 'S', messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  signal: new AbortController().signal, ...o,
});

describe('OpenAiText', () => {
  let server: Aggregator; let provider: OpenAiText; let base: string;
  beforeEach(async () => {
    server = new Aggregator(); base = await server.listen();
    provider = new OpenAiText({ baseUrl: base, apiKey: 'test-key', log: pino({ level: 'silent' }) });
  });
  afterEach(async () => { await provider.close(); await server.close(); });

  it('тело запроса: system, текст, картинка, рассуждения, лимит', async () => {
    await collect(provider.stream(req({ model: 'vendor/m', reasoning: 'off', system: 'S', maxTokens: 120,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'T' }, { type: 'image', mime: 'image/jpeg', data: Buffer.from([255, 216]) }] }] })));
    expect(server.lastUrl).toBe('POST /v1/chat/completions');
    expect(server.lastBody).toEqual({ model: 'vendor/m', stream: true, stream_options: { include_usage: true }, max_tokens: 120,
      reasoning: { effort: 'none' },
      messages: [{ role: 'system', content: 'S' },
        { role: 'user', content: [{ type: 'text', text: 'T' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9g=' } }] }] });
    expect(server.lastHeaders.authorization).toBe('Bearer test-key');
  });
  it('уровни рассуждений и отсутствие лимита', async () => {
    expect(reasoningParam('off')).toEqual({ reasoning: { effort: 'none' } });
    expect(reasoningParam('low')).toEqual({ reasoning: { effort: 'low' } });
    expect(reasoningParam('high')).toEqual({ reasoning: { effort: 'high' } });
    await collect(provider.stream(req({ reasoning: 'medium' })));
    expect(server.lastBody).not.toHaveProperty('max_tokens');
    expect(server.lastBody).toHaveProperty('reasoning', { effort: 'medium' });
  });
  it('автоматический fallback с effort=none (400) на effort=low с кэшированием модели', async () => {
    const seenEfforts: string[] = [];
    const custom = http.createServer((rq, rs) => {
      const chunks: Buffer[] = [];
      rq.on('data', (d: Buffer) => chunks.push(d));
      rq.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { reasoning?: { effort?: string } };
        const effort = parsed.reasoning?.effort ?? '';
        seenEfforts.push(effort);
        if (effort === 'none') {
          rs.writeHead(400, { 'content-type': 'application/json' });
          rs.end('{"error":{"message":"effort none unsupported"}}');
          return;
        }
        rs.writeHead(200, { 'content-type': 'text/event-stream' });
        rs.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
        rs.write('data: [DONE]\n\n');
        rs.end();
      });
    });
    await new Promise<void>((r) => custom.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(custom.address() as AddressInfo).port}/v1`;
    const p = new OpenAiText({ baseUrl: url, apiKey: 'k', log: pino({ level: 'silent' }) });
    try {
      const first = await collect(p.stream(req({ model: 'openai/gpt-oss-120b', reasoning: 'off' })));
      expect(first).toEqual([{ type: 'delta', text: 'OK' }]);
      expect(seenEfforts).toEqual(['none', 'low']);
      const second = await collect(p.stream(req({ model: 'openai/gpt-oss-120b', reasoning: 'off' })));
      expect(second).toEqual([{ type: 'delta', text: 'OK' }]);
      expect(seenEfforts).toEqual(['none', 'low', 'low']);
    } finally {
      await p.close();
      await new Promise<void>((r) => custom.close(() => r()));
    }
  });
  it('поток: фрагменты и расход', async () => {
    server.reply(['{"choices":[{"delta":{"content":"При"}}]}', '{"choices":[{"delta":{"content":""}}]}', '{"choices":[{"delta":{"content":"вет"}}]}',
      '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}', '[DONE]']);
    expect(await collect(provider.stream(req({})))).toEqual([{ type: 'delta', text: 'При' }, { type: 'delta', text: 'вет' }, { type: 'usage', in: 10, out: 2 }]);
  });
  it('статус 500 — ошибка до первых слов, тело не попадает в сообщение; обрыв сокета — ошибка после части текста', async () => {
    server.status(500);
    const err = await collect(provider.stream(req({}))).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/500/);
    expect((err as Error).message).not.toMatch(/secret-body|test-key/);
    server.status(200); server.replyThenDestroy(['{"choices":[{"delta":{"content":"нач"}}]}']);
    const got: TextEvent[] = [];
    await expect((async () => { for await (const e of provider.stream(req({}))) got.push(e); })()).rejects.toThrow();
    expect(got).toEqual([{ type: 'delta', text: 'нач' }]);
  });
  it('поток закончился без [DONE] после части текста — ошибка', async () => {
    server.reply(['{"choices":[{"delta":{"content":"нач"}}]}'], { noDone: true });
    const got: TextEvent[] = [];
    await expect((async () => { for await (const e of provider.stream(req({}))) got.push(e); })()).rejects.toThrow(/DONE|ended/);
    expect(got).toEqual([{ type: 'delta', text: 'нач' }]);
  });
  it('поток закончился [DONE] без содержимого — пустой поток без ошибки', async () => {
    server.reply(['[DONE]']);
    expect(await collect(provider.stream(req({})))).toEqual([]);
  });
  it('ошибка внутри потока (поле error) — исключение', async () => {
    server.reply(['{"choices":[{"delta":{"content":"а"}}]}', '{"error":{"code":502,"message":"Provider disconnected"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}']);
    await expect(collect(provider.stream(req({})))).rejects.toThrow(/502/);
  });
  it('отмена закрывает запрос на стороне сервера', async () => {
    server.hang(); const ac = new AbortController(); const p = collect(provider.stream(req({ signal: ac.signal }))).catch(() => {});
    await server.nextRequest(); ac.abort(); await p; expect(await server.closedByClient()).toBe(true);
  });
  it('уже отменённый сигнал — запрос не уходит', async () => {
    const ac = new AbortController(); ac.abort();
    await expect(collect(provider.stream(req({ signal: ac.signal })))).rejects.toThrow();
    expect(server.connections).toBe(0);
  });
  it('второй запрос идёт по тому же соединению', async () => {
    await collect(provider.stream(req({}))); await new Promise((r) => setTimeout(r, 20)); await collect(provider.stream(req({}))); expect(server.connections).toBe(1);
  });
  it('warm читает список целиком — большой список не рвёт соединение', async () => {
    server.listBytes = 400_000;
    await provider.warm(); await new Promise((r) => setTimeout(r, 20));
    await collect(provider.stream(req({})));
    expect(server.connections).toBe(1);
  });
  it('warm открывает соединение запросом списка моделей и не бросает', async () => {
    await provider.warm();
    expect(server.lastUrl).toBe('GET /v1/models');
    expect(server.connections).toBe(1);
    const dead = new OpenAiText({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', log: pino({ level: 'silent' }) });
    await expect(dead.warm()).resolves.toBeUndefined();
    await dead.close();
  });
  it('transportProbe использует заданный probePath и переиспользует keep-alive соединение', async () => {
    const custom = new OpenAiText({ baseUrl: base, apiKey: 'test-key', log: pino({ level: 'silent' }), probePath: '/key' });
    try {
      const probe = await custom.transportProbe();
      expect(server.lastUrl).toBe('GET /v1/key');
      expect(typeof probe.rttMs).toBe('number');
      expect(probe.rttMs).toBeGreaterThanOrEqual(0);
      await new Promise((r) => setTimeout(r, 20));
      await collect(custom.stream(req({})));
      expect(server.connections).toBe(1);
    } finally {
      await custom.close();
    }
  });
});

describe('createProviders text', () => {
  it('нет переменных провайдера — ошибка с названием переменной', () => {
    expect(() => createProviders({}).text('openrouter')).toThrow(/PROVIDER_OPENROUTER_URL/);
    expect(() => createProviders({ PROVIDER_OPENROUTER_URL: 'http://x/v1' }).text('openrouter')).toThrow(/PROVIDER_OPENROUTER_KEY/);
  });
  it('провайдер создаётся один раз на имя', () => {
    const p = createProviders({ PROVIDER_OPEN_ROUTER_URL: 'http://x/v1', PROVIDER_OPEN_ROUTER_KEY: 'k' });
    const provider = p.text('open-router');
    expect(typeof provider.stream).toBe('function');
    expect(typeof provider.warm).toBe('function');
    expect(p.text('open-router')).toBe(provider);
    expect(p.text('fake')).not.toBe(provider);
  });
});

describe('check-catalog', () => {
  let server: Aggregator;
  afterEach(async () => { await server.close(); });
  it('печатает отсутствующие модели списка, речь не проверяет', async () => {
    server = new Aggregator();
    const base = await server.listen();
    const list = { data: [{ id: 'a/one' }] };
    const f = (async () => new Response(JSON.stringify(list))) as unknown as typeof fetch;
    const file = path.resolve(__dirname, '../../../../config/catalog.yaml');
    const missing = await findMissing(file, { PROVIDER_OPENROUTER_URL: base }, f);
    expect(missing).toContain('openrouter/openai/gpt-6-luna');
    expect(missing.some((m) => m.includes('nova-3'))).toBe(false);
    await expect(findMissing(file, {}, f)).rejects.toThrow(/PROVIDER_OPENROUTER_URL/);
  });
});

describe('прогрев при создании встречи', () => {
  const model = (key: string, provider: string): TextModel => ({ key, provider, model: key, reasoning: 'off', firstTokenDeadlineMs: 1000 });
  it('вызывает warm у провайдеров своих моделей, отказ не выходит наружу', async () => {
    const warmed: string[] = [];
    const providers: Record<string, TextProvider> = {
      a: { stream: async function* () {}, warm: () => { warmed.push('a'); return Promise.reject(new Error('down')); } },
      b: { stream: async function* () {}, warm: () => { warmed.push('b'); return Promise.resolve(); } },
      c: { stream: async function* () {} },
      other: { stream: async function* () {}, warm: () => { warmed.push('other'); return Promise.resolve(); } },
    };
    const unhandled: unknown[] = [];
    const on = (e: unknown): void => { unhandled.push(e); };
    process.on('unhandledRejection', on);
    const snapshot = {
      meetingId: 'm', userId: 'u', language: 'ru', context: { text: '', terms: [] },
      models: { speech: { key: 's', provider: 'fake', model: 'm' }, text: { primary: model('p', 'a'), fallbacks: [model('f1', 'b'), model('f2', 'c')] },
        vision: { primary: model('v', 'other'), fallbacks: [] }, fast: model('x', 'other') },
      settings: { dualAnswer: false },
    } as unknown as Snapshot;
    const m = new Meeting({ snapshot, autoAnswer: false, deps: {
      core: {} as CoreApi, speech: new FakeSpeech([]), text: (n) => providers[n]!, sink: { push: () => {} },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
    } });
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', on);
    m.close();
    expect(warmed.sort()).toEqual(['a', 'b', 'other']);
    expect(unhandled).toEqual([]);
  });
  it('нет переменной провайдера — warn называет переменную, значения ключей не попадают в журнал', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'warn' }, { write: (l: string) => { lines.push(l); } });
    const providers = createProviders({ PROVIDER_OPENROUTER_URL: 'http://127.0.0.1:1/v1', OTHER_SECRET: 'sk-secret-value' });
    const snapshot = {
      meetingId: 'm', userId: 'u', language: 'ru', context: { text: '', terms: [] },
      models: { speech: { key: 's', provider: 'fake', model: 'm' }, text: { primary: model('p', 'openrouter'), fallbacks: [model('f', 'openrouter')] },
        vision: { primary: model('v', 'openrouter'), fallbacks: [] }, fast: model('x', 'openrouter') },
      settings: { dualAnswer: false },
    } as unknown as Snapshot;
    const m = new Meeting({ snapshot, autoAnswer: false, deps: {
      core: {} as CoreApi, speech: new FakeSpeech([]), text: providers.text, sink: { push: () => {} },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log,
    } });
    m.close();
    const warns = lines.filter((l) => l.includes('PROVIDER_OPENROUTER_KEY'));
    expect(warns).toHaveLength(1);
    expect(lines.join('')).not.toContain('sk-secret-value');
  });
});
