import type { AnswerResult } from './client.js';

export interface CollectorDeps {
  respond(text: string): Promise<AnswerResult>;
  log(line: string): void;
  now(): number;
}

/** Answers every trigger (also late ones) and lets the caller wait for the first trigger and for outstanding answers. */
export function createCollector(deps: CollectorDeps) {
  const started = deps.now();
  const pending = new Set<Promise<void>>();
  let announcements = 0;
  let failed = false;
  let firstTrigger: (() => void) | null = null;

  function onTranscript(t: { text: string; autoAiTriggered?: boolean }): void {
    if (!t.autoAiTriggered) return;
    const at = deps.now();
    announcements++;
    firstTrigger?.();
    const p: Promise<void> = deps.respond(t.text).then((a) => {
      deps.log(`announcement at ${((at - started) / 1000).toFixed(1)} s, first chunk after ${a.firstChunkAt ? a.firstChunkAt - at : -1} ms, answer length ${a.text.length}${a.error ? `, error ${a.error}` : ''}`);
      if (!a.text || a.error) failed = true;
    }, () => { failed = true; }).finally(() => { pending.delete(p); });
    pending.add(p);
  }

  /** Call after playback: wait up to waitMs for the first trigger, then for all started answers. */
  async function finish(waitMs: number): Promise<{ announcements: number; failed: boolean }> {
    if (announcements === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        firstTrigger = () => { clearTimeout(timer); resolve(); };
      });
      firstTrigger = null;
    }
    while (pending.size > 0) await Promise.all([...pending]);
    return { announcements, failed };
  }

  return { onTranscript, finish };
}
