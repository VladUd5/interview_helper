import type { Logger } from 'pino';
import type { TextModel } from '@ia/shared';
import type { TextProviders, TextRequest } from '../providers/text.js';
import type { MeterText } from './generation.js';
import type { Prompts } from './prompt.js';

/** Fixed by the design: the check answers one word. */
export const CLASSIFIER_MAX_TOKENS = 3;
const YES = /^\s*(yes|да)/i;

/**
 * Asks the fast model whether an utterance the rules could not judge is a question to the candidate.
 * Anything but an answer starting with "yes" or "да" in time (timeout, failure, abort) is false; the request is aborted then.
 */
export async function classify(a: {
  text: string; fast: TextModel; providers: TextProviders; prompts: Prompts; timeoutMs: number; signal?: AbortSignal;
  meter?: MeterText;
  /** Failures go here with the model key and the error class, never the text. */
  log?: Logger; meetingId?: string;
}): Promise<boolean> {
  const ac = new AbortController();
  const onAbort = (): void => ac.abort();
  if (a.signal?.aborted) return false;
  a.signal?.addEventListener('abort', onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      a.log?.debug({ meetingId: a.meetingId, model: a.fast.key }, 'model check timed out');
      ac.abort(); resolve(false);
    }, a.timeoutMs);
    ac.signal.addEventListener('abort', () => resolve(false), { once: true });
  });
  const ask = (async (): Promise<boolean> => {
    let answer = '';
    const req: TextRequest = {
      model: a.fast.model, reasoning: 'off', system: a.prompts.classifier,
      messages: [{ role: 'user', parts: [{ type: 'text', text: a.text }] }], maxTokens: CLASSIFIER_MAX_TOKENS, signal: ac.signal,
    };
    const stream = a.meter
      ? a.meter(a.fast, 'text', req, (r) => a.providers(a.fast.provider).stream(r))
      : a.providers(a.fast.provider).stream(req);
    for await (const ev of stream) if (ev.type === 'delta') answer += ev.text;
    return YES.test(answer);
  })().catch((err: unknown) => {
    if (!ac.signal.aborted) {
      a.log?.warn({ meetingId: a.meetingId, model: a.fast.key, error: err instanceof Error ? err.constructor.name : typeof err }, 'model check failed');
    }
    return false;
  });
  try {
    return await Promise.race([ask, cut]);
  } finally {
    clearTimeout(timer);
    a.signal?.removeEventListener('abort', onAbort);
    ac.abort();
  }
}
