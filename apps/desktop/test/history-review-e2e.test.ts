import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { DesktopContextResponse, DesktopHistoryDetailResponse } from '@ia/shared';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { createContext, updateContext } from '../../core/src/contexts.js';
import { FIXED_CODE, SECRET, startCoreApp } from '../../core/test/helpers/app.js';
import { HttpCore } from '../../node/src/core/http-core.js';
import { buildNode } from '../../node/src/node.js';
import { FakeText } from '../../node/src/providers/text-fake.js';
import { validateReviewLoopbackOrigin } from '../../review-worker/src/local-model.js';
import type { NativeActiveMeeting, NativeMeetingRef } from '../../../tools/testclient/src/native.js';

type Args = Record<string, unknown>;
type Reply = { id: string; event: 'chunk' | 'result' | 'error'; value: unknown };
type Evidence = { eventId: string; quote: string; turnId: string; offsetMs: number };
type Review = { items: { kind: string; text: string; evidence: Evidence[] }[] };

const realModelEnabled = process.env.REVIEW_E2E_REAL_MODEL === '1';

function startRuntime(coreUrl: string, nodeAddress: string) {
  const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx',
    fileURLToPath(new URL('../runtime/worker.ts', import.meta.url))], {
    env: { ...process.env, IA_DESKTOP_CORE_URL: coreUrl, IA_DESKTOP_NODE_ADDR: nodeAddress,
      IA_DESKTOP_NODE_TLS: '0', IA_DESKTOP_CA_FILE: '' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.on('error', () => undefined); // EOF below reports a failed startup without a raw diagnostic.
  child.stdin.on('error', () => undefined);
  let nextId = 0;

  async function request(op: string, args: Args = {}): Promise<Reply> {
    const id = String(++nextId);
    child.stdin.write(JSON.stringify({ id, op, args }) + '\n');
    const timeout = new AbortController();
    const expired = delay(15_000, undefined, { signal: timeout.signal }).then(() => {
      throw new Error(`Desktop runtime timed out during ${op}`);
    });
    try {
      for (;;) {
        const line = await Promise.race([messages.next(), expired]);
        if (line.done) throw new Error(`Desktop runtime exited during ${op}`);
        const reply = JSON.parse(line.value) as Reply;
        expect(reply.id).toBe(id);
        if (reply.event !== 'chunk') return reply;
      }
    } finally { timeout.abort(); }
  }

  return {
    request,
    async result<T = unknown>(op: string, args?: Args): Promise<T> {
      const reply = await request(op, args);
      if (reply.event !== 'result') throw new Error(`Desktop runtime rejected ${op}: ${(reply.value as { code?: string })?.code}`);
      return reply.value as T;
    },
    async stop() {
      child.stdin.end();
      const kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
      try { await closed; } finally { clearTimeout(kill); }
    },
  };
}

async function localModel(respond: (source: string) => unknown) {
  const sources: string[] = [];
  let calls = 0;
  const rawBodies: string[] = [];
  let seenHeaders: object | undefined;
  const server = createServer(async (request, response) => {
    calls++;
    seenHeaders = request.headers;
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      rawBodies.push(rawBody);
      const { messages } = JSON.parse(rawBody) as { messages: { role: string; content: string }[] };
      const source = messages.find(message => message.role === 'user')?.content;
      if (!source) { response.writeHead(400).end(); return; }
      sources.push(source);
      const result = respond(source);
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
      }));
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback model address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    get rawBody() { return rawBodies.join('\n'); },
    get source() { return sources.join('\n'); },
    get headers() { return seenHeaders; },
    get calls() { return calls; },
    close: () => new Promise<void>((done, fail) => {
      server.close(error => error ? fail(error) : done());
      server.closeAllConnections();
    }),
  };
}

function startReviewService(coreUrl: string, workerSecret: string, modelUrl: string, modelName: string) {
  const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx',
    fileURLToPath(new URL('../../review-worker/src/main.ts', import.meta.url))], {
    env: { ...process.env, REVIEW_CORE_URL: coreUrl, REVIEW_WORKER_SECRET: workerSecret,
      REVIEW_MODEL_URL: modelUrl, REVIEW_MODEL_NAME: modelName,
      // The process must go direct even with inherited global proxy support enabled.
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:1',
      NO_PROXY: '', no_proxy: '' },
    stdio: 'ignore',
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('error', () => undefined);
  return {
    get exited() { return child.exitCode !== null || child.signalCode !== null; },
    async stop() {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
      try { await closed; } finally { clearTimeout(kill); }
    },
  };
}

