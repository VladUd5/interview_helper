import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { newId } from '@ia/shared';
import { audioStream, call, collect, firstError, startNode } from '../harness.js';

const have = bundleAvailable();

/** Waits until the engine has attached `n` lanes through attachLane (the spy sees every call, so it is set once per engine). */
const spies = new WeakMap<object, ReturnType<typeof vi.spyOn>>();
async function attached(engine: any, n: number): Promise<void> {
  let spy = spies.get(engine);
  if (!spy) { spy = vi.spyOn(engine, 'attachLane'); spies.set(engine, spy); }
  await vi.waitFor(() => expect(spy!.mock.calls.length).toBeGreaterThanOrEqual(n));
  await Promise.all(spy.mock.results.map((r: { value: unknown }) => r.value));
}

describe.skipIf(!have)('session methods', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  let authed: any;
  let sessionId: string;
  beforeAll(async () => {
    node = await startNode();
    authed = (await node.login('user@mail.ru')).client;
    sessionId = (await call(authed, 'createSession', { title: 'Собес', autoDetectionEnabled: true, resumeSessionId: '' })).id;
  });
  afterAll(async () => { await node.stop(); });

  it('CreateSession возвращает активную встречу', async () => {
    const s = await call(authed, 'createSession', { title: 'Собес', autoDetectionEnabled: true, resumeSessionId: '' });
    expect(s.id).toMatch(/^[0-9a-f-]{36}$/); expect(s.status).toBe('active'); expect(s.autoDetectionEnabled).toBe(true);
    sessionId = s.id;
  });
  it('UpdateSessionSettings отвечает успехом, чужая встреча даёт код 9', async () => {
    expect(await call(authed, 'updateSessionSettings', { sessionId, autoDetectionEnabled: false })).toEqual({ success: true, message: '' });
    const e = await call(authed, 'updateSessionSettings', { sessionId: newId(), autoDetectionEnabled: false }).catch((x) => x);
    expect(e.code).toBe(9); expect(e.details).toBe('Session is not active');
  });
  it('звук в неизвестную встречу — код 9 с точным текстом', async () => {
    const e = await firstError(audioStream(authed, { sessionId: newId(), speaker: 'user', format: 'pcm' }));
    expect(e.code).toBe(9); expect(e.details).toBe('Session is not active');
  });
  it('формат не pcm и неизвестный говорящий — код 3', async () => {
    expect((await firstError(audioStream(authed, { sessionId, speaker: 'user', format: 'opus' }))).code).toBe(3);
    expect((await firstError(audioStream(authed, { sessionId, speaker: 'robot', format: 'pcm' }))).code).toBe(3);
  });
  it('поток звука живёт и закрывается по isLast без ошибки', async () => {
    const s = audioStream(authed, { sessionId, speaker: 'interviewer', format: 'pcm', data: Buffer.alloc(320) });
    s.write({ sessionId, data: Buffer.alloc(320), format: 'pcm', isLast: true, speaker: 'interviewer', ragEnabled: false });
    s.end();
    expect(await collect(s)).toEqual({ text: '', error: null });
  });
  it('после закрытия встречи звуковая дорожка заканчивается кодом 9', async () => {
    const s = audioStream(authed, { sessionId, speaker: 'system', format: 'pcm' });
    await attached(node.deps.engine, 1);
    await call(authed, 'completeSession', {});
    const e = await firstError(s);
    expect(e.code).toBe(9);
  });
  it('CompleteSession без встречи отвечает успехом', async () => {
    expect(await call(authed, 'completeSession', {})).toEqual({});
  });
  it('SendManualMessage отдаёт текст и закрывается без ошибки', async () => {
    const id = (await call(authed, 'createSession', { title: 'x', autoDetectionEnabled: true, resumeSessionId: '' })).id;
    expect(await collect(authed.sendManualMessage({ sessionId: id, text: '', ragEnabled: false })))
      .toEqual({ text: 'Собеседник пока ничего не спросил.', error: null });
  });
});

describe.skipIf(!have)('restart of the node', () => {
  it('открытый поток звука заканчивается кодом 14 при остановке движка, встреча в ядре остаётся', async () => {
    const node = await startNode();
    try {
      const { client } = await node.login('user@mail.ru');
      const id = (await call(client, 'createSession', { title: 'x', autoDetectionEnabled: true, resumeSessionId: '' })).id;
      const s = audioStream(client, { sessionId: id, speaker: 'user', format: 'pcm' });
      await attached(node.deps.engine, 1);
      await node.deps.engine.shutdown();
      const e: any = await firstError(s);
      expect(e.code).toBe(14);
      expect(e.details).toBe('Сервер перезапускается');
      expect(node.deps.core.closed).toEqual([]);
    } finally {
      await node.stop();
    }
  });
});
