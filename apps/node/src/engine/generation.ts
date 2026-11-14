import type { TextChoice, TextModel } from '@ia/shared';
import type { ChatMessage, TextProviders } from '../providers/text.js';

export interface GenerationHooks {
  onRequest(model: TextModel, index: number): void;
  /** The model that produced the first fragment (the winner when racing). */
  onFirst(model: TextModel, index: number): void;
  onDelta(text: string): void;
  /** A model failed or returned nothing before its first fragment (not called on abort). */
  onFailure?(model: TextModel, index: number, err: unknown): void;
}
export class EmptyStreamError extends Error {}
export interface GenerationResult {
  outcome: 'done' | 'cut' | 'failed' | 'aborted'; model: string; fallbackIndex: number;
  usage: { in: number; out: number } | null;
}

interface GenerateArgs {
  choice: TextChoice; body: { system: string; messages: ChatMessage[]; maxTokens?: number };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean;
}

/**
 * Tries the primary model, then the two fallbacks. Without racing a fallback is used only after a failure before the
 * first fragment; with `raceOnDeadline` the next one also starts, in parallel, when the running one misses its
 * first-token deadline, and the first model to produce a fragment wins.
 */
export function generate(a: GenerateArgs): Promise<GenerationResult> {
  return a.raceOnDeadline ? race(a) : sequential(a);
}

function race(a: GenerateArgs): Promise<GenerationResult> {
  const models: TextModel[] = [a.choice.primary, ...a.choice.fallbacks];
  const at = (i: number): TextModel => models[i] ?? a.choice.primary;
  return new Promise((resolve) => {
    const ctrls: AbortController[] = [];
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    let next = 0; let running = 0; let winner = -1; let done = false;
    const stop = (): void => { for (const t of timers.values()) clearTimeout(t); timers.clear(); };
    const finish = (r: GenerationResult): void => {
      if (done) return;
      done = true; stop(); a.signal.removeEventListener('abort', onExternal);
      for (const c of ctrls) c.abort();
      resolve(r);
    };
    const aborted = (): void => {
      const index = winner !== -1 ? winner : Math.max(next - 1, 0);
      finish({ outcome: 'aborted', model: at(index).key, fallbackIndex: index, usage: null });
    };
    const onExternal = (): void => aborted();
    const died = (index: number, err: unknown): void => {
      clearTimeout(timers.get(index)); timers.delete(index);
      a.hooks.onFailure?.(at(index), index, err);
      running--;
      if (winner !== -1 || running > 0) return;
      if (next < models.length) start(); else finish({ outcome: 'failed', model: a.choice.primary.key, fallbackIndex: 0, usage: null });
    };
    const start = (): void => {
      if (done || next >= models.length) return;
      const index = next++; const m = at(index);
      const ac = new AbortController(); ctrls.push(ac); running++;
      a.hooks.onRequest(m, index);
      timers.set(index, setTimeout(() => { timers.delete(index); if (winner === -1) start(); }, m.firstTokenDeadlineMs));
      void (async () => {
        let first = false; let usage: { in: number; out: number } | null = null;
        try {
          const stream = a.providers(m.provider).stream({
            model: m.model, reasoning: m.reasoning, system: a.body.system, messages: a.body.messages,
            maxTokens: a.body.maxTokens, signal: ac.signal,
          });
          for await (const ev of stream) {
            if (done || ac.signal.aborted) return;
            if (ev.type === 'delta') {
              if (!first) {
                first = true; winner = index; stop();
                a.hooks.onFirst(m, index);
                ctrls.forEach((c, i) => { if (i !== index) c.abort(); });
              }
              a.hooks.onDelta(ev.text);
            } else usage = { in: ev.in, out: ev.out };
          }
        } catch (err) {
          if (done || ac.signal.aborted) { if (a.signal.aborted) aborted(); return; }
          if (first) return finish({ outcome: 'cut', model: m.key, fallbackIndex: index, usage: null });
          return died(index, err);
        }
        if (done || ac.signal.aborted) { if (a.signal.aborted) aborted(); return; }
        if (first) return finish({ outcome: 'done', model: m.key, fallbackIndex: index, usage });
        died(index, new EmptyStreamError('empty stream'));
      })();
    };
    if (a.signal.aborted) return aborted();
    a.signal.addEventListener('abort', onExternal, { once: true });
    start();
  });
}

