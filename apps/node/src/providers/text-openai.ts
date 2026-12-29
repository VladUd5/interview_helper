import type { Logger } from 'pino';
import { Agent, request } from 'undici';
import type { Reasoning } from '@ia/shared';
import type { ChatPart, TextEvent, TextProvider, TextRequest } from './text.js';

const KEEP_ALIVE_MS = 60_000;
const HEADERS_TIMEOUT_MS = 30_000;
const BODY_TIMEOUT_MS = 30_000;
const STREAM_IDLE_TIMEOUT_MS = 30_000;
const STREAM_MAX_DURATION_MS = 120_000;
const DONE_DRAIN_TIMEOUT_MS = 2_000;
const WARM_TIMEOUT_MS = 5_000;
const WARM_CACHE_MS = 15_000;
const MAX_SSE_BUFFER = 2 * 1024 * 1024;
const MAX_MODELS_PROBE_BYTES = 8 * 1024 * 1024;

export class TextStatusError extends Error {
  constructor(readonly status: number) { super(`Text provider answered with status ${status}`); }
}

function discardBody(body: Awaited<ReturnType<typeof request>>['body']): void {
  body.once('error', () => {}); // undici emits AbortError when the body is deliberately discarded
  body.destroy();
}

/** The only place where a reasoning level becomes request fields (OpenRouter format, `effort: "none"` switches it off). */
export function reasoningParam(r: Reasoning): object {
  return { reasoning: { effort: r === 'off' ? 'none' : r } };
}

