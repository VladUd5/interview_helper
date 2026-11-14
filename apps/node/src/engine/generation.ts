import type { TextChoice, TextModel } from '@ia/shared';
import type { ChatMessage, TextProviders } from '../providers/text.js';

export interface GenerationHooks {
  onRequest(model: TextModel, index: number): void;
  onFirst(): void;
  onDelta(text: string): void;
  /** A model failed or returned nothing before its first fragment (not called on abort). */
  onFailure?(model: TextModel, index: number, err: unknown): void;
}
export class EmptyStreamError extends Error {}
export interface GenerationResult {
  outcome: 'done' | 'cut' | 'failed' | 'aborted'; model: string; fallbackIndex: number;
  usage: { in: number; out: number } | null;
}

/** Tries the primary model, then the two fallbacks in order; a fallback is used only on a failure before the first fragment. */
export async function generate(a: {
  choice: TextChoice; body: { system: string; messages: ChatMessage[]; maxTokens?: number };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean;
}): Promise<GenerationResult> {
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
          if (!first) { first = true; a.hooks.onFirst(); }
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
