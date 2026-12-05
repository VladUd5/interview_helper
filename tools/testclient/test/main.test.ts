import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  disconnected: false, construct: vi.fn(), close: vi.fn(), complete: vi.fn(), finish: vi.fn(), flush: vi.fn(),
  request: vi.fn(), confirm: vi.fn(), login: vi.fn(), create: vi.fn(), wav: vi.fn(), readCode: vi.fn(),
}));
vi.mock('../src/client.js', () => ({ TestClient: class {
  constructor(options: unknown) { mock.construct(options); }
  requestLoginCode = mock.request; confirmLogin = mock.confirm; login = mock.login;
  createSession = mock.create; play = vi.fn(); close = mock.close; complete = mock.complete;
  openAudio() { return { onTranscript() {}, get disconnected() { return mock.disconnected; }, finish: mock.finish, flush: mock.flush }; }
} }));
vi.mock('../src/wav.js', () => ({ readWavPcm: mock.wav }));
vi.mock('../src/login-code.js', () => ({ readLoginCode: mock.readCode }));
vi.mock('../src/run.js', () => ({ createCollector: () => ({ onTranscript() {}, finish: async () => ({ announcements: 1, failed: false }) }) }));
beforeEach(() => { mock.disconnected = false; mock.readCode.mockResolvedValue('secret-code'); });
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

async function run(args: string[], tty = false): Promise<number | undefined> {
  vi.resetModules();
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'main', ...args]);
  vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: tty } as typeof process.stdin);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  await expect(import('../src/main.js')).rejects.toThrow('exit');
  return exit.mock.calls[0]?.[0] as number | undefined;
}
const base = ['--addr', 'test', '--email', 'user@test.local'];
function expectNoSecrets(): void {
  const output = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(' ');
  for (const secret of ['secret-code', 'secret-token', 'user@test.local']) expect(output).not.toContain(secret);
}
it.each([
  { flag: true, broken: true, code: 1 },
  { flag: true, broken: false, code: 0 },
  { flag: false, broken: true, code: 0 },
])('CLI $flag при обрыве $broken завершает кодом $code и очищает ресурсы', async ({ flag, broken, code }) => {
  mock.disconnected = broken;
  expect(await run([...base, '--code', '000000', '--them', 'test.wav', ...(flag ? ['--expect-no-reconnect'] : [])])).toBe(code);
  expect(mock.login).toHaveBeenCalledWith('user@test.local', '000000');
  expect(mock.flush).toHaveBeenCalledOnce(); expect(mock.finish).toHaveBeenCalledOnce();
  expect(mock.complete).toHaveBeenCalledOnce(); expect(mock.close).toHaveBeenCalledOnce();
});

it('request-only: только start, без WAV/встречи/чтения stdin, с cleanup', async () => {
  expect(await run([...base, '--request-code', '--secure', '--ca', 'root.pem'])).toBe(0);
  expect(mock.construct).toHaveBeenCalledWith({ addr: 'test', secure: true, caFile: 'root.pem' });
  expect(mock.request).toHaveBeenCalledExactlyOnceWith('user@test.local');
  for (const fn of [mock.confirm, mock.login, mock.readCode, mock.create, mock.wav, mock.complete]) expect(fn).not.toHaveBeenCalled();
  expect(mock.close).toHaveBeenCalledOnce();
  expectNoSecrets();
});

it('stdin-mode: только confirm и обычный сценарий, без нового start', async () => {
  expect(await run([...base, '--code-stdin', '--them', 'test.wav'])).toBe(0);
  expect(mock.readCode).toHaveBeenCalledOnce();
  expect(mock.confirm).toHaveBeenCalledExactlyOnceWith('user@test.local', 'secret-code');
  expect(mock.request).not.toHaveBeenCalled(); expect(mock.login).not.toHaveBeenCalled();
  expect(mock.create).toHaveBeenCalledOnce(); expect(mock.wav).toHaveBeenCalledOnce();
  expect(mock.close).toHaveBeenCalledOnce();
  expectNoSecrets();
});

it.each([
  [], ['--them', 'test.wav'], ['--request-code', '--code-stdin'], ['--request-code', '--code', 'secret-code'],
  ['--code-stdin', '--code', 'secret-code'], ['--code-stdin'], ['--request-code', '--ca', 'root.pem'],
  ['--request-code', '--unknown', 'secret-code'], ['--code'],
])('ошибка аргументов %j даёт exit2 до создания клиента', async (...args) => {
  expect(await run([...base, ...args])).toBe(2);
  expect(mock.construct).not.toHaveBeenCalled(); expect(mock.readCode).not.toHaveBeenCalled();
  expectNoSecrets();
});

it.each(['--addr', '--email'])('request-code требует %s', async (missing) => {
  const args = missing === '--addr' ? ['--email', 'user@test.local'] : ['--addr', 'test'];
  expect(await run([...args, '--request-code'])).toBe(2);
  expect(mock.construct).not.toHaveBeenCalled();
});

it('TTY отвергается до конструктора и чтения', async () => {
  expect(await run([...base, '--code-stdin', '--them', 'test.wav'], true)).toBe(2);
  expect(mock.construct).not.toHaveBeenCalled(); expect(mock.readCode).not.toHaveBeenCalled();
});

it.each(['request', 'confirm', 'login', 'readCode', 'construct'] as const)('ошибка %s даёт exit1 без сырых auth-данных/встречи', async (method) => {
  const error = new Error('secret-code secret-token user@test.local');
  if (method === 'construct') mock.construct.mockImplementationOnce(() => { throw error; });
  else mock[method].mockRejectedValueOnce(error);
  const mode = method === 'request' ? ['--request-code'] : method === 'login' ? ['--code', 'secret-code', '--them', 'test.wav'] : ['--code-stdin', '--them', 'test.wav'];
  expect(await run([...base, ...mode])).toBe(1);
  expect(mock.create).not.toHaveBeenCalled(); expect(mock.wav).not.toHaveBeenCalled();
  expect(mock.close).toHaveBeenCalledTimes(method === 'construct' ? 0 : 1);
  expectNoSecrets();
});
