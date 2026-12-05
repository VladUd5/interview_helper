import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { runNativeCli } from '../src/native-cli.js';
import { LOSS_MESSAGE } from '../src/native-audio.js';

const { wav, live, sources, excludeWindow } = vi.hoisted(() => ({
  wav: vi.fn(), live: vi.fn(), sources: vi.fn(), excludeWindow: vi.fn(),
}));
vi.mock('../src/wav.js', () => ({ readWavPcm: wav }));
vi.mock('../src/linux-capture.js', () => ({ streamLinuxAudio: live, linuxSources: sources }));
vi.mock('../src/display-affinity.js', async (original) => ({
  ...await original<typeof import('../src/display-affinity.js')>(),
  excludeWindow,
}));

const request = vi.fn(), confirm = vi.fn(), open = vi.fn(), ask = vi.fn(), finish = vi.fn(), close = vi.fn();
const openAudio = vi.fn();
const client = { requestLoginCode: request, confirmLogin: confirm, openMeeting: open, openAudio, askText: ask, closeMeeting: finish, close };
const create = vi.fn(() => client);
const stdout: string[] = [], stderr: string[] = [];
const base = ['--addr', '127.0.0.1:50051', '--email', 'private@example.test'];
const session = ['--code-stdin', '--title', 'Проверка', '--text', 'Вопрос'];
beforeEach(() => {
  vi.resetAllMocks(); stdout.length = 0; stderr.length = 0;
  create.mockReturnValue(client);
  open.mockResolvedValue({ meetingId: 'meeting', startedAtUnixMs: 1 });
  ask.mockImplementation(async (_id, _text, delta) => { delta('первый '); delta('второй'); });
  wav.mockReturnValue(Buffer.alloc(6400));
  sources.mockResolvedValue(['physical-mic', 'output.monitor']);
  live.mockResolvedValue(false);
});
async function run(args: string[], tty = false) {
  const input = Object.assign(new PassThrough(), { isTTY: tty });
  const result = runNativeCli(args, { input, out: (s) => stdout.push(s), error: (s) => stderr.push(s), createClient: create });
  input.end('secret-code\n');
  return result;
}
function privateOutput() {
  expect(stderr.join('')).not.toMatch(/secret-code|secret-token|private@example/);
  expect(stdout.join('')).not.toMatch(/secret-code|secret-token|private@example/);
}
it('request-code не читает stdin и не открывает встречу', async () => {
  expect(await run([...base, '--request-code'])).toBe(0);
  expect(request).toHaveBeenCalledExactlyOnceWith('private@example.test');
  expect(confirm).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce(); privateOutput();
});
it('confirm-only, поток по частям, явное закрытие и cleanup', async () => {
  expect(await run([...base, ...session, '--secure', '--ca', 'root.pem'])).toBe(0);
  expect(create).toHaveBeenCalledWith({ addr: '127.0.0.1:50051', secure: true, caFile: 'root.pem' });
  expect(confirm).toHaveBeenCalledExactlyOnceWith('private@example.test', 'secret-code');
  expect(request).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledExactlyOnceWith('Проверка');
  expect(ask).toHaveBeenCalledOnce(); expect(stdout).toEqual(['первый ', 'второй', '\n']);
  expect(finish).toHaveBeenCalledExactlyOnceWith('meeting'); expect(close).toHaveBeenCalledOnce(); privateOutput();
});
it.each([[], ['--code', 'secret-code'], ['--request-code', '--code-stdin'], ['--code-stdin'],
  ['--request-code', '--ca', 'root.pem'], ['--request-code', '--unknown', 'secret-code'],
  ['--code-stdin', '--title', ' ', '--text', 'x'], ['--code-stdin', '--title', 'x', '--text', ' ']])('неверные аргументы %j безопасны', async (...args) => {
  expect(await run([...base, ...args])).toBe(2); expect(create).not.toHaveBeenCalled(); privateOutput();
});
it('TTY для кода запрещён', async () => {
  expect(await run([...base, ...session], true)).toBe(2); expect(create).not.toHaveBeenCalled();
});
it.each(['request', 'confirm', 'open', 'ask', 'finish', 'create'] as const)('сбой %s не повторяет неоднозначные операции, очищает канал и скрывает секреты', async (where) => {
  const error = new Error('secret-code secret-token private@example.test');
  if (where === 'create') create.mockImplementationOnce(() => { throw error; });
  else ({ request, confirm, open, ask, finish })[where].mockRejectedValueOnce(error);
  expect(await run([...base, ...(where === 'request' ? ['--request-code'] : session)])).toBe(1);
  expect(open.mock.calls.length).toBeLessThanOrEqual(1); expect(ask.mock.calls.length).toBeLessThanOrEqual(1);
  expect(finish).toHaveBeenCalledTimes(where === 'ask' || where === 'finish' ? 1 : 0);
  expect(close).toHaveBeenCalledTimes(where === 'create' ? 0 : 1); privateOutput();
});
it('частичный ответ сохраняется при отмене, вопрос не повторяется', async () => {
  ask.mockImplementationOnce(async (_id, _text, delta) => { delta('часть'); throw new Error('secret-token'); });
  expect(await run([...base, ...session])).toBe(1);
  expect(stdout).toEqual(['часть']); expect(ask).toHaveBeenCalledOnce(); expect(finish).toHaveBeenCalledOnce(); privateOutput();
});
it('отмена при открытом stdin немедленна, не подтверждает и не потребляет код', async () => {
  const input = new PassThrough(); const ctrl = new AbortController();
  const result = runNativeCli([...base, ...session], { input, out: (s) => stdout.push(s), error: (s) => stderr.push(s), createClient: create, signal: ctrl.signal });
  input.write('secret-code'); ctrl.abort();
  expect(await result).toBe(1); expect(confirm).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  expect(input.listenerCount('data')).toBe(0); expect(input.isPaused()).toBe(true);
  expect(close).toHaveBeenCalledOnce(); privateOutput(); input.destroy();
});

