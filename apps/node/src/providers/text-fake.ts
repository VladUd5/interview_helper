import type { TextEvent, TextProvider, TextRequest } from './text.js';

export interface FakeBehavior {
  firstTokenMs?: number; tokenMs?: number; text?: string; failBeforeFirst?: boolean;
  failAfterChars?: number; empty?: boolean; hang?: boolean;
}

/** Failure of a fake stream; `partial` is the text emitted before it. */
export class FakeTextError extends Error {
  constructor(message: string, readonly partial: string) {
    super(message);
    this.name = 'FakeTextError';
  }
}

const abortError = (): Error => new DOMException('aborted', 'AbortError');

/** Resolves after ms; rejects at once when the signal aborts, leaving no timer behind. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const onAbort = (): void => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class FakeText implements TextProvider {
  /** By model name; '*' applies to the other models. */
  behaviors: Record<string, FakeBehavior> = {};
  readonly calls: { model: string; req: TextRequest; aborted: boolean; startedAt: number }[] = [];

  stream(req: TextRequest): AsyncIterable<TextEvent> {
    const call = { model: req.model, req, aborted: false, startedAt: Date.now() };
    this.calls.push(call);
    const b = this.behaviors[req.model] ?? this.behaviors['*'] ?? {};
    // wired here, not in the generator, so a request aborted before iteration is still reported
    const onAbort = (): void => { call.aborted = true; };
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener('abort', onAbort, { once: true });
    return this.run(req, b, onAbort);
  }

  private async *run(req: TextRequest, b: FakeBehavior, onAbort: () => void): AsyncGenerator<TextEvent> {
    try {
      if (b.hang) {
        await new Promise<never>((_, reject) => {
          if (req.signal.aborted) return reject(abortError());
          req.signal.addEventListener('abort', () => reject(abortError()), { once: true });
        });
      }
      await sleep(b.firstTokenMs ?? 300, req.signal);
      if (b.failBeforeFirst) throw new FakeTextError('fake provider failure', '');
      if (b.empty) return;
      const text = b.text ?? `Ответ ${req.model}`;
      let sent = '';
      for (const word of text.match(/\S+\s*|\s+/g) ?? []) {
        if (sent && (b.tokenMs ?? 20) > 0) await sleep(b.tokenMs ?? 20, req.signal);
        if (req.signal.aborted) throw abortError();
        if (b.failAfterChars !== undefined && sent.length + word.length > b.failAfterChars) {
          const cut = word.slice(0, b.failAfterChars - sent.length);
          if (cut) { sent += cut; yield { type: 'delta', text: cut }; }
          throw new FakeTextError('fake provider failure', sent);
        }
        sent += word;
        yield { type: 'delta', text: word };
      }
      if (req.signal.aborted) throw abortError();
      const inChars = req.system.length + req.messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + (p.type === 'text' ? p.text.length : 0), 0), 0);
      yield { type: 'usage', in: inChars, out: sent.length };
    } finally {
      req.signal.removeEventListener('abort', onAbort);
    }
  }
}