async function sequential(a: GenerateArgs): Promise<GenerationResult> {
  const models = [a.choice.primary, ...a.choice.fallbacks];
  for (const [index, m] of models.entries()) {
    if (a.signal.aborted) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
    a.hooks.onRequest(m, index);
    let first = false;
    let usage: { in: number; out: number } | null = null;
    try {
      const stream = a.providers(m.provider).stream({
        model: m.model, reasoning: m.reasoning, system: a.body.system, messages: a.body.messages,
        maxTokens: a.body.maxTokens, signal: a.signal,
      });
      for await (const ev of stream) {
        if (ev.type === 'delta') {
          if (!first) { first = true; a.hooks.onFirst(m, index); }
          a.hooks.onDelta(ev.text);
        } else usage = { in: ev.in, out: ev.out };
      }
    } catch (err) {
      if (a.signal.aborted) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
      if (first) return { outcome: 'cut', model: m.key, fallbackIndex: index, usage: null };
      a.hooks.onFailure?.(m, index, err);
      continue;
    }
    if (a.signal.aborted) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
    if (first) return { outcome: 'done', model: m.key, fallbackIndex: index, usage };
    a.hooks.onFailure?.(m, index, new EmptyStreamError('empty stream'));
  }
  return { outcome: 'failed', model: a.choice.primary.key, fallbackIndex: 0, usage: null };
}

export const DUAL_SEPARATOR = '\n\n---\n\n';

interface DualArgs {
  short: { model: TextModel; body: { system: string; messages: ChatMessage[]; maxTokens: number } };
  main: { choice: TextChoice; body: { system: string; messages: ChatMessage[] } };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean;
}

/**
 * A short answer from the fast model and a detailed one (`generate`) start together. The short fragments go out
 * first; the detailed ones wait for the short answer to end, then follow after DUAL_SEPARATOR (none when the short
 * answer failed or was empty). The result is the detailed one's, except that a failed detailed answer after a short
 * text is `cut`. The outcome is decided only once both calls have ended; the external signal aborts both.
 */
export async function generateDual(a: DualArgs): Promise<GenerationResult> {
  const { hooks } = a;
  let first = false; let shortText = false; let shortEnded = false; let held: string[] = [];
  const firstFragment = (m: TextModel, index: number): void => { if (!first) { first = true; hooks.onFirst(m, index); } };
  const flush = (): void => {
    for (const t of held) hooks.onDelta(t);
    held = [];
  };

  const short = async (): Promise<void> => {
    const m = a.short.model;
    try {
      const stream = a.providers(m.provider).stream({
        model: m.model, reasoning: m.reasoning, system: a.short.body.system, messages: a.short.body.messages,
        maxTokens: a.short.body.maxTokens, signal: a.signal,
      });
      for await (const ev of stream) {
        if (ev.type !== 'delta') continue;
        if (a.signal.aborted) break;
        firstFragment(m, -1); shortText = true;
        hooks.onDelta(ev.text);
      }
      if (!shortText && !a.signal.aborted) hooks.onFailure?.(m, -1, new EmptyStreamError('empty stream'));
    } catch (err) {
      if (!a.signal.aborted && !shortText) hooks.onFailure?.(m, -1, err);
    }
    shortEnded = true;
    if (shortText && !a.signal.aborted) hooks.onDelta(DUAL_SEPARATOR);
    flush();
  };

  const detailed = generate({
    choice: a.main.choice, body: a.main.body, providers: a.providers, signal: a.signal, raceOnDeadline: a.raceOnDeadline,
    hooks: {
      ...hooks,
      onFirst: (m, i) => { first = true; hooks.onFirst(m, i); },
      onDelta: (t) => { if (shortEnded) hooks.onDelta(t); else held.push(t); },
    },
  });
  const [, result] = await Promise.all([short(), detailed]);
  if (result.outcome === 'failed' && shortText) return { ...result, outcome: 'cut' };
  return result;
}
