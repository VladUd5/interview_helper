import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import { expect, it } from 'vitest';
import { createGrpcServer } from '../../node/src/compat/server.js';

type Reply = { id: string; event: 'result' | 'error'; value: unknown };
const profiles = {
  choices: { speech: 'speech-default', text: 'codex-medium', vision: null },
  defaults: { speech: 'speech-default', text: 'codex-medium', vision: 'fake-vision' },
  models: [
    { key: 'speech-default', kind: 'speech', title: 'Speech', provider: 'speech-provider', reasoning: 'off' },
    { key: 'codex-medium', kind: 'text', title: 'Codex', provider: 'codex-local', reasoning: 'medium' },
    { key: 'codex-high', kind: 'text', title: 'Codex', provider: 'codex-local', reasoning: 'high' },
    { key: 'fake-vision', kind: 'vision', title: 'Local image', provider: 'fake', reasoning: 'off' },
  ],
};

async function setup(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const http = createServer(handler);
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve); });
  let finishStart: grpc.sendUnaryData<object> | undefined;
  let enteredStart!: () => void;
  const startEntered = new Promise<void>(resolve => { enteredStart = resolve; });
  const server = createGrpcServer({}, {
    confirmLoginCode: ((_call, callback) => callback(null, { accessToken: 'local-private-token' })) as grpc.UntypedHandleCall,
    startSession: ((_call, callback) => { finishStart = callback; enteredStart(); }) as grpc.UntypedHandleCall,
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(),
    (error, value) => error ? reject(error) : resolve(value)));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Expected local port');
  const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx',
    fileURLToPath(new URL('../runtime/worker.ts', import.meta.url))], {
    env: { ...process.env, IA_DESKTOP_CORE_URL: `http://127.0.0.1:${address.port}`, IA_DESKTOP_NODE_ADDR: `127.0.0.1:${port}`, IA_DESKTOP_NODE_TLS: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<string, (reply: Reply) => void>();
  const replies: Reply[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const reply = JSON.parse(line) as Reply;
    replies.push(reply);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  let next = 0;
  const request = (op: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const id = String(++next);
    return new Promise(resolve => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ id, op, args }) + '\n');
    });
  };
  return {
    request, replies, startEntered,
    finishStart: () => finishStart?.(null, {}),
    login: () => request('confirm-code', { email: 'local@example.test', code: '123456' }),
    close: async () => {
      child.kill();
      lines.close();
      server.forceShutdown();
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    },
  };
}

it('runtime authenticates model reads and saves only the requested profile through account HTTP', async () => {
  const received: { method: string; path: string; authorization: string; body: string }[] = [];
  const runtime = await setup((request, response) => {
    let body = '';
    request.on('data', chunk => { body += String(chunk); });
    request.on('end', () => {
      received.push({ method: request.method!, path: request.url!, authorization: request.headers.authorization!, body });
      response.setHeader('content-type', 'application/json');
      const saved = request.method === 'PUT' ? JSON.parse(body) as { kind: keyof typeof profiles.choices; key: string } : undefined;
      response.end(JSON.stringify(saved ? { ...profiles, choices: { ...profiles.choices, [saved.kind]: saved.key } } : profiles));
    });

  });
  try {
    expect(await runtime.request('models')).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
    expect(received).toHaveLength(0);
    expect(await runtime.login()).toMatchObject({ event: 'result' });
    expect(await runtime.request('models')).toMatchObject({ event: 'result', value: profiles });
    expect(await runtime.request('models-set', { kind: 'text', key: 'codex-high' })).toMatchObject({
      event: 'result', value: { choices: { speech: 'speech-default', text: 'codex-high', vision: null } },
    });
    expect(await runtime.request('models-set', { kind: 'speech', key: 'speech-default' })).toMatchObject({
      event: 'result', value: { choices: { speech: 'speech-default', text: 'codex-medium', vision: null } },
    });
    expect(received).toEqual([
      { method: 'GET', path: '/desktop/v1/models', authorization: 'Bearer local-private-token', body: '' },
      { method: 'PUT', path: '/desktop/v1/models', authorization: 'Bearer local-private-token', body: '{"kind":"text","key":"codex-high"}' },
      { method: 'PUT', path: '/desktop/v1/models', authorization: 'Bearer local-private-token', body: '{"kind":"speech","key":"speech-default"}' },
    ]);
    expect(JSON.stringify(runtime.replies)).not.toContain('local-private-token');
    expect(await runtime.request('models-set', { kind: 'audio', key: 'codex-high' })).toMatchObject({ event: 'error', value: { code: 'invalid' } });
    expect(received).toHaveLength(3);
  } finally { await runtime.close(); }
}, 15_000);