function readRealModelConfig() {
  const { REVIEW_MODEL_URL: url, REVIEW_MODEL_NAME: name, TEST_DATABASE_URL: database } = process.env;
  if (!url || !name || !database?.trim()) {
    throw new Error('Set REVIEW_MODEL_URL, REVIEW_MODEL_NAME and a dedicated TEST_DATABASE_URL for the real-model test');
  }
  return { url: validateReviewLoopbackOrigin(url), name };
}

async function runReviewScenario(realModel?: ReturnType<typeof readRealModelConfig>) {
  const workerSecret = 'test-desktop-review-worker';
  const core = await startCoreApp({ listen: true, reviewWorkerSecret: workerSecret });
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  const node = buildNode({ core: httpCore, log: pino({ level: 'silent' }), env: { GRPC_PORT: '0', HTTP_PORT: '0' } });
  let runtime: ReturnType<typeof startRuntime> | undefined;
  let model: Awaited<ReturnType<typeof localModel>> | undefined;
  let reviewService: ReturnType<typeof startReviewService> | undefined;

  try {
    runtime = startRuntime(core.url, (await node.start()).addr);
    const email = 'desktop-review@example.test';
    const quote = 'план проверки';
    const question = `Как составить ${quote} выборки?`;
    const item = { kind: 'topic' as const, text: 'Проверка выборки' };
    if (!realModel) {
      model = await localModel(source => {
        const parsed = JSON.parse(source) as {
          stage?: string;
          segments?: { ref: string; type: string; text: string }[];
          quoteRegistry?: { ref: string; quote: string }[];
        };
        if (parsed.stage === 'chunk') {
          const event = parsed.segments?.find(entry => entry.type === 'request' && entry.text === question);
          if (!event) throw new Error('Question is missing from the model selection');
          return {
            items: [{ ...item, evidence: [{ ref: event.ref, quote }] }],
            questionCoverage: [], observedGaps: [], practiceTopics: [],
          };
        }
        const q = parsed.quoteRegistry?.find(entry => entry.quote.includes(quote));
        if (!q) throw new Error('Quote is missing from synthesis registry');
        return {
          items: [{ ...item, evidence: [{ ref: q.ref, quote }] }],
          questionCoverage: [], observedGaps: [], practiceTopics: [],
        };
      });
    }
    const summary = { state: 'ready', text: 'Синтетическая сводка встречи.' };
    const answer = 'Сначала проверить контрольную выборку.';
    const text = node.providers.text('fake');
    if (!(text instanceof FakeText)) throw new Error('Expected the local fake provider');
    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 0, text: answer };

    await core.allow(email);
    await runtime.result('request-code', { email });
    expect(await runtime.result('confirm-code', { email, code: FIXED_CODE })).toEqual({ signedIn: true });
    const { rows: [owner] } = await core.db.query<{ id: string }>('select id from users where email=$1', [email]);
    const userId = owner!.id;
    const defaultContext = { title: 'Original setup', text: 'First fixture context', terms: ['old'] };
    const chosenContext = { title: 'Practice setup', text: 'Pinned fixture context', terms: ['selection'] };
    const a = await createContext(core.db, userId, defaultContext);
    const b = await createContext(core.db, userId, chosenContext);
    const { context: stale } = await runtime.result<DesktopContextResponse>('context-activate', { id: a.id });
    const { context, contexts } = await runtime.result<DesktopContextResponse & { contexts: { id: string; active: boolean }[] }>(
      'context-activate', { id: b.id });
    expect(context).toMatchObject({ title: chosenContext.title });
    expect(context.revision).not.toBe(stale.revision);
    expect(contexts.filter(item => item.active).map(item => item.id)).toEqual([b.id]);
    const { startCommandLease } = await runtime.result<NativeActiveMeeting>('active');
    expect(await runtime.request('start', {
      opId: randomUUID(), commandLease: startCommandLease, contextRevision: stale.revision,
    })).toMatchObject({ event: 'error', value: { code: 'conflict' } });
    const meeting = await runtime.result<NativeMeetingRef>('start', {
      opId: randomUUID(), commandLease: startCommandLease, contextRevision: context.revision,
    });
    await updateContext(core.db, userId, b.id, { title: 'Changed while running', text: 'Future only', terms: ['different'] });
    const { rows: [pinned] } = await core.db.query('select session_snapshot from meetings where id=$1', [meeting.meetingId]);
    expect(pinned?.session_snapshot.context).toEqual({ text: chosenContext.text, terms: chosenContext.terms });
    const { meetingId, epoch, commandLease } = meeting;
    const args = { meetingId };
    const scope = { ...args, expectedEpoch: epoch, commandLease };
    expect(await runtime.result('ask', { ...scope, opId: randomUUID(), text: question })).toMatchObject({ complete: true });
    await runtime.result('end', { ...scope, opId: randomUUID() });
    await node.outbox.stop(); // Drain the real Node event stream before checking persisted history.

    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 0, text: summary.text };
    expect(await runtime.result('summarize', args)).toEqual(summary);
    const page = await runtime.result<DesktopHistoryDetailResponse>('history-detail', { ...args, limit: 1 });
    expect(page.meeting).toMatchObject({ id: meetingId, state: 'closed' });
    expect(page.events).toHaveLength(1);
    expect(page.nextCursor).toEqual(expect.any(String));

    expect(await runtime.result('history-review', args)).toEqual({ state: 'missing' });
    if (model) expect(model.calls).toBe(0);
    expect(await runtime.result('history-review-request', args)).toMatchObject({ state: 'worker_unavailable' });
    const endpoint = realModel ?? { url: model!.url, name: 'test-local-model' };
    const worker = startReviewService(core.url, workerSecret, endpoint.url, endpoint.name);
    reviewService = worker;
    const desktop = runtime;
    const requested = await vi.waitUntil(async () => {
      if (worker.exited) throw new Error('Local review worker exited early');
      const result = await desktop.result<{ state: string }>('history-review-request', args);
      return result.state === 'pending' ? result : undefined;
    }, { timeout: 10_000, interval: 150 });
    expect(requested).toMatchObject({ state: 'pending', reviewVersion: 2 });
    // The queue waits for the meeting to be quiet before handing out a lease.
    const review = await vi.waitUntil(async () => {
      if (worker.exited) throw new Error('Local review worker exited early');
      const result = await desktop.result<Review & { state: string }>('history-review', args);
      if (result.state === 'failed') throw new Error('Core rejected the local model result');
      return result.state === 'ready' ? result : undefined;
    }, { timeout: realModel ? 55_000 : 15_000, interval: 200 });
    expect(review).toMatchObject({ state: 'ready', meetingId });
    if (model) {
      expect(review.items).toMatchObject([{ ...item, evidence: [{ quote }] }]);
      expect(page.events[0]?.id).not.toBe(review.items[0]?.evidence[0]?.eventId);
      expect(model.calls).toBe(2);
      expect(model.source).toContain(question);
      expect(model.headers).not.toHaveProperty('authorization');
      expect(model.headers).not.toHaveProperty('x-review-worker-secret');
      for (const internal of [meetingId, review.items[0]?.evidence[0]?.eventId,
        review.items[0]?.evidence[0]?.turnId, workerSecret]) {
        expect(model.rawBody).not.toContain(internal);
      }
    }
    const evidenceList = review.items.flatMap(entry => entry.evidence);
    expect(evidenceList.length).toBeGreaterThan(0);
    const expectedSources = [['request', question]];
    if (realModel) expectedSources.push(['answer', answer], ['answer', summary.text]);
    for (const evidence of evidenceList) {
      const { event } = await runtime.result<{ event: { type: string; text: string } }>('history-event', {
        ...args, eventId: evidence.eventId,
      });
      expect(event).toMatchObject({ id: evidence.eventId, meetingId,
        turnId: evidence.turnId, at: meeting.startedAtUnixMs + evidence.offsetMs });
      expect(expectedSources).toContainEqual([event.type, event.text]);
      expect(event.text).toContain(evidence.quote);
    }
    expect(await runtime.result('history-summary', args)).toEqual(summary);
    expect(await runtime.result('history-detail', { ...args, limit: 1 })).toEqual(page);

    expect(await runtime.result('history-delete', args)).toEqual({ deleted: true });
    for (const op of ['history-event', 'history-review', 'history-summary', 'history-detail']) {
      expect(await runtime.request(op, { ...args, eventId: evidenceList[0]!.eventId })).toMatchObject({
        event: 'error', value: { code: 'not_found' },
      });
    }
    await runtime.result('sign-out');
    expect(await runtime.request('contexts')).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
  } finally {
    try {
      await reviewService?.stop();
      await model?.close();
      await runtime?.stop();
    } finally {
      try { await node.stop(); }
      finally { await httpCore.close(); await core.stop(); }
    }
  }
}

it('D12: desktop gets a review through the fixture model endpoint and opens its source outside the first page',
  () => runReviewScenario(), 45_000);

it.skipIf(!realModelEnabled)('D12: real on-host model returns an evidence-backed review of a synthetic meeting',
  () => runReviewScenario(readRealModelConfig()), 80_000);
