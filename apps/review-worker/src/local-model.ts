import { z } from 'zod';
import { createDirectReviewTransport, type ReviewFetch } from './direct-http.js';
import type { ReviewModel } from './model-generator.js';
import { PermanentReviewError } from './worker.js';

const MAX_OUTPUT_TOKENS = 8192;
const MAX_RESPONSE_BYTES = 512 * 1024;
const UNAVAILABLE = 'Local review model unavailable';

const completion = z.object({
  choices: z.tuple([z.object({
    finish_reason: z.literal('stop').optional(),
    message: z.object({
      content: z.string(),
      refusal: z.null().optional(),
    }),
  })]).rest(z.unknown()),
});

/** Only a literal numeric loopback HTTP origin, without a path, query or fragment. */
export function validateReviewLoopbackOrigin(url: string): string {
  // Check the original spelling: URL parsing normalizes alternate IPv4 forms.
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?$/.exec(url);
  if (match?.[0] !== url || Number(match[1]) > 65_535) {
    throw new Error('Invalid review loopback URL');
  }
  return new URL(url).origin;
}

async function readResponse(body: NonNullable<Response['body']>, signal: AbortSignal): Promise<Buffer | null> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const buffer = Buffer.allocUnsafe(MAX_RESPONSE_BYTES);
    let length = 0;
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return buffer.subarray(0, length);
      if (length + value.byteLength > MAX_RESPONSE_BYTES) return null;
      buffer.set(value, length);
      length += value.byteLength;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) cancel();
    reader.releaseLock();
  }
}

function decodeResponse(buffer: Buffer | null): unknown {
  if (buffer !== null) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      const parsed = completion.safeParse(JSON.parse(text));
      if (parsed.success) {
        const content: unknown = JSON.parse(parsed.data.choices[0].message.content);
        if (content !== null && typeof content === 'object' && !Array.isArray(content)) return content;
      }
    } catch {
      // Never retain parser diagnostics containing the model's response.
    }
  }
  throw new PermanentReviewError('Invalid local review model response');
}

export function createLocalReviewModel(options: { url: string; model: string; fetch?: ReviewFetch }): ReviewModel {
  const endpoint = validateReviewLoopbackOrigin(options.url) + '/v1/chat/completions';
  const { model } = options;
  if (model.length === 0 || model !== model.trim() || /\p{Cc}/u.test(model)) {
    throw new Error('Invalid local review model name');
  }
  const generate = async ({ instructions, source, outputSchema }: Parameters<ReviewModel>[0],
    signal: AbortSignal, fetch: ReviewFetch): Promise<unknown> => {
    signal.throwIfAborted();
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: source },
        ],
        stream: false,
        max_tokens: MAX_OUTPUT_TOKENS,
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'evidence_review', strict: true, schema: outputSchema },
        },
      }),
    } as const;

    let response: Awaited<ReturnType<ReviewFetch>>;
    try {
      response = await fetch(endpoint, init);
    } catch {
      signal.throwIfAborted();
      throw new Error(UNAVAILABLE);
    }
    if (!response.ok || signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new Error(UNAVAILABLE);
      }
      throw new PermanentReviewError('Local review model rejected request');
    }

    let buffer: Buffer | null;
    try {
      buffer = response.body && await readResponse(response.body, signal);
    } catch {
      signal.throwIfAborted();
      throw new Error(UNAVAILABLE);
    }
    signal.throwIfAborted();
    return decodeResponse(buffer);
  };

  return async (request, signal) => {
    signal.throwIfAborted();
    if (options.fetch) return generate(request, signal, options.fetch);
    const transport = createDirectReviewTransport();
    try { return await generate(request, signal, transport.fetch); }
    finally { await transport.close(); }
  };
}