it('runtime lists and activates only the authenticated desktop context routes', async () => {
  const received: { method: string; path: string; authorization: string }[] = [];
  const runtime = await setup((request, response) => {
    received.push({ method: request.method!, path: request.url!, authorization: request.headers.authorization! });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.method === 'POST'
      ? { context: { title: 'Selected', revision: 'revision-2' } }
      : { contexts: [{ id: '123e4567-e89b-42d3-a456-426614174000', title: 'Selected', active: true }] }));
  });
  try {
    await runtime.login();
    expect(await runtime.request('contexts')).toMatchObject({ event: 'result', value: { contexts: [{ active: true }] } });
    expect(await runtime.request('context-activate', { id: '123e4567-e89b-42d3-a456-426614174000' }))
      .toMatchObject({ event: 'result', value: { context: { revision: 'revision-2' } } });
    expect(received).toEqual([
      { method: 'GET', path: '/desktop/v1/contexts', authorization: 'Bearer local-private-token' },
      { method: 'POST', path: '/desktop/v1/contexts/123e4567-e89b-42d3-a456-426614174000/activate', authorization: 'Bearer local-private-token' },
    ]);
    expect(await runtime.request('context-activate', { id: '../bad' })).toMatchObject({ event: 'error', value: { code: 'invalid' } });
  } finally { await runtime.close(); }
}, 15_000);

it('runtime never reports a rejected save as success or exposes the server body', async () => {
  const runtime = await setup((_request, response) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end('{"error":"private-server-diagnostic"}');
  });
  try {
    await runtime.login();
    expect(await runtime.request('models-set', { kind: 'text', key: 'missing' })).toMatchObject({ event: 'error', value: { code: 'invalid' } });
    expect(JSON.stringify(runtime.replies)).not.toContain('private-server-diagnostic');
  } finally { await runtime.close(); }
}, 15_000);

it('runtime rejects a profile mutation during start and rejects start during a pending mutation', async () => {
  let release!: () => void;
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  let httpCount = 0;
  const runtime = await setup((_request, response) => {
    httpCount++;
    release = () => response.end(JSON.stringify(profiles));
    entered();
  });
  const startArgs = { commandLease: 'local-lease', opId: 'local-op', contextRevision: 'local-revision' };
  try {
    await runtime.login();
    const starting = runtime.request('start', startArgs);
    await runtime.startEntered;
    expect(await runtime.request('models-set', { kind: 'text', key: 'codex-high' })).toMatchObject({ event: 'error', value: { code: 'busy' } });
    expect(httpCount).toBe(0);
    runtime.finishStart();
    await starting;
    const saving = runtime.request('models-set', { kind: 'text', key: 'codex-high' });
    await reached;
    expect(await runtime.request('start', startArgs)).toMatchObject({ event: 'error', value: { code: 'busy' } });
    release();
    expect(await saving).toMatchObject({ event: 'result', value: profiles });
  } finally { await runtime.close(); }
}, 15_000);

