import { expect, it, vi } from 'vitest';
import { searchWithinBudget } from '../src/core/document-search.js';

it('не ждёт зависший поиск после бюджета и отменяет транспорт', async () => {
  vi.useFakeTimers();
  try {
    const parent = new AbortController();
    let transport: AbortSignal | undefined;
    const pending = searchWithinBudget(async (_id, _query, signal) => {
      transport = signal;
      return new Promise<string[]>(() => undefined);
    }, 'meeting', 'question', parent.signal, 80);
    await vi.advanceTimersByTimeAsync(79);
    expect(transport?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual([]);
    expect(transport?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('отдаёт результат поиска до дедлайна и очищает таймер', async () => {
  vi.useFakeTimers();
  try {
    const signal = new AbortController().signal;
    expect(await searchWithinBudget(async () => ['fragment'], 'meeting', 'question', signal, 80)).toEqual(['fragment']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
