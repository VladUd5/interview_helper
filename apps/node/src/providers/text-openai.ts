import type { Logger } from 'pino';
import { Agent, request } from 'undici';
import type { Reasoning } from '@ia/shared';
import type { ChatPart, TextEvent, TextProvider, TextRequest } from './text.js';

const KEEP_ALIVE_MS = 60_000;
const WARM_TIMEOUT_MS = 5_000;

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
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { code?: number | string };
}

/** Chat completions over an OpenAI-compatible HTTP API with SSE streaming. */
export class OpenAiText implements TextProvider {
  private readonly agent = new Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly log: Logger;

  constructor(a: { baseUrl: string; apiKey: string; log: Logger }) {
    this.baseUrl = a.baseUrl.replace(/\/+$/, ''); this.apiKey = a.apiKey; this.log = a.log;
  }

  async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
    req.signal.throwIfAborted();
    const body = JSON.stringify({
      model: req.model, stream: true, stream_options: { include_usage: true },
      ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
      messages: [
        { role: 'system', content: req.system },
        ...req.messages.map((m) => ({ role: m.role, content: m.parts.map(part) })),
      ],
      ...reasoningParam(req.reasoning),
    });
    const res = await request(`${this.baseUrl}/chat/completions`, {
      method: 'POST', dispatcher: this.agent, signal: req.signal, body,
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      await res.body.dump().catch(() => {});
      this.log.warn({ model: req.model, status: res.statusCode }, 'text provider returned an error status');
      throw new Error(`Text provider answered with status ${res.statusCode}`);
    }
    // Line-based SSE: the aggregator sends one JSON per `data:` line and `:` comment keep-alives, so no event assembly is needed.
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    const handle = (line: string): TextEvent[] => {
      if (!line.startsWith('data:')) return [];
      const data = line.slice(5).trim();
      if (data === '[DONE]') { done = true; return []; }
      let chunk: Chunk;
      try { chunk = JSON.parse(data) as Chunk; } catch { throw new Error('Text provider sent an unreadable stream chunk'); }
      if (chunk.error) throw new Error(`Text provider reported an error in the stream (code ${chunk.error.code ?? 'unknown'})`);
      const out: TextEvent[] = [];
      const text = chunk.choices?.[0]?.delta?.content;
      if (text) out.push({ type: 'delta', text });
      if (chunk.usage) out.push({ type: 'usage', in: chunk.usage.prompt_tokens ?? 0, out: chunk.usage.completion_tokens ?? 0 });
      return out;
    };
    // After DONE the body is still read to its end, so the connection goes back to the pool.
    for await (const bytes of res.body) {
      buf += decoder.decode(bytes as Buffer, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!done) yield* handle(line);
      }
    }
    buf += decoder.decode();
    if (buf && !done) yield* handle(buf.replace(/\r$/, ''));
    if (!done) throw new Error('Text provider stream ended without DONE');
  }

  /** Opens the connection ahead of the first request; never throws. */
  async warm(): Promise<void> {
    try {
      const res = await request(`${this.baseUrl}/models`, {
        method: 'GET', dispatcher: this.agent, signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
        headers: { authorization: `Bearer ${this.apiKey}` },
      });
      // the whole list is read inside the timeout: a partly read body would destroy the connection this call is meant to keep
      for await (const _ of res.body) { /* drain */ }
    } catch (e) {
      this.log.debug({ error: e instanceof Error ? e.constructor.name : typeof e }, 'text provider warm-up failed');
    }
  }

  /** Closes pooled connections. */
  async close(): Promise<void> { await this.agent.close(); }
}