it('audio loss reconnects with the same meeting ID and no second OpenMeeting', async () => {
  const lost = { ready: Promise.resolve(), write: vi.fn().mockRejectedValue(new Error(LOSS_MESSAGE)), finish: vi.fn() };
  const resumed = { ready: Promise.resolve(), write: vi.fn().mockResolvedValue(undefined), finish: vi.fn().mockResolvedValue(undefined) };
  openAudio.mockReturnValueOnce(lost).mockReturnValueOnce(resumed);
  wav.mockReturnValue(Buffer.alloc(6400));
  expect(await run([...base, ...session, '--me', 'microphone.wav'])).toBe(1);
  expect(open).toHaveBeenCalledOnce();
  expect(openAudio).toHaveBeenCalledTimes(2);
  expect(openAudio.mock.calls.every(([meetingId]) => meetingId === 'meeting')).toBe(true);
  expect(resumed.write).toHaveBeenCalled();
  expect(finish).toHaveBeenCalledOnce(); expect(finish).toHaveBeenCalledWith('meeting');
  expect(stderr.join('')).toContain('Audio interrupted');
});

it('audio loss with --expect-no-reconnect stops the source and closes the known meeting', async () => {
  openAudio.mockReturnValue({
    ready: Promise.resolve(),
    write: vi.fn().mockRejectedValue(new Error(LOSS_MESSAGE)),
    finish: vi.fn(),
  });
  wav.mockReturnValue(Buffer.alloc(6400));
  expect(await run([...base, ...session, '--system', 'system.wav', '--expect-no-reconnect'])).toBe(1);
  expect(open).toHaveBeenCalledOnce();
  expect(openAudio).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledOnce(); expect(finish).toHaveBeenCalledWith('meeting');
  expect(stderr.join('')).toContain('Reconnect explicitly');
});

it('живой режим готовит оба источника, передаёт тот же ID и сохраняет ручной ответ', async () => {
  live.mockResolvedValue(true);
  expect(await run([...base, ...session, '--live-seconds', '2'])).toBe(1);
  expect(live).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sources: ['physical-mic', 'output.monitor'], meetingId: 'meeting', durationMs: 2_000,
  }));
  expect(wav).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledExactlyOnceWith('meeting');
});

it.each([['--live-seconds', '0'], ['--live-seconds', '2', '--me', 'file.wav'], ['--mic-source', 'device']])(
  'отклоняет несовместимые параметры живого режима: %j', async (...args) => {
    expect(await run([...base, ...session, ...args])).toBe(2);
    expect(create).not.toHaveBeenCalled();
  },
);

it('помечает указанное X11-окно до создания клиента и не снимает пометку с истории терминала', async () => {
  expect(await run([...base, ...session, '--exclude-window', '0x1a00007'])).toBe(0);
  expect(excludeWindow).toHaveBeenCalledExactlyOnceWith('0x1a00007', undefined);
  expect(excludeWindow.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
  expect(ask).toHaveBeenCalledOnce();
});

it('не начинает встречу при недоступном исключении окна', async () => {
  excludeWindow.mockRejectedValueOnce(new Error('raw command diagnostics'));
  expect(await run([...base, ...session, '--exclude-window', '0x1a00007'])).toBe(1);
  expect(create).not.toHaveBeenCalled();
  expect(stderr.join('')).toContain('Capture exclusion is unavailable');
  expect(stderr.join('')).not.toContain('raw command diagnostics');
});

it.each(['0', '0x100000000', '--click', '12 13'])('отклоняет неверный XID: %s', async (id) => {
  expect(await run([...base, ...session, '--exclude-window=' + id])).toBe(2);
  expect(excludeWindow).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
