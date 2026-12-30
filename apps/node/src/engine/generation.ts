import type { TextChoice, TextModel } from '@ia/shared';
import type { ChatMessage, TextEvent, TextProvider, TextProviders, TextRequest } from '../providers/text.js';

export interface GenerationHooks {
  onRequest(model: TextModel, index: number): void;
  /** The model that produced the first fragment (the winner when racing). */
  onFirst(model: TextModel, index: number): void;
  onDelta(text: string, section?: 'short' | 'detail'): void;
  onSectionEnd?(section: 'short' | 'detail', outcome: 'done' | 'cut'): void;
  /** A model failed or returned nothing before its first fragment (not called on abort). */
  onFailure?(model: TextModel, index: number, err: unknown): void;
}
export class EmptyStreamError extends Error {}
export interface GenerationResult {
  outcome: 'done' | 'cut' | 'failed' | 'aborted'; model: string; fallbackIndex: number;
  usage: { in: number; out: number; cost?: number } | null;
}

function usageFromEvent(event: Extract<TextEvent, { type: 'usage' }>): { in: number; out: number; cost?: number } {
  return event.cost !== undefined && Number.isFinite(event.cost) && event.cost >= 0
    ? { in: event.in, out: event.out, cost: event.cost }
    : { in: event.in, out: event.out };
}

export type MeterText = (model: TextModel, kind: 'text' | 'vision', request: TextRequest,
  open: (request: TextRequest) => AsyncIterable<TextEvent>) => AsyncIterable<TextEvent>;

function stream(a: { meter?: MeterText; modelKind?: 'text' | 'vision' }, model: TextModel,
  provider: TextProvider, request: TextRequest, onMeteredDispatch?: () => void): AsyncIterable<TextEvent> {
  if (!a.meter) return provider.stream(request);
  return a.meter(model, a.modelKind ?? 'text', request, req => {
    onMeteredDispatch?.();
    return provider.stream(req);
  });
}

interface GenerateArgs {
  choice: TextChoice; body: { system: string; messages: ChatMessage[]; maxTokens?: number };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean; canServe?: () => boolean;
  meter?: MeterText; modelKind?: 'text' | 'vision';
  budget?: { softMs: number; hardMs: number };
  answerSections?: TextProvider['answerSections'];
}

/**
 * Tries the primary model, then the two fallbacks. Without racing a fallback is used only after a failure before the
 * first fragment; with `raceOnDeadline` the next one also starts, in parallel, when the running one misses its
 * first-token deadline, and the first model to produce a fragment wins. Structured answers use one call, without fallback.
 */
export function generate(a: GenerateArgs): Promise<GenerationResult> {
  const delegate = a.meter;
  if (delegate) {
    // Historical tuples can repeat the primary/filler route. A fallback cannot charge it twice.
    const attempted = new Set<string>();
    a = { ...a, meter: async function* (model, kind, request, open) {
      if (attempted.has(model.key)) return;
      attempted.add(model.key);
      yield* delegate(model, kind, request, open);
    } };
  }
  if (a.budget && !a.answerSections) return boundedSequential(a, a.budget);
  return a.raceOnDeadline && !a.answerSections ? race(a) : sequential(a);
}

export class FirstTokenTimeout extends Error {
  constructor() {
    super('First token timeout');
    this.name = 'FirstTokenTimeout';
  }
}

