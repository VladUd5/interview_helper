import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { connect } from '@ia/testclient/raw';
import { MemoryCore } from '../../src/core/memory-core.js';
import { call, closeSessions, collect, session, sleep, startNode } from '../harness.js';

const have = bundleAvailable();

/** Time from sending a manual request to its first chunk; the minimum of three runs, real time. */
async function timeToFirstChunk(o: { coreDown: boolean }): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const s = await session();
    s.node.deps.core.failing = o.coreDown;
    const st = s.manual('Вопрос');
    const t0 = performance.now();
    const first = await new Promise<number>((resolve) => {
      st.once('data', () => resolve(performance.now() - t0));
      st.once('end', () => resolve(performance.now() - t0));
    });
    await collect(st);
    runs.push(first);
    s.node.deps.core.failing = false;
  }
  return Math.min(...runs);
}

describe.skipIf(!have)('узел при недоступном ядре', () => {
  afterEach(closeSessions);

  it('встреча продолжается, события доходят после восстановления ядра', async () => {
    const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Что такое индекс?' }], outbox: true });
    const core = s.node.deps.core; core.failing = true;
    const got = s.transcripts(); void s.silence('interviewer', 2.5); await got.next();
    expect(await collect(s.manual(''))).toEqual({ text: 'Ответ smart-model', error: null });
    expect((await call(s.client, 'getUserInfo', {})).user.email).toBe('user@mail.ru');
    const before = core.events.length; core.failing = false;
    const real = () => core.events.slice(before).filter((e) => e.type !== 'service').map((e) => e.type);
    await vi.waitFor(() => expect(real()).toEqual(['utterance', 'request', 'answer']), { timeout: 10_000 });
  }, 20_000);
  it('ответ при недоступном ядре не медленнее обычного', async () => {
    const fast = await timeToFirstChunk({ coreDown: false }), slow = await timeToFirstChunk({ coreDown: true });
    expect(slow - fast).toBeLessThan(100);
  });
  it('новая встреча и вход при недоступном ядре — код 14', async () => {
    const s = await session();
    const anon = connect(s.node.addr).client;
    s.node.deps.core.failing = true;
    expect((await call(s.client, 'createSession', { title: 't', autoDetectionEnabled: true, resumeSessionId: '' }).catch((e) => e)).code).toBe(14);
    expect((await call(anon, 'startEmailLogin', { email: 'user@mail.ru', timezone: '' }).catch((e) => e)).code).toBe(14);
  });
  it('узел стартует без ядра; до получения ключей — код 14, после — работа', async () => {
    const core2 = new MemoryCore(); const token = await core2.issueToken('user@mail.ru'); core2.failing = true;
    const n = await startNode({ core: core2 });
    try {
      expect((await call(n.connect(token).client, 'getUserInfo', {}).catch((e) => e)).code).toBe(14);
      core2.failing = false; await sleep(1500);
      expect((await call(n.connect(token).client, 'getUserInfo', {})).user).toBeDefined();
    } finally { await n.stop(); }
  });
});
