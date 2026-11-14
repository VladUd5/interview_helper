import type { TextProvider, TextRequest } from '../../src/providers/text.js';

/** Minimal text request for a model. */
export function req(model: string, signal: AbortSignal = new AbortController().signal): TextRequest {
  return { model, reasoning: 'off', system: '', messages: [], signal };
}

/** Reads a text stream to the end and returns the joined deltas; rejects with the stream's error. */
export async function collectText(t: TextProvider, model: string, signal?: AbortSignal): Promise<string> {
  let out = '';
  for await (const e of t.stream(req(model, signal))) if (e.type === 'delta') out += e.text;
  return out;
}
