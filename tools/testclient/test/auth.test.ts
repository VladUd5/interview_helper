import { beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('../src/raw.js', () => ({ connect: mock.connect }));
import { TestClient } from '../src/client.js';

const email = 'user@test.local';
const code = 'secret-code';
const token = 'secret-token';
let calls: string[];
let connections: { close: ReturnType<typeof vi.fn>; client: Record<string, ReturnType<typeof vi.fn>> }[];
let failure: string | undefined;
beforeEach(() => {
  vi.clearAllMocks(); calls = []; connections = []; failure = undefined;
  mock.connect.mockImplementation(() => {
    const client = Object.fromEntries(['startEmailLogin', 'confirmEmailLogin', 'createSession'].map((method) => [method,
      vi.fn((_request, _options, cb) => {
        calls.push(method);
        cb(failure === method ? new Error('auth failed') : null, { token, id: 'meeting' });
      }),
    ]));
    const conn = { client, close: vi.fn() }; connections.push(conn); return conn;
  });
});

it('запрос и подтверждение на независимых клиентах: один start, TLS/CA сохранены, все соединения закрыты', async () => {
  const options = { addr: 'test:443', secure: true, caFile: 'ca.pem' };
  const request = new TestClient(options);
  await request.requestLoginCode(email);
  expect(calls).toEqual(['startEmailLogin']);
  request.close();
  const confirm = new TestClient(options);
  await confirm.confirmLogin(email, code);
  expect(calls).toEqual(['startEmailLogin', 'confirmEmailLogin']);
  expect(mock.connect).toHaveBeenLastCalledWith(options.addr, { secure: true, caFile: options.caFile, token });
  expect(connections[1]!.client.confirmEmailLogin).toHaveBeenCalledWith(
    { email, code, timezone: '', referralCode: '' }, expect.any(Object), expect.any(Function));
  await expect(confirm.createSession('test', true)).resolves.toBe('meeting');
  confirm.close();
  for (const conn of connections) expect(conn.close).toHaveBeenCalledOnce();
});

it('старый login последовательно вызывает start и confirm', async () => {
  const client = new TestClient({ addr: 'test' });
  await client.login(email, code);
  expect(calls).toEqual(['startEmailLogin', 'confirmEmailLogin']);
  client.close();
  for (const conn of connections) expect(conn.close).toHaveBeenCalledOnce();
});

it.each(['startEmailLogin', 'confirmEmailLogin'])('отказ %s не открывает встречу/авторизованное соединение', async (method) => {
  failure = method;
  const client = new TestClient({ addr: 'test' });
  await expect(client.login(email, code)).rejects.toThrow('auth failed');
  expect(calls).toEqual(method === 'startEmailLogin' ? [method] : ['startEmailLogin', method]);
  expect(mock.connect).toHaveBeenCalledOnce();
  client.close();
  expect(connections[0]!.close).toHaveBeenCalledOnce();
});