it('runtime cancels a model save on logout and never delivers a stale success', async () => {
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const runtime = await setup((_request, _response) => { entered(); });
  try {
    await runtime.login();
    const saving = runtime.request('models-set', { kind: 'vision', key: 'fake-vision' });
    await reached;
    expect(await runtime.request('sign-out')).toMatchObject({ event: 'result', value: { signedIn: false } });
    expect(await saving).toMatchObject({ event: 'error', value: { code: 'cancelled' } });
    expect(await runtime.request('models')).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
  } finally { await runtime.close(); }
}, 15_000);

it('runtime preserves opaque catalogue keys instead of trimming or applying an undocumented length limit', async () => {
  const received: string[] = [];
  const runtime = await setup((request, response) => {
    let body = '';
    request.on('data', chunk => { body += String(chunk); });
    request.on('end', () => { received.push(JSON.parse(body).key); response.end(JSON.stringify(profiles)); });
  });
  try {
    await runtime.login();
    expect(await runtime.request('models-set', { kind: 'text', key: '  codex-high  ' })).toMatchObject({ event: 'result' });
    expect(received[0]).toBe('  codex-high  ');
    expect(await runtime.request('models-set', { kind: 'text', key: 'k'.repeat(256) })).toMatchObject({ event: 'result' });
    expect(received[1]).toHaveLength(256);
  } finally { await runtime.close(); }
}, 15_000);

it('runtime authenticates review and source requests without changing the summary route', async () => {
  const base = '/desktop/v1/history/meeting%2F%3F%23';
  const args = { meetingId: 'meeting/?#', token: 'ignored-renderer-token' };
  const received: { method: string | undefined; path: string | undefined; authorization: string | undefined }[] = [];
  const runtime = await setup((request, response) => {
    received.push({ method: request.method, path: request.url, authorization: request.headers.authorization });
    response.setHeader('content-type', 'application/json');
    if (request.url === base + '/review') {
      response.end(JSON.stringify({ state: request.method === 'POST' ? 'pending' : 'missing' }));
    } else if (request.url === base + '/events/event%2F%3F%23') {
      response.end(JSON.stringify({ event: { id: 'event/?#', type: 'utterance', text: 'Evidence' } }));
    } else if (request.url === base + '/summary') {
      response.end(JSON.stringify({ summary: { text: 'Legacy summary' } }));
    } else {
      response.statusCode = 404;
      response.end('{"error":"private-server-diagnostic"}');
    }
  });
  try {
    expect(await runtime.request('history-review', args)).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
    expect(received).toHaveLength(0);
    await runtime.login();
    expect(await runtime.request('history-review', args)).toMatchObject({ event: 'result', value: { state: 'missing' } });
    expect(await runtime.request('history-review-request', args)).toMatchObject({ event: 'result', value: { state: 'pending' } });
    expect(await runtime.request('history-event', { ...args, eventId: 'event/?#' })).toMatchObject({
      event: 'result', value: { event: { id: 'event/?#', text: 'Evidence' } },
    });
    expect(await runtime.request('history-event', { ...args, eventId: 'missing' })).toMatchObject({
      event: 'error', value: { code: 'not_found' },
    });
    expect(await runtime.request('history-event', { ...args, eventId: '..' })).toMatchObject({
      event: 'error', value: { code: 'invalid' },
    });
    expect(await runtime.request('history-summary', args)).toMatchObject({
      event: 'result', value: { summary: { text: 'Legacy summary' } },
    });
    expect(received).toEqual([
      { method: 'GET', path: base + '/review', authorization: 'Bearer local-private-token' },
      { method: 'POST', path: base + '/review', authorization: 'Bearer local-private-token' },
      { method: 'GET', path: base + '/events/event%2F%3F%23', authorization: 'Bearer local-private-token' },
      { method: 'GET', path: base + '/events/missing', authorization: 'Bearer local-private-token' },
      { method: 'GET', path: base + '/summary', authorization: 'Bearer local-private-token' },
    ]);
    expect(JSON.stringify(runtime.replies)).not.toMatch(/local-private-token|private-server-diagnostic/);
  } finally { await runtime.close(); }
}, 15_000);
