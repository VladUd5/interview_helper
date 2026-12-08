import { createServer, type RequestListener } from 'node:http';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAiText, TextStatusError } from '../src/providers/text-openai.js';
import { resolveRubRoute } from '../src/providers/rub-routes.js';

const dispose: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of dispose.splice(0).reverse()) await close(); });

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

async function server(handler: RequestListener): Promise<string> {
  const listener = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  dispose.push(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('No test address');
  return `http://127.0.0.1:${address.port}`;
}

describe('RUB-funded provider routes', () => {
  it('keeps operator keys tied to distinct TLS endpoints', () => {
    expect(resolveRubRoute('getapi', undefined, true)).toBe('https://api.getapi.trade/v1');
    expect(resolveRubRoute('getapi-ru', undefined, true)).toBe('https://api.getapi.ru/v1');
    expect(() => resolveRubRoute('polza', 'https://polza.ai.evil.test/api/v1', true)).toThrow();
    expect(() => resolveRubRoute('polza', 'https://polza.ai@evil.test/api/v1', true)).toThrow();
    expect(() => resolveRubRoute('polza', 'http://polza.ai/api/v1', true)).toThrow();
  });

  it('sends the selected model and image, excludes reasoning and supports visible content', async () => {
    let input: unknown;
    const url = await server(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      input = { authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) };
      res.end('data: {"choices":[{"delta":{"reasoning_content":"hidden","content":" "}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"visible"}}]}\n\n'
        + 'data: [DONE]\n\n');
    });
    const provider = new OpenAiText({ baseUrl: url, apiKey: 'test-fixture-key', log: pino({ level: 'silent' }), reasoning: false });
    dispose.push(() => provider.close());
    const response = await collect(provider.stream({
      model: 'vendor/exact', system: 'fixture', reasoning: 'off',
      messages: [{ role: 'user', parts: [{ type: 'image', mime: 'image/png', data: Buffer.from([1]) }] }],
      signal: new AbortController().signal,
    }));
    expect(response).toEqual([{ type: 'delta', text: 'visible' }]);
    expect(input).toMatchObject({ authorization: 'Bearer test-fixture-key', body: {
      model: 'vendor/exact', stream: true, messages: [{ role: 'system' }, { content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
      ] }],
    } });
    expect(input).not.toMatchObject({ body: { reasoning: expect.anything() } });
  });

  it('reports only a bounded HTTP status, never an upstream response or key', async () => {
    const url = await server((_req, res) => res.writeHead(429).end('private diagnostic'));
    const provider = new OpenAiText({ baseUrl: url, apiKey: 'test-fixture-key', log: pino({ level: 'silent' }) });
    dispose.push(() => provider.close());
    await expect(collect(provider.stream({
      model: 'fixture', system: '', reasoning: 'off', messages: [], signal: new AbortController().signal,
    }))).rejects.toEqual(new TextStatusError(429));
  });
});
