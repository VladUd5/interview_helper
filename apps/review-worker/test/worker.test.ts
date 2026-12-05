import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewWorkerClient } from '../src/client.js';
import { EvidenceReviewWorker, PermanentReviewError } from '../src/worker.js';

const eventId = '075ca2f9-5872-418e-a2ee-baeb88dc8278';
const meetingId = '49fe1d01-4e2e-4a23-8ed7-2c2f92fa5b02';
const token = '3941a7ff-c0f1-4025-8fba-bf19ccf07870';
const source = {
  reviewVersion: 1,
  coverage: { storedEventsAtLeast: 1, includedEvents: 1, truncated: false, deliveryConfirmed: false },
  events: [{ eventId, text: 'Синтетическая реплика', type: 'utterance', lane: 'them', outcome: null,
    turnId: null, offsetMs: 10 }],
};
const claim = { job: { ...source, meetingId, token, closureId: '2026-12-04 08:00:00+00', inputRevision: '1' } };
const items = [{ kind: 'topic', text: 'Тестовая тема', evidence: [{ eventId, quote: 'Синтетическая реплика' }] }];
const options = { coreUrl: 'http://127.0.0.1:4567', secret: 'fake-test-secret' };

function fakeCore(claimResponse: unknown = claim, finishResponse: Response = Response.json({ accepted: true })) {
  return vi.fn<typeof fetch>(async (url) => String(url).endsWith('/claim') ? Response.json(claimResponse) : finishResponse);
}

function buildWorker(fetch: typeof globalThis.fetch, generate: ConstructorParameters<typeof EvidenceReviewWorker>[0]['generate'],
  generatorTimeoutMs?: number) {
  return new EvidenceReviewWorker({ client: new ReviewWorkerClient({ ...options, fetch }), generate, generatorTimeoutMs });
}

afterEach(() => vi.useRealTimers());

describe('evidence review worker', () => {
  it('submits one result using only the allowlisted source as generator input', async () => {
    const fetch = fakeCore({ job: { ...claim.job, secret: 'unrelated',
      events: [{ ...source.events[0], fileKey: 'unrelated' }] } });
    const generate = vi.fn(async () => items);

    await expect(buildWorker(fetch, generate).runOnce()).resolves.toBe('finished');
    expect(generate).toHaveBeenCalledExactlyOnceWith(source, expect.any(AbortSignal));
    expect(fetch.mock.calls.map(([url, request]) => [String(url), JSON.parse(String(request?.body))])).toEqual([
      [`${options.coreUrl}/internal/review-worker/claim`, {}],
      [`${options.coreUrl}/internal/review-worker/finish`, { meetingId, token, outcome: 'completed', items }],
    ]);
    for (const [, request] of fetch.mock.calls) {
      expect(request).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
      const headers = new Headers(request?.headers);
      expect(headers.get('x-review-worker-secret')).toBe(options.secret);
      expect(headers.has('authorization')).toBe(false);
      expect(headers.has('x-node-secret')).toBe(false);
    }
  });

  it('leaves an empty queue idle', async () => {
    const fetch = fakeCore({ job: null });
    const generate = vi.fn(async () => items);
    await expect(buildWorker(fetch, generate).runOnce()).resolves.toBe('idle');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });

  it('omits unknown legacy attribution without discarding otherwise valid event text', async () => {
    const fetch = fakeCore({ job: { ...claim.job, events: [{ ...source.events[0], lane: 'legacy', outcome: 'legacy' }] } });
    const generate = vi.fn(async () => items);
    await expect(buildWorker(fetch, generate).runOnce()).resolves.toBe('finished');
    expect(generate).toHaveBeenCalledExactlyOnceWith({
      ...source, events: [{ ...source.events[0], lane: null, outcome: null }],
    }, expect.any(AbortSignal));
  });

  it.each([
    [new PermanentReviewError('DO NOT FORWARD'), 'failed'],
    [new Error('DO NOT FORWARD'), 'retryable'],
  ])('reports a generator error as the corresponding outcome without its contents', async (error, outcome) => {
    const fetch = fakeCore();
    await buildWorker(fetch, async () => { throw error; }).runOnce();
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ meetingId, token, outcome });
  });

  it('classifies invalid generator output as failed without forwarding it', async () => {
    const fetch = fakeCore();
    await buildWorker(fetch, async () => [{ ...items[0], text: 'x'.repeat(1001) }]).runOnce();
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ meetingId, token, outcome: 'failed' });
  });

  it('does not generate again or repeat a finish whose response was lost', async () => {
    const fetch = fakeCore(claim, new Response('DO NOT FORWARD', { status: 503 }));
    const generate = vi.fn(async () => items);
    await expect(buildWorker(fetch, generate).runOnce()).rejects.toThrow('Core review worker request failed');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('reports a conclusively rejected lease as stale', async () => {
    const fetch = fakeCore(claim, Response.json({ accepted: false }));
    await expect(buildWorker(fetch, async () => items).runOnce()).resolves.toBe('stale');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('signals generator timeout, retries via Core, and does not start a job while the adapter is still running', async () => {
    vi.useFakeTimers();
    const fetch = fakeCore();
    let generationSignal: AbortSignal | undefined;
    const worker = buildWorker(fetch, (_input, signal) => {
      generationSignal = signal;
      return new Promise(() => {});
    }, 25);
    const attempt = worker.runOnce();
    await vi.advanceTimersByTimeAsync(25);
    await expect(attempt).resolves.toBe('finished');
    expect(generationSignal?.aborted).toBe(true);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ meetingId, token, outcome: 'retryable' });
    await expect(worker.runOnce()).resolves.toBe('idle');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancels an active generation on shutdown without submitting it', async () => {
    const fetch = fakeCore();
    const controller = new AbortController();
    const worker = buildWorker(fetch, async (_input, signal) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      return items;
    });
    await expect(worker.runOnce(controller.signal)).resolves.toBe('stopped');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('backs off on Core failure and stops polling immediately on shutdown', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error('DO NOT FORWARD'); });
    const controller = new AbortController();
    const task = buildWorker(fetch, async () => items).run(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    controller.abort();
    await task;
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('Core review worker client', () => {
  it.each(['http://core.internal', 'https://user:password@core.internal', 'https://core.internal/path',
    'https://core.internal/?secret=oops', 'https://core.internal/#fragment', 'file:///tmp/core'])('rejects unsafe URLs: %s', (coreUrl) => {
    expect(() => new ReviewWorkerClient({ ...options, coreUrl })).toThrow('Invalid Core review worker configuration');
  });

  it('can use explicitly configured HTTPS without contacting an external service in the test', async () => {
    const fetch = fakeCore({ job: null });
    const client = new ReviewWorkerClient({ ...options, coreUrl: 'https://core.internal:4567', fetch });
    await expect(client.claim(new AbortController().signal)).resolves.toBeNull();
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://core.internal:4567/internal/review-worker/claim');
  });

  it('rejects a response body larger than the Core claim limit before passing it to the generator', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ ...claim, payload: 'x'.repeat(250_000) })));
    const generate = vi.fn(async () => items);
    await expect(buildWorker(fetch, generate).runOnce()).rejects.toThrow('Core review worker request failed');
    expect(generate).not.toHaveBeenCalled();
  });

  it('aborts a Core response stream that never finishes', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream()));
    const client = new ReviewWorkerClient({ ...options, fetch });
    const assertion = expect(client.claim(new AbortController().signal)).rejects.toThrow('Core review worker request failed');
    await vi.advanceTimersByTimeAsync(4000);
    await assertion;
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
