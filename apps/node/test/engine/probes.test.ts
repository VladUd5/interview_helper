import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { MemoryCore } from '../../src/core/memory-core.js';
import { startProbes } from '../../src/engine/probes.js';
import { FakeText } from '../../src/providers/text-fake.js';

describe('startProbes', () => {
  let core: MemoryCore; let fake: FakeText;
  let probes: ReturnType<typeof startProbes>;
  const text = (): FakeText => fake;
  const log = pino({ level: 'silent' });
  beforeEach(() => {
    vi.useFakeTimers(); core = new MemoryCore(); fake = new FakeText();
    probes = startProbes({ core, text, config: { probeIntervalMs: 1_800_000 }, log });
  });
  afterEach(() => { probes.stop(); vi.useRealTimers(); });

  it('проба меряет время первых слов каждой включённой модели', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 900 }; fake.behaviors['fast-model'] = { firstTokenMs: 400 };
    const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
    expect(core.latency.map((s) => [s.model, s.firstTokenMs]).sort()).toEqual(expect.arrayContaining([['fake-fast', 400], ['fake-smart', 900]]));
    expect(core.latency.some((s) => s.model === 'fake-speech')).toBe(false);
  });
  it('запрос пробы короткий и обрывается после первого фрагмента', async () => {
    const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
    expect(fake.calls[0]!.req).toMatchObject({ maxTokens: 5, system: 'Reply with one word.' });
    expect(fake.calls.every((c) => c.aborted)).toBe(true);
  });
  it('молчащая модель пропущена через 30 с, остальные записаны', async () => {
    fake.behaviors['backup-model'] = { hang: true }; const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(31_000); await p;
    expect(core.latency.some((s) => s.model === 'fake-backup')).toBe(false); expect(core.latency.length).toBeGreaterThan(0);
  });
  describe('причина пропуска в журнале', () => {
    const skipped = async (behavior: Record<string, unknown>): Promise<Record<string, unknown>[]> => {
      const lines: Record<string, unknown>[] = [];
      const out = pino({ level: 'debug' }, { write: (l: string) => { lines.push(JSON.parse(l)); } });
      fake.behaviors['backup-model'] = behavior;
      const p2 = startProbes({ core, text, config: { probeIntervalMs: 1_800_000 }, log: out });
      const run = p2.runOnce(); await vi.advanceTimersByTimeAsync(31_000); await run; p2.stop();
      return lines.filter((l) => l.msg === 'latency probe skipped');
    };
    it('срок', async () => {
      const [l, ...rest] = await skipped({ hang: true });
      expect(rest).toEqual([]); expect(l).toMatchObject({ model: 'fake-backup', reason: 'timeout', level: 40 });
    });
    it('пустой ответ', async () => {
      const [l] = await skipped({ empty: true }); expect(l).toMatchObject({ model: 'fake-backup', reason: 'no_output' });
    });
    it('ошибка провайдера — причина и класс ошибки', async () => {
      const [l] = await skipped({ failBeforeFirst: true }); expect(l).toMatchObject({ model: 'fake-backup', reason: 'provider', err: 'FakeTextError' });
      expect(JSON.stringify(l)).not.toContain('fake provider failure');
    });
  });
  it('одновременно не больше трёх проб', async () => {
    fake.behaviors['*'] = { hang: true };
    const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.length).toBe(3);
    await vi.advanceTimersByTimeAsync(100_000); await p;
  });
  it('одна проба на пару провайдер + модель, замер идёт на каждый ключ каталога', async () => {
    const base = await core.catalog();
    const fast = base.find((m) => m.key === 'fake-fast')!;
    vi.spyOn(core, 'catalog').mockResolvedValue([fast, { ...fast, key: 'fake-fast-vision', kind: 'vision' }]);
    const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
    expect(fake.calls.length).toBe(1);
    expect(core.latency.map((s) => s.model).sort()).toEqual(['fake-fast', 'fake-fast-vision']);
  });
  it('reasoning пробы берётся из записи каталога', async () => {
    const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
    expect(fake.calls.find((c) => c.model === 'smart-model')!.req.reasoning).toBe('medium');
  });
  it('не запускает фоновые запросы к codex-local независимо от вида профиля', async () => {
    const fast = (await core.catalog()).find((model) => model.key === 'fake-fast')!;
    vi.spyOn(core, 'catalog').mockResolvedValue([
      fast,
      { ...fast, provider: 'codex-local', model: 'default', key: 'codex-text' },
      { ...fast, provider: 'codex-local', model: 'default', key: 'codex-vision', kind: 'vision' },
    ]);
    await vi.advanceTimersByTimeAsync(62_000);
    expect(fake.calls.map((call) => call.model)).toEqual([fast.model]);
    expect(core.latency.map((sample) => sample.model)).toEqual([fast.key]);
  });
  it('недоступное ядро не роняет пробы', async () => { core.failing = true; await expect(probes.runOnce()).resolves.toBeUndefined(); });
  it('расписание: через 60 с и далее каждые 30 минут', async () => {
    probes.stop();
    const spy = vi.spyOn(core, 'catalog'); const p = startProbes({ core, text, config: { probeIntervalMs: 1_800_000 }, log });
    await vi.advanceTimersByTimeAsync(59_000); expect(spy).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(2_000); expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_800_000); expect(spy).toHaveBeenCalledTimes(2); p.stop();
  });
  it('stop() обрывает идущие пробы: запрос прерван, замера и предупреждения нет, таймеров нет', async () => {
    fake.behaviors['*'] = { hang: true };
    const warn = vi.fn(); const quiet = { warn } as unknown as typeof log;
    probes.stop();
    const spy = vi.spyOn(core, 'pushLatency');
    const p2 = startProbes({ core, text, config: { probeIntervalMs: 1_800_000 }, log: quiet });
    const run = p2.runOnce(); await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.length).toBe(3); expect(fake.calls.every((c) => !c.aborted)).toBe(true);
    p2.stop(); await run;
    expect(fake.calls.every((c) => c.aborted)).toBe(true);
    expect(fake.calls.length).toBe(3); expect(spy).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
    expect(core.latency.length).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it('провайдер, игнорирующий сигнал, не держит слот: через 30 с модель пропущена, runOnce завершается', async () => {
    const stuck = { stream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) }) };
    const mixed = { stream: (req: Parameters<FakeText['stream']>[0]) => (req.model === 'backup-model' ? stuck.stream() : fake.stream(req)) };
    probes.stop();
    const p2 = startProbes({ core, text: () => mixed, config: { probeIntervalMs: 1_800_000 }, log });
    let done = false; const run = p2.runOnce().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(31_000); await run;
    expect(done).toBe(true);
    expect(core.latency.some((s) => s.model === 'fake-backup')).toBe(false); expect(core.latency.length).toBeGreaterThan(0);
    p2.stop();
  });
});
