import { z } from 'zod';
import { createDirectReviewTransport, type ReviewFetch } from './direct-http.js';
import type { ReviewModel } from './model-generator.js';
import { PermanentReviewError } from './worker.js';

const MAX_OUTPUT_TOKENS = 8192;
const MAX_RESPONSE_BYTES = 512 * 1024;
const UNAVAILABLE = 'Local review model unavailable';
const REJECTED = 'Local review model rejected request';
const INVALID_RESPONSE = 'Invalid local review model response';

const completion = z.object({
  choices: z.tuple([z.object({
    finish_reason: z.literal('stop').optional(),
    message: z.object({
      content: z.string(),
      refusal: z.union([z.null(), z.literal('')]).optional(),
    }),
  })]).rest(z.unknown()),
});

/** Classify known sanitized review model/generator errors for heartbeat reporting without leaking details. */
export function classifyReviewModelError(error: unknown): string {
  if (error instanceof PermanentReviewError) {
    if (error.message === REJECTED) return 'model_rejected';
    if (error.message === INVALID_RESPONSE) return 'model_invalid_response';
    if (error.message === 'Invalid structured review result') return 'invalid_structured_output';
    return 'model_permanent_error';
  }
  if (error instanceof Error) {
    if (error.message === UNAVAILABLE) return 'model_unavailable';
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'model_timeout';
  }
  return 'model_unavailable';
}

/** Only a literal numeric loopback HTTP origin, without a path, query or fragment. */
export function validateReviewLoopbackOrigin(url: string): string {
  // Check the original spelling: URL parsing normalizes alternate IPv4 forms.
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?$/.exec(url);
  if (match?.[0] !== url || Number(match[1]) > 65_535) {
    throw new Error('Invalid review loopback URL');
  }
  return new URL(url).origin;
}

/** Loopback HTTP origin or the canonical internal Docker service origin `http://core[:port]`. */
export function validateReviewCoreOrigin(url: string): string {
  const internalCore = /^http:\/\/core(?::([1-9][0-9]{0,4}))?$/.exec(url);
  if (internalCore?.[0] === url && !(Number(internalCore[1]) > 65_535)) {
    return new URL(url).origin;
  }
  return validateReviewLoopbackOrigin(url);
}

/** Explicit HTTPS OpenAI-compatible base URL (no credentials, query, fragment or whitespace). */
export function validateReviewRemoteBaseUrl(url: string): string {
  if (!url || url !== url.trim() || /[\s@?#\p{Cc}]/u.test(url)) {
    throw new Error('Invalid review remote model URL');
  }
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Invalid review remote model URL');
  }
  const trimmed = url.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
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

const providerUsage = z.object({
  prompt_tokens: z.number().int().min(0).max(10_000_000),
  completion_tokens: z.number().int().min(0).max(10_000_000),
});

function decodeResponse(buffer: Buffer | null, onUsage: Parameters<ReviewModel>[0]['onUsage']): unknown {
  if (buffer !== null) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      const raw: unknown = JSON.parse(text);
      if (onUsage && raw && typeof raw === 'object' && 'usage' in raw) {
        const usage = providerUsage.safeParse(raw.usage);
        if (usage.success) onUsage({ inputTokens: usage.data.prompt_tokens, outputTokens: usage.data.completion_tokens });
      }
      const parsed = completion.safeParse(raw);
      if (parsed.success) {
        const content: unknown = JSON.parse(parsed.data.choices[0].message.content);
        if (content !== null && typeof content === 'object' && !Array.isArray(content)) return content;
      }
    } catch {
      // Never retain parser diagnostics containing the model's response.
    }
  }
  throw new PermanentReviewError(INVALID_RESPONSE);
}

function createOpenAiReviewModel(options: {
  endpoint: string; model: string; apiKey?: string; fetch?: ReviewFetch;
}): ReviewModel {
  const { endpoint, model, apiKey } = options;
  if (model.length === 0 || model !== model.trim() || /\p{Cc}/u.test(model)) {
    throw new Error('Invalid local review model name');
  }
  if (apiKey !== undefined && !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error('Invalid review model API key');
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const generate = async ({ instructions, source, outputSchema, maxOutputTokens = MAX_OUTPUT_TOKENS, onUsage }: Parameters<ReviewModel>[0],
    signal: AbortSignal, fetch: ReviewFetch): Promise<unknown> => {
    signal.throwIfAborted();
    const init = {
      method: 'POST',
      headers,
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
        max_tokens: Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS),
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
      throw new PermanentReviewError(REJECTED);
    }

    let buffer: Buffer | null;
    try {
      buffer = response.body && await readResponse(response.body, signal);
    } catch {
      signal.throwIfAborted();
      throw new Error(UNAVAILABLE);
    }
    signal.throwIfAborted();
    return decodeResponse(buffer, onUsage);
  };

  return async (request, signal) => {
    signal.throwIfAborted();
    if (options.fetch) return generate(request, signal, options.fetch);
    const transport = createDirectReviewTransport();
    try { return await generate(request, signal, transport.fetch); }
    finally { await transport.close(); }
  };
}

export function createLocalReviewModel(options: { url: string; model: string; fetch?: ReviewFetch }): ReviewModel {
  const endpoint = validateReviewLoopbackOrigin(options.url) + '/v1/chat/completions';
  return createOpenAiReviewModel({ endpoint, model: options.model, ...(options.fetch ? { fetch: options.fetch } : {}) });
}

export function createRemoteReviewModel(options: { url: string; model: string; apiKey: string; fetch?: ReviewFetch }): ReviewModel {
  const endpoint = validateReviewRemoteBaseUrl(options.url);
  return createOpenAiReviewModel({ endpoint, model: options.model, apiKey: options.apiKey, ...(options.fetch ? { fetch: options.fetch } : {}) });
}
