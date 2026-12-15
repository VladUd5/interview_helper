import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { protectionReport } from '../frontend/onboarding.js';

type Reply = { id: string; event: 'result' | 'error'; value: unknown };
type HttpHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

async function worker(handler: HttpHandler) {
  const directory = await mkdtemp(join(tmpdir(), 'replika-onboarding-'));
  const sessionPath = join(directory, 'session.json');
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => response.writeHead(500).end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local fixture port');
  const child = spawn(process.execPath, [
    '--conditions=development', '--import', 'tsx', fileURLToPath(new URL('../runtime/worker.ts', import.meta.url)),
  ], {
    env: { ...process.env, IA_DESKTOP_CORE_URL: `http://127.0.0.1:${address.port}`,
      REPLIKA_SESSION_PATH: sessionPath, REPLIKA_DISABLE_SESSION_STORE: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const replies: Reply[] = [];
  const pending = new Map<string, (reply: Reply) => void>();
  let next = 0;
  lines.on('line', (line) => {
    const reply = JSON.parse(line) as Reply;
    replies.push(reply);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });

  return {
    replies, sessionPath,
    request(op: string, args: Record<string, unknown> = {}) {
      const id = String(++next);
      return new Promise<Reply>(resolve => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ id, op, args }) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      await closed;
      lines.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(Buffer.from(part));
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

it('uses only allowlisted release and protection states in the voluntary diagnostic', () => {
  expect(protectionReport('unsupported', '0.1.16')).toBe('Replika Desktop / Linux / app 0.1.16 / window protection: unverified');
  expect(protectionReport('lost', '/home/alice/private@example.test')).toContain('app unknown / window protection: lost');
});

it('keeps password bytes and bearer tokens inside the trusted worker and revokes on logout', async () => {
  const seen: Array<{ path?: string; token?: string; body?: unknown }> = [];
  const runtime = await worker(async (request, response) => {
    const path = request.url;
    if (path === '/desktop/v1/auth/password') {
      seen.push({ path, token: request.headers.authorization, body: await readBody(request) });
      response.end(JSON.stringify({ user: { email: 'demo@example.test' }, token: 'fixture-private-token' }));
    } else {
      seen.push({ path, token: request.headers.authorization });
      response.end(JSON.stringify({ ok: true }));
    }
  });
  try {
    const args = { email: 'demo@example.test', password: '  fixture password  ' };
    expect(await runtime.request('password-login', args)).toMatchObject({ event: 'result', value: { signedIn: true } });
    expect(JSON.parse(await readFile(runtime.sessionPath, 'utf8')).token).toBe('fixture-private-token');
    expect(await runtime.request('sign-out')).toMatchObject({ event: 'result', value: { signedIn: false } });
    await expect(readFile(runtime.sessionPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await runtime.request('account-access')).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
    expect(seen).toEqual([
      { path: '/desktop/v1/auth/password', token: undefined, body: args },
      { path: '/desktop/v1/account/logout', token: 'Bearer fixture-private-token' },
    ]);
    expect(JSON.stringify(runtime.replies)).not.toMatch(/fixture.private.token|fixture password/);
  } finally { await runtime.close(); }
}, 15_000);

it('cancels an in-flight browser poll without installing or returning the approved token', async () => {
  const handoffId = '123e4567-e89b-42d3-a456-426614174000';
  let enter!: (response: ServerResponse) => void;
  const pollEntered = new Promise<ServerResponse>(resolve => { enter = resolve; });
  const runtime = await worker(async (request, response) => {
    if (request.url === '/desktop/v1/auth/browser/start') {
      response.end(JSON.stringify({ handoffId, expiresInSec: 300 }));
    } else if (request.url === '/desktop/v1/auth/browser/poll') {
      await readBody(request);
      enter(response);
    } else response.writeHead(404).end();
  });
  try {
    const args = { attemptId: 'first-browser-attempt' };
    expect(await runtime.request('browser-login-start', args)).toMatchObject({ event: 'result', value: { handoffId } });
    const polled = runtime.request('browser-login-poll', args);
    const pollResponse = await pollEntered;
    expect(await runtime.request('browser-login-cancel', args)).toMatchObject({ event: 'result', value: { cancelled: true } });
    pollResponse.end(JSON.stringify({ status: 'approved', token: 'late-private-token' }));
    expect(await polled).toMatchObject({ event: 'error', value: { code: 'cancelled' } });
    await expect(readFile(runtime.sessionPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await runtime.request('account-access')).toMatchObject({ event: 'error', value: { code: 'unauthorized' } });
    expect(JSON.stringify(runtime.replies)).not.toContain('late-private-token');
  } finally { await runtime.close(); }
}, 15_000);

it('rejects stale consent before requesting preflight and never treats a service error as legacy', async () => {
  let code = 200;
  const recorded: unknown[] = [];
  const runtime = await worker(async (request, response) => {
    switch (request.url) {
      case '/desktop/v1/auth/password':
        response.end(JSON.stringify({ user: { email: 'demo@example.test' }, token: 'private-test-token' }));
        break;
      case '/desktop/v1/account/access':
        response.writeHead(code).end(JSON.stringify({ mode: 'commercial', policyVersion: '2026-12', consentRequired: false }));
        break;
      case '/desktop/v1/account/preflight':
        recorded.push(await readBody(request));
        response.writeHead(503).end('{}');
        break;
      default: response.writeHead(404).end();
    }
  });
  try {
    await runtime.request('password-login', { email: 'demo@example.test', password: 'fixture password' });
    const args = { permittedUse: true, version: '2026-12', opId: '123e4567-e89b-42d3-a456-426614174000',
      goalId: '8098b016-3249-4573-9b81-f0aed1c2da13' };
    expect(await runtime.request('start', { ...args, version: 'outdated' })).toMatchObject({ event: 'error', value: { code: 'consent-required' } });
    expect(recorded).toEqual([]);
    expect(await runtime.request('start', args)).toMatchObject({ event: 'error', value: { code: 'unavailable' } });
    expect(recorded).toEqual([{ operation: 'start', opId: args.opId, version: args.version, goalId: args.goalId }]);
    code = 503;
    expect(await runtime.request('account-access')).toMatchObject({ event: 'error', value: { code: 'unavailable' } });
    code = 404;
    expect(await runtime.request('account-access')).toMatchObject({ event: 'result', value: { mode: 'beta', policyVersion: null, legacy: true } });
  } finally { await runtime.close(); }
}, 15_000);
