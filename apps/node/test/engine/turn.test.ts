import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerReader } from '../../src/engine/engine.js';
import { Turn } from '../../src/engine/turn.js';

let abandoned = 0;
const turn = (state: 'preparing' | 'streaming') => new Turn({
  kind: 'auto', question: 'q', state,
  config: { announceTtlMs: 5000, readerGraceMs: 1000 },
  onAbandoned: () => { abandoned += 1; },
});
async function read(r: AnswerReader): Promise<string[]> {
  const out: string[] = [];
  for await (const s of r) out.push(s);
  return out;
}

beforeEach(() => { abandoned = 0; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('Turn', () => {
  it('читатель получает накопленное и новое; закрывается по finish', async () => {
    const t = turn('preparing'); t.push('А'); t.announce(); const r = read(t.attach());
    t.push('Б'); t.finish('done'); expect(await r).toEqual(['А', 'Б']);
  });
  it('второй читатель получает текст с начала, первый закрыт штатно', async () => {
    const t = turn('streaming'); const r1 = read(t.attach()); t.push('раз '); const r2 = read(t.attach());
    t.push('два'); t.finish('done');
    expect(await r1).toEqual(['раз ']); expect(await r2).toEqual(['раз ', 'два']);
  });
  it('подключение к завершённому ходу отдаёт весь текст и закрывается', async () => {
    const t = turn('streaming'); t.attach(); t.push('готово'); t.finish('done');
    expect(await read(t.attach())).toEqual(['готово']);
  });
  it('объявленный ход без читателя брошен через 5 с', () => {
    const t = turn('preparing'); t.announce();
    vi.advanceTimersByTime(4999); expect(abandoned).toBe(0); vi.advanceTimersByTime(1); expect(abandoned).toBe(1);
  });
  it('читатель ушёл: ожидание нового 1 с', () => {
    const t = turn('streaming'); const r = t.attach(); t.push('x'); r.close();
    vi.advanceTimersByTime(999); expect(abandoned).toBe(0); vi.advanceTimersByTime(1); expect(abandoned).toBe(1);
  });
  it('новый читатель в пределах ожидания отменяет бросание', () => {
    const t = turn('streaming'); t.attach().close(); vi.advanceTimersByTime(500); t.attach();
    vi.advanceTimersByTime(5000); expect(abandoned).toBe(0);
  });
  it('canAttach: окно в 1 с от первого подключения', () => {
    const t = turn('preparing'); expect(t.canAttach(Date.now())).toBe(false);
    t.announce(); expect(t.canAttach(Date.now())).toBe(true);
    t.attach(); t.finish('done');
    expect(t.canAttach(Date.now() + 1000)).toBe(true); expect(t.canAttach(Date.now() + 1001)).toBe(false);
  });
  it('хвост дописывается в текст; отметки ставятся', async () => {
    const t = turn('streaming'); const r = read(t.attach()); t.push('текст'); t.finish('cut', ' [оборван]');
    expect(await r).toEqual(['текст', ' [оборван]']); expect(t.text).toBe('текст [оборван]'); expect(t.outcome).toBe('cut');
    expect(t.marks.clientFirst).toBeDefined(); expect(t.marks.end).toBeDefined();
  });
  it('announce ставит confirm и состояние; attach переводит в streaming', () => {
    const t = turn('preparing'); t.announce();
    expect(t.state).toBe('announced'); expect(t.marks.confirm).toBeDefined();
    t.attach(); expect(t.state).toBe('streaming'); t.finish('done'); expect(t.state).toBe('finished');
  });
  it('подключение отменяет таймер объявления; повторный finish и push после него игнорируются', () => {
    const t = turn('preparing'); t.announce(); t.attach();
    vi.advanceTimersByTime(10000); expect(abandoned).toBe(0);
    t.push('а'); t.finish('done'); t.push('б'); t.finish('failed', 'в');
    expect(t.text).toBe('а'); expect(t.outcome).toBe('done');
  });
  it('finish снимает таймер ожидания читателя', () => {
    const t = turn('streaming'); t.attach().close(); t.finish('cancelled');
    vi.advanceTimersByTime(5000); expect(abandoned).toBe(0);
  });
});
