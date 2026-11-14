import { afterEach, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { call, chunk, closeSessions, collect, ended, firstError, session, sleep } from '../harness.js';

const have = bundleAvailable();
const pcm = (id: string, speaker: string, data: Buffer) => chunk({ sessionId: id, speaker, data });

describe.skipIf(!have)('compat entry on the meeting engine', () => {
  afterEach(closeSessions);

  it('вопрос собеседника: реплика с autoAiTriggered, два запроса клиента, один ответ', async () => {
    const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Расскажите, как работает сборщик мусора в Go?' }] });
    const got = s.transcripts(); void s.silence('interviewer', 2.5);
    const t = await got.next();
    expect(t).toMatchObject({ speaker: 'system', text: 'Расскажите, как работает сборщик мусора в Go?', questionDetected: true, autoAiTriggered: true });
    const first = s.manual(t.text); await sleep(100); first.destroy();
    expect(await collect(s.manual(''))).toEqual({ text: 'Ответ smart-model', error: null });
    expect(s.fakeText.calls).toHaveLength(1);
  });
  it('речь пользователя приходит с speaker user и без объявления', async () => {
    const s = await session({ script: [{ lane: 'me', atSec: 0.5, text: 'Что такое индекс?' }] }); const got = s.transcripts();
    void s.silence('user', 2.5);
    expect(await got.next()).toMatchObject({ speaker: 'user', autoAiTriggered: false });
  });
  it('слишком большой фрагмент рвёт только свой поток', async () => {
    const s = await session({}); const a = s.audio('user');
    a.write(pcm(s.id, 'user', Buffer.alloc(1_048_577))); expect((await firstError(a)).code).toBe(3);
    const b = s.audio('user'); b.write(pcm(s.id, 'user', Buffer.alloc(3200))); b.write(pcm(s.id, 'user', Buffer.alloc(0)));
    b.write(pcm(s.id, 'user', Buffer.alloc(3201))); await sleep(200);
    expect(s.engine.activeMeetings()).toHaveLength(1);
  });
  it('клиент оборвал ответ и не вернулся — модель остановлена через секунду', async () => {
    const s = await session({ behaviors: { 'smart-model': { hang: true } } });
    const st = s.manual('Вопрос'); await sleep(100); st.destroy(); await sleep(1300);
    expect(s.fakeText.calls[0]!.aborted).toBe(true);
  });
  it('второй поток той же дорожки заменяет первый штатно', async () => {
    const s = await session({}); const a = s.audio('user'); a.write(pcm(s.id, 'user', Buffer.alloc(3200))); await sleep(100);
    const b = s.audio('user'); b.write(pcm(s.id, 'user', Buffer.alloc(3200)));
    expect(await ended(a)).toEqual({ error: null });
  });
  it('CompleteSession завершает потоки кодом 9 с точным текстом', async () => {
    const s = await session({}); const a = s.audio('user'); a.write(pcm(s.id, 'user', Buffer.alloc(3200))); await sleep(100);
    await call(s.client, 'completeSession', {});
    const e = await firstError(a); expect(e.code).toBe(9); expect(e.details).toBe('Session is not active');
  });
  it('лишний запрос сверх лимита в минуту — код 8', async () => {
    const s = await session({ env: { ASKS_PER_MINUTE: '1' } });
    expect((await collect(s.manual('Первый вопрос'))).error).toBeNull();
    expect((await collect(s.manual('Второй вопрос'))).error.code).toBe(8);
  });
});
