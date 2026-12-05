import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LOGIN_CODE_MAX_BYTES, LOGIN_CODE_TIMEOUT_MS, readLoginCode } from '../src/login-code.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const inputStream = () => Object.assign(new PassThrough(), { isTTY: false });
function expectClean(input: PassThrough): void {
  for (const event of ['data', 'end', 'error', 'close']) expect(input.listenerCount(event)).toBe(0);
  expect(input.isPaused()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
}

it.each(['secret', 'secret\n', 'secret\r\n', '  secret  \r\n'])('читает ровно одну строку до EOF (%j)', async (value) => {
  const input = inputStream();
  const result = readLoginCode(input);
  input.end(value);
  await expect(result).resolves.toBe('secret');
  expectClean(input);
});

it.each(['', '\n', ' \r\n', 'secret\nother', 'secret\n\n', 'secret\r'])('отклоняет пустой/лишний ввод (%j)', async (value) => {
  const input = inputStream();
  const result = readLoginCode(input);
  input.end(value);
  await expect(result).rejects.toThrow('invalid login code input');
  expectClean(input);
});

it('проверяет лишние строки в разных chunks, не завершает чтение на LF', async () => {
  const input = inputStream();
  const result = readLoginCode(input);
  input.write('secret\n');
  expect(input.listenerCount('data')).toBe(1);
  input.end('other\n');
  await expect(result).rejects.toThrow('invalid login code input');
  expectClean(input);
});

it.each(['a', 'я'])('ограничивает общий размер в bytes (%s)', async (character) => {
  const input = inputStream();
  const result = readLoginCode(input);
  input.write(character.repeat(LOGIN_CODE_MAX_BYTES));
  input.write('x');
  await expect(result).rejects.toThrow('invalid login code input');
  expectClean(input);
});

it('разрешает ровно MAX bytes', async () => {
  expect(LOGIN_CODE_MAX_BYTES).toBeLessThanOrEqual(128);
  const input = inputStream();
  const result = readLoginCode(input);
  input.end('a'.repeat(LOGIN_CODE_MAX_BYTES));
  await expect(result).resolves.toHaveLength(LOGIN_CODE_MAX_BYTES);
  expectClean(input);
});

it('таймаут 60 секунд не отражает введённый код и очищает чтение', async () => {
  expect(LOGIN_CODE_TIMEOUT_MS).toBe(60_000);
  const input = inputStream();
  const result = readLoginCode(input);
  input.write('secret');
  const rejected = expect(result).rejects.toThrow('login code input timed out');
  await vi.advanceTimersByTimeAsync(LOGIN_CODE_TIMEOUT_MS);
  await rejected;
  expectClean(input);
});

it.each(['error', 'close'])('ошибка/преждевременный close (%s) безопасны и очищают чтение', async (event) => {
  const input = inputStream();
  const result = readLoginCode(input);
  input.emit(event, new Error('secret'));
  await expect(result).rejects.toThrow('login code input failed');
  expectClean(input);
});

it('TTY отклоняется до чтения', async () => {
  const input = Object.assign(inputStream(), { isTTY: true });
  const resume = vi.spyOn(input, 'resume');
  await expect(readLoginCode(input)).rejects.toThrow('login code requires non-TTY stdin');
  expect(resume).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(input.listenerCount('data')).toBe(0);
});

it('отмена открытого stdin очищает таймер и слушатели без отражения кода', async () => {
  const input = inputStream(), ctrl = new AbortController();
  const remove = vi.spyOn(ctrl.signal, 'removeEventListener');
  const result = readLoginCode(input, ctrl.signal);
  input.write('secret'); ctrl.abort();
  await expect(result).rejects.toThrow('login code input cancelled');
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  expectClean(input);
});

it('отменённый заранее ввод не начинает чтение', async () => {
  const input = inputStream(), ctrl = new AbortController(); ctrl.abort();
  const resume = vi.spyOn(input, 'resume');
  await expect(readLoginCode(input, ctrl.signal)).rejects.toThrow('login code input cancelled');
  expect(resume).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});