function readNext(iterator: AsyncIterator<TextEvent>, signal: AbortSignal): Promise<IteratorResult<TextEvent>> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void Promise.resolve().then(() => iterator.next()).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** A soft deadline can move to the next route, but never extends the original hard deadline or overlaps calls. */
async function boundedSequential(a: GenerateArgs, budget: { softMs: number; hardMs: number }): Promise<GenerationResult> {
  const deadline = performance.now() + budget.hardMs;
  const candidates = [a.choice.primary, ...a.choice.fallbacks]
    .map((model, index) => ({ model, index }))
    .filter(({ model }, index, all) => all.findIndex((x) => x.model.key === model.key) === index);
  for (const [position, { model, index }] of candidates.entries()) {
    const result = (outcome: GenerationResult['outcome'], usage: GenerationResult['usage'] = null): GenerationResult =>
      ({ outcome, model: model.key, fallbackIndex: index, usage });
    if (a.signal.aborted || a.canServe?.() === false) return result('aborted');
    const left = deadline - performance.now();
    if (left <= 0) break;
    let provider: TextProvider | undefined;
    let iterator: AsyncIterator<TextEvent> | undefined;
    let visible = false;
    let usage: GenerationResult['usage'] = null;
    const attempt = new AbortController();
    const signal = AbortSignal.any([a.signal, attempt.signal]);
    const timeout = position + 1 < candidates.length ? Math.min(left, budget.softMs) : left;
    const timer = setTimeout(() => attempt.abort(new FirstTokenTimeout()), Math.max(1, Math.floor(timeout)));
    try {
      provider = a.providers(model.provider);

      const dispatch = () => a.hooks.onRequest(model, index);
      if (!a.meter) dispatch();
      iterator = stream(a, model, provider, { ...a.body, model: model.model, reasoning: model.reasoning, signal }, dispatch)[Symbol.asyncIterator]();
      for (;;) {
        const next = await readNext(iterator, signal);
        if (a.signal.aborted || a.canServe?.() === false) return result('aborted');
        if (next.done) break;
        const event = next.value;
        if (event.type === 'usage') { usage = usageFromEvent(event); continue; }
        if (!visible) {
          if (!event.text.trim()) continue;
          visible = true;
          clearTimeout(timer);
          a.hooks.onFirst(model, index);
        }
        a.hooks.onDelta(event.text, 'detail');
      }
      if (visible) return result('done', usage);
      throw new EmptyStreamError('empty stream');
    } catch (error) {
      if (a.signal.aborted || a.canServe?.() === false) return result('aborted');
      if (visible) return result('cut');
      a.hooks.onFailure?.(model, index, error);
    } finally {
      clearTimeout(timer);
      attempt.abort();
      void Promise.resolve(iterator?.return?.()).catch(() => undefined);
    }
  }
  return { outcome: 'failed', model: a.choice.primary.key, fallbackIndex: 0, usage: null };
}

/** Key of the final grace timer among the deadline timers (which are keyed by model index). */
const GRACE = -1;

