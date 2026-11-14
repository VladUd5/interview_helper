import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCollector } from '../src/run.js';

const answer = (text: string) => ({ text, firstChunkAt: 0, endedAt: 0, error: null });

describe('createCollector', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(respond: (text: string) => Promise<ReturnType<typeof answer>>) {
    const lines: string[] = [];
    const col = createCollector({ respond, log: (l) => lines.push(l), now: () => Date.now() });
    return { col, lines };
  }

  it('answers a trigger arriving 3 s after playback ended', async () => {
    const { col, lines } = setup(async (t) => answer(`re ${t}`));
    let result: { announcements: number; failed: boolean } | undefined;
    void col.finish(5000).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(3000);
    expect(result).toBeUndefined();
    col.onTranscript({ text: 'q', autoAiTriggered: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ announcements: 1, failed: false });
    expect(lines).toHaveLength(1);
  });

  it('reports no announcements exactly at the wait boundary', async () => {
    const { col } = setup(async () => answer('x'));
    let result: { announcements: number; failed: boolean } | undefined;
    void col.finish(5000).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(4999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ announcements: 0, failed: false });
  });

  it('answers a second trigger arriving while the first answer is streaming', async () => {
    const done: Array<() => void> = [];
    const { col, lines } = setup((t) => new Promise((res) => {
      done.push(() => res(answer(`re ${t}`)));
    }));
    let result: { announcements: number; failed: boolean } | undefined;
    col.onTranscript({ text: 'one', autoAiTriggered: true });
    void col.finish(5000).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(1000);
    col.onTranscript({ text: 'two', autoAiTriggered: true });
    col.onTranscript({ text: 'ignored', autoAiTriggered: false });
    done[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBeUndefined();
    done[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ announcements: 2, failed: false });
    expect(lines).toHaveLength(2);
  });

  it('marks failure on empty or failed answers', async () => {
    const { col } = setup(async () => answer(''));
    col.onTranscript({ text: 'q', autoAiTriggered: true });
    expect(await col.finish(5000)).toEqual({ announcements: 1, failed: true });
  });
});