function part(p: ChatPart): object {
  if (p.type === 'text') return { type: 'text', text: p.text };
  return { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data.toString('base64')}` } };
}

interface Chunk {
  choices?: { delta?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number } | null;
  error?: { code?: number | string };
}

/** Chat completions over an OpenAI-compatible HTTP API with SSE streaming. */
export class OpenAiText implements TextProvider {
  private readonly agent: Agent;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly log: Logger;
  private readonly sendReasoning: boolean;
  private readonly probePath: string;
  private readonly streamIdleMs: number;
  private readonly maxStreamMs: number;
  private readonly doneDrainMs: number;
  private warming?: Promise<{ rttMs: number | null; at: number }>;
  private warmResult?: { rttMs: number | null; at: number };
  private warmedAt = -Infinity;
  private readonly noOffReasoningModels = new Set<string>();
  private readonly lifecycle = new AbortController();

  constructor(a: {
    baseUrl: string; apiKey: string; log: Logger; reasoning?: boolean; probePath?: string;
    headersTimeoutMs?: number; bodyTimeoutMs?: number;
    streamIdleMs?: number; maxStreamMs?: number; doneDrainMs?: number;
  }) {
    this.baseUrl = a.baseUrl.replace(/\/+$/, ''); this.apiKey = a.apiKey; this.log = a.log;
    this.sendReasoning = a.reasoning ?? true;
    this.probePath = a.probePath ? (a.probePath.startsWith('/') ? a.probePath : `/${a.probePath}`) : '/models';
    this.streamIdleMs = a.streamIdleMs ?? STREAM_IDLE_TIMEOUT_MS;
    this.maxStreamMs = a.maxStreamMs ?? STREAM_MAX_DURATION_MS;
    this.doneDrainMs = a.doneDrainMs ?? DONE_DRAIN_TIMEOUT_MS;
    this.agent = new Agent({
      keepAliveTimeout: KEEP_ALIVE_MS,
      keepAliveMaxTimeout: KEEP_ALIVE_MS,
      headersTimeout: a.headersTimeoutMs ?? HEADERS_TIMEOUT_MS,
      bodyTimeout: a.bodyTimeoutMs ?? BODY_TIMEOUT_MS,
    });
  }

  async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
    req.signal.throwIfAborted();
    const effectiveReasoning: Reasoning = this.sendReasoning && req.reasoning === 'off' && this.noOffReasoningModels.has(req.model)
      ? 'low'
      : req.reasoning;
    const makeBody = (reasoning: Reasoning): string => JSON.stringify({
      model: req.model, stream: true, stream_options: { include_usage: true },
      ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
      messages: [
        { role: 'system', content: req.system },
        ...req.messages.map((m) => ({ role: m.role, content: m.parts.map(part) })),
      ],
      ...(this.sendReasoning ? reasoningParam(reasoning) : {}),
    });
    const streamAc = new AbortController();
    const signal = AbortSignal.any([req.signal, this.lifecycle.signal, streamAc.signal]);
    let idleTimer: NodeJS.Timeout | undefined;
    let doneTimer: NodeJS.Timeout | undefined;
    const maxTimer = setTimeout(() => streamAc.abort(new Error('Text provider stream exceeded max duration')), this.maxStreamMs);
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => streamAc.abort(new Error('Text provider stream timed out')), this.streamIdleMs);
    };
    armIdle();
    try {
      const send = (reasoning: Reasoning) => request(`${this.baseUrl}/chat/completions`, {
        method: 'POST', dispatcher: this.agent, signal, body: makeBody(reasoning),
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      let res = await send(effectiveReasoning);
      if (res.statusCode === 400 && this.sendReasoning && effectiveReasoning === 'off') {
        discardBody(res.body);
        this.log.warn({ model: req.model, status: 400 }, 'text provider rejected reasoning=none; retrying with reasoning=low');
        res = await send('low');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (this.noOffReasoningModels.size >= 64) {
            const oldest = this.noOffReasoningModels.values().next().value;
            if (oldest !== undefined) this.noOffReasoningModels.delete(oldest);
          }
          this.noOffReasoningModels.add(req.model);
        }
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        discardBody(res.body);
        this.log.warn({ model: req.model, status: res.statusCode }, 'text provider returned an error status');
        throw new TextStatusError(res.statusCode);
      }
      // Line-based SSE: the aggregator sends one JSON per `data:` line and `:` comment keep-alives, so no event assembly is needed.
      const decoder = new TextDecoder();
      let buf = '';
      let done = false;
      let visible = false;
      const onDone = () => {
        if (done) return;
        done = true;
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        doneTimer = setTimeout(() => discardBody(res.body), this.doneDrainMs);
      };
      const handle = (line: string): TextEvent[] => {
        if (!line.startsWith('data:')) return [];
        const data = line.slice(5).trim();
        if (data === '[DONE]') { onDone(); return []; }
        armIdle();
        let chunk: Chunk;
        try { chunk = JSON.parse(data) as Chunk; } catch { throw new Error('Text provider sent an unreadable stream chunk'); }
        if (chunk?.error) {
          const code = chunk.error.code;
          if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) throw new TextStatusError(code);
          throw new Error('Text provider reported an error in the stream');
        }
        if (!chunk || typeof chunk !== 'object') throw new Error('Text provider sent an unreadable stream chunk');
        const out: TextEvent[] = [];
        const text = chunk.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text && (visible || text.trim())) {
          visible = true;
          out.push({ type: 'delta', text });
        }
        const input = chunk.usage?.prompt_tokens;
        const output = chunk.usage?.completion_tokens;
        const rawCost = chunk.usage?.cost;
        const cost = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : undefined;
        if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0
          && typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
          out.push({ type: 'usage', in: input, out: output, ...(cost !== undefined ? { cost } : {}) });
        }
        return out;
      };
      // After DONE the body is drained briefly so the connection can return to the pool without hanging forever.
      try {
        for await (const bytes of res.body) {
          if (done) continue;
          buf += decoder.decode(bytes as Buffer, { stream: true });
          if (buf.length > MAX_SSE_BUFFER) throw new Error('Text provider stream frame is too large');
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (!done) yield* handle(line);
          }
        }
      } catch (err) {
        if (done && !req.signal.aborted && !this.lifecycle.signal.aborted) {
          return;
        }
        throw err;
      }
      buf += decoder.decode();
      if (buf && !done) yield* handle(buf.replace(/\r$/, ''));
      if (!done) throw new Error('Text provider stream ended without DONE');
    } finally {
      clearTimeout(maxTimer);
      clearTimeout(idleTimer);
      clearTimeout(doneTimer);
    }
  }

  /** Coalesce warmups and on-demand transport measurements for a provider connection. */
  async warm(): Promise<void> { await this.transportProbe(); }

  transportProbe(): Promise<{ rttMs: number | null; at: number }> {
    if (this.warming) return this.warming;
    if (this.warmResult && performance.now() - this.warmedAt < WARM_CACHE_MS) return Promise.resolve(this.warmResult);
    if (this.lifecycle.signal.aborted) return Promise.resolve({ rttMs: null, at: Date.now() });
    this.warmedAt = performance.now();
    this.warming = this.warmConnection().then((result) => (this.warmResult = result))
      .finally(() => { this.warming = undefined; });
    return this.warming;
  }

  private async warmConnection(): Promise<{ rttMs: number | null; at: number }> {
    const start = performance.now();
    try {
      const res = await request(`${this.baseUrl}${this.probePath}`, {
        method: 'GET', dispatcher: this.agent,
        signal: AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(WARM_TIMEOUT_MS)]),
        headers: { authorization: `Bearer ${this.apiKey}` },
      });
      if (res.statusCode !== 200) { discardBody(res.body); return { rttMs: null, at: Date.now() }; }
      let size = 0;
      for await (const bytes of res.body) {
        size += (bytes as Buffer).length;
        if (size > MAX_MODELS_PROBE_BYTES) { discardBody(res.body); return { rttMs: null, at: Date.now() }; }
      }
      return { rttMs: Math.round(performance.now() - start), at: Date.now() };
    } catch {
      return { rttMs: null, at: Date.now() };
    }
  }

  /** Closes pooled connections and cancels an outstanding warmup. */
  async close(): Promise<void> { this.lifecycle.abort(); await this.agent.close(); }
}
