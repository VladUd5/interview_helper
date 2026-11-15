import { describe, expect, it, vi } from 'vitest';
import { createVerifier } from '../../src/compat/auth.js';
import { MemoryCore } from '../../src/core/memory-core.js';

const setup = async () => {
  const core = new MemoryCore();
  const clock = { t: Date.now() };
  const verifier = createVerifier(core, () => clock.t);
  await verifier.start();
  const token = await core.issueToken('user@mail.ru');
  return { core, clock, verifier, token };
};

describe('verifier key cache', () => {
  it('ключи переживают сбой ядра после срока обновления', async () => {
    const { core, clock, verifier, token } = await setup();
    expect((await verifier.verify(token)).email).toBe('user@mail.ru');
    clock.t += 11 * 60_000;
    core.failing = true;
    expect((await verifier.verify(token)).email).toBe('user@mail.ru');
    // the failed refresh is not repeated on every request
    const spy = vi.spyOn(core, 'jwks');
    await verifier.verify(token);
    await verifier.verify(token);
    expect(spy).not.toHaveBeenCalled();
  });
  it('без загруженных ключей ядро недоступно, ключи подгружаются фоном', async () => {
    const core = new MemoryCore();
    const token = await core.issueToken('user@mail.ru');
    core.failing = true;
    const verifier = createVerifier(core);
    await verifier.start(10);
    await expect(verifier.verify(token)).rejects.toMatchObject({ code: 'unavailable' });
    core.failing = false;
    await vi.waitFor(async () => { expect((await verifier.verify(token)).email).toBe('user@mail.ru'); });
    verifier.stop();
  });
  it('мусорный токен не ходит в ядро на каждый запрос', async () => {
    const { core, clock, verifier, token } = await setup();
    const spy = vi.spyOn(core, 'jwks');
    const junk = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'nope' })).toString('base64url') + '.e30.sig';
    for (let i = 0; i < 20; i++) {
      clock.t += 1000;
      await expect(verifier.verify(i % 2 ? junk : 'a.b.c')).rejects.not.toMatchObject({ code: 'unavailable' });
    }
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    core.failing = true;
    for (let i = 0; i < 20; i++) {
      await expect(verifier.verify(junk)).rejects.not.toMatchObject({ code: 'unavailable' });
    }
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
    expect((await verifier.verify(token)).email).toBe('user@mail.ru');
  });
});

describe('verifier key retries', () => {
  it('ключи запрашиваются с паузами 1, 2, 4… до 30 с; остановка снимает таймер', async () => {
    vi.useFakeTimers();
    try {
      const core = new MemoryCore();
      core.failing = true;
      const spy = vi.spyOn(core, 'jwks');
      const verifier = createVerifier(core);
      await verifier.start();
      expect(spy).toHaveBeenCalledTimes(1);
      let calls = 1;
      for (const pause of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
        await vi.advanceTimersByTimeAsync(pause - 1);
        expect(spy).toHaveBeenCalledTimes(calls);
        await vi.advanceTimersByTimeAsync(1);
        calls += 1;
        expect(spy).toHaveBeenCalledTimes(calls);
      }
      verifier.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spy).toHaveBeenCalledTimes(calls);
    } finally { vi.useRealTimers(); }
  });
});