function race(a: GenerateArgs): Promise<GenerationResult> {
  const models: TextModel[] = [a.choice.primary, ...a.choice.fallbacks];
  const at = (i: number): TextModel => models[i] ?? a.choice.primary;
  return new Promise((resolve) => {
    const ctrls: AbortController[] = [];
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    let next = 0; let running = 0; let winner = -1; let done = false;
    const stop = (): void => { for (const t of timers.values()) clearTimeout(t); timers.clear(); };
    const finish = (r: GenerationResult, abortReason?: unknown): void => {
      if (done) return;
      done = true; stop(); a.signal.removeEventListener('abort', onExternal);
      for (const c of ctrls) c.abort(abortReason);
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
      if (winner !== -1 || timers.size > 0) return; // a running model still inside its deadline is worth waiting for
      if (next < models.length) start();
      else if (running === 0) failAll();
      else armGrace();
    };
    const failAll = (abortReason?: unknown): void =>
      finish({ outcome: 'failed', model: a.choice.primary.key, fallbackIndex: 0, usage: null }, abortReason);
    /** Nobody is left to start and every running model is overdue: one more period, then give up. */
    const armGrace = (): void => {
      if (timers.size > 0) return;
      timers.set(GRACE, setTimeout(() => { timers.delete(GRACE); if (winner === -1) failAll(new FirstTokenTimeout()); }, at(models.length - 1).firstTokenDeadlineMs));
    };
    const start = (): void => {
      if (done || next >= models.length) return;
      if (a.canServe?.() === false) { aborted(); return; }
      const index = next++; const m = at(index);
      const ac = new AbortController(); ctrls.push(ac); running++;
      const dispatch = () => a.hooks.onRequest(m, index);
      if (!a.meter) dispatch();
      timers.set(index, setTimeout(() => {
        timers.delete(index);
        if (winner !== -1) return;
        if (next < models.length) start(); else armGrace();
      }, m.firstTokenDeadlineMs));
      void (async () => {
        let first = false; let usage: GenerationResult['usage'] = null;
        try {
          const events = stream(a, m, a.providers(m.provider), {
            model: m.model, reasoning: m.reasoning, system: a.body.system, messages: a.body.messages,
            maxTokens: a.body.maxTokens, signal: ac.signal,
          }, dispatch);
          for await (const ev of events) {
            if (done || ac.signal.aborted) return;
            if (ev.type === 'delta') {
              if (!first) {
                first = true; winner = index; stop();
                a.hooks.onFirst(m, index);
                ctrls.forEach((c, i) => { if (i !== index) c.abort(); });
              }
              a.hooks.onDelta(ev.text, 'detail');
            } else usage = usageFromEvent(ev);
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
  const models = a.answerSections ? [a.choice.primary] : [a.choice.primary, ...a.choice.fallbacks];
  for (const [index, m] of models.entries()) {
    if (a.signal.aborted || a.canServe?.() === false) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
    const dispatch = () => a.hooks.onRequest(m, index);
    if (!a.meter) dispatch();
    let first = false;
    let usage: GenerationResult['usage'] = null;
    const attempt = new AbortController();
    const signal = AbortSignal.any([a.signal, attempt.signal]);
    const firstTimer = m.firstTokenDeadlineMs > 0
      ? setTimeout(() => attempt.abort(new FirstTokenTimeout()), m.firstTokenDeadlineMs)
      : undefined;
    try {
      const request = {
        model: m.model, reasoning: m.reasoning, system: a.body.system, messages: a.body.messages,
        maxTokens: a.body.maxTokens, signal,
      };
      if (a.answerSections) {
        const sections = await a.answerSections(request);
        if (firstTimer) clearTimeout(firstTimer);
        if (a.signal.aborted || a.canServe?.() === false) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
        first = true;
        a.hooks.onFirst(m, index);
        a.hooks.onDelta(sections.short, 'short');
        a.hooks.onSectionEnd?.('short', 'done');
        a.hooks.onDelta(DUAL_SEPARATOR);
        a.hooks.onDelta(sections.detail, 'detail');
      } else {
        for await (const ev of stream(a, m, a.providers(m.provider), request, dispatch)) {
          if (ev.type === 'delta') {
            if (!first) {
              first = true;
              if (firstTimer) clearTimeout(firstTimer);
              a.hooks.onFirst(m, index);
            }
            a.hooks.onDelta(ev.text, 'detail');
          } else usage = usageFromEvent(ev);
        }
      }
    } catch (err) {
      if (a.signal.aborted) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
      if (first) return { outcome: 'cut', model: m.key, fallbackIndex: index, usage: null };
      a.hooks.onFailure?.(m, index, err);
      continue;
    } finally {
      if (firstTimer) clearTimeout(firstTimer);
      attempt.abort();
    }
    if (a.signal.aborted) return { outcome: 'aborted', model: m.key, fallbackIndex: index, usage: null };
    if (first) return { outcome: 'done', model: m.key, fallbackIndex: index, usage };
    a.hooks.onFailure?.(m, index, new EmptyStreamError('empty stream'));
  }
  return { outcome: 'failed', model: a.choice.primary.key, fallbackIndex: 0, usage: null };
}

export const DUAL_SEPARATOR = '\n\n---\n\n';
export const MAX_STREAM_DELTA_WORDS = 3;

/** Splits any coarse provider delta into incremental 1–3 word chunks while preserving exact whitespace. */
export function splitStreamingDelta(text: string, maxWords = MAX_STREAM_DELTA_WORDS): string[] {
  if (!text) return [];
  const limit = Math.max(1, Math.floor(maxWords));
  const tokens = text.match(/^\s+|\S+\s*/g);
  if (!tokens || tokens.length <= limit) return [text];
  const chunks: string[] = [];
  let current = '';
  let words = 0;
  for (const token of tokens) {
    const isWord = /\S/.test(token);
    if (isWord && words >= limit && current) {
      chunks.push(current);
      current = token;
      words = 1;
      continue;
    }
    current += token;
    if (isWord) words++;
  }
  if (current) chunks.push(current);
  return chunks;
}

const DESKTOP_HELD_DETAIL_LIMIT = 64 * 1024;

interface DualArgs {
  meter?: MeterText;
  short: { model: TextModel; body: { system: string; messages: ChatMessage[]; maxTokens: number } };
  main: { choice: TextChoice; body: { system: string; messages: ChatMessage[] }; budget?: { softMs: number; hardMs: number } };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean; canServe?: () => boolean;
  boundShortWait?: boolean;
}

export class ShortTimeoutError extends Error {}

/**
 * A short answer from the fast model and a detailed one (`generate`) start together. The short fragments go out
 * first; the detailed ones wait for the short answer to end, then follow after DUAL_SEPARATOR (none when the short
 * answer produced no text). The short call has its own AbortController and is bounded by the fast model's
 * `firstTokenDeadlineMs` (an overall limit for desktop, a per-fragment idle limit for legacy); expiry aborts it and
 * counts as a failure. Desktop also cuts short when held detail exceeds its buffer budget. The result is the
 * detailed one's, except that a failed detailed answer after a short text is `cut`. Both calls always settle before
 * this returns or rethrows: an error in one aborts the other, and the external signal aborts both (held detailed
 * fragments are then discarded, nothing is delivered after the abort).
 * `hooks.onFirst` can fire twice: with index -1 for the short answer, then for the detailed winner.
 */
export async function generateDual(a: DualArgs): Promise<GenerationResult> {
  const { hooks } = a;
  let first = false; let shortText = false; let shortEnded = false; let stopped = false; let held: string[] = [];
  let heldSize = 0;
  const shortCtrl = new AbortController(); const detailedCtrl = new AbortController();
  const onExternal = (): void => { shortCtrl.abort(); detailedCtrl.abort(); };
  if (a.signal.aborted) onExternal(); else a.signal.addEventListener('abort', onExternal, { once: true });
  const firstFragment = (m: TextModel, index: number): void => { if (!first) { first = true; hooks.onFirst(m, index); } };
  const releaseDetail = (shortOutcome: 'done' | 'cut'): void => {
    shortEnded = true;
    if (shortText) {
      hooks.onSectionEnd?.('short', shortOutcome);
      hooks.onDelta(DUAL_SEPARATOR);
    }
    const out = held; held = [];
    for (const text of out) hooks.onDelta(text, 'detail');
  };

  const short = async (): Promise<void> => {
    const m = a.short.model; const sig = shortCtrl.signal;
    if (sig.aborted || a.canServe?.() === false) return;
    let timedOut = false; let failure: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; shortCtrl.abort(); }, m.firstTokenDeadlineMs);
    };
    try {
      arm();
      const events = stream(a, m, a.providers(m.provider), {
        model: m.model, reasoning: m.reasoning, system: a.short.body.system, messages: a.short.body.messages,
        maxTokens: a.short.body.maxTokens, signal: sig,
      });
      for await (const ev of events) {
        if (sig.aborted) break;
        if (ev.type !== 'delta') continue;
        if (!a.boundShortWait) arm();
        firstFragment(m, -1); shortText = true;
        hooks.onDelta(ev.text, 'short');
      }
      if (!shortText && !sig.aborted) failure = new EmptyStreamError('empty stream');
    } catch (err) {
      if (!sig.aborted) failure = err;
    } finally {
      clearTimeout(timer);
    }
    if (shortEnded) return;
    if (a.signal.aborted || stopped) { held = []; shortEnded = true; return; }
    if (timedOut) failure = new ShortTimeoutError('short answer missed its deadline');
    if (failure !== undefined) hooks.onFailure?.(m, -1, failure);
    releaseDetail(failure !== undefined ? 'cut' : 'done');
  };

  type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
  const shortDone: Promise<Outcome<void>> = short().then(
    () => ({ ok: true as const, value: undefined }),
    (error: unknown) => { detailedCtrl.abort(); return { ok: false as const, error }; },
  );
  let detailedStarted: Promise<GenerationResult>;
  try {
    detailedStarted = generate({
      choice: a.main.choice, body: a.main.body, budget: a.main.budget, providers: a.providers, meter: a.meter, signal: detailedCtrl.signal, raceOnDeadline: a.raceOnDeadline,
      canServe: a.canServe,
      hooks: {
        ...hooks,
        onFirst: (m, i) => { first = true; hooks.onFirst(m, i); },
        onDelta: (t) => {
          if (a.signal.aborted) return;
          if (!shortEnded && a.boundShortWait) {
            heldSize += Math.max(t.length, 1);
            if (heldSize > DESKTOP_HELD_DETAIL_LIMIT) {
              shortCtrl.abort();
              releaseDetail('cut');
            }
          }
          if (shortEnded) hooks.onDelta(t, 'detail'); else held.push(t);
        },
      },
    });
  } catch (error) { detailedStarted = Promise.reject(error); }
  const detailedDone: Promise<Outcome<GenerationResult>> = detailedStarted.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => { stopped = true; shortCtrl.abort(); return { ok: false as const, error }; },
  );
  const [s, d] = await Promise.all([shortDone, detailedDone]);
  a.signal.removeEventListener('abort', onExternal);
  if (!d.ok) throw d.error;
  if (!s.ok) throw s.error;
  if (d.value.outcome === 'failed' && shortText) return { ...d.value, outcome: 'cut' };
  return d.value;
}
