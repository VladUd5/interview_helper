import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CREDENTIALS_MAX_BYTES, CREDENTIALS_TIMEOUT_MS, decodeLive60Wav, readLive60Credentials, validateCredentials } from '../src/live60-input.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const credentials = [{ email: ' One@Test.local ', code: '001234' }];
function clean(input: PassThrough) {
  expect(input.isPaused()).toBe(true);
  for (const event of ['data', 'end', 'close', 'error']) expect(input.listenerCount(event)).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
}
it('bounded stdin accepts JSON through EOF and normalizes email, preserving leading zeroes', async () => {
  const input = new PassThrough();
  const result = readLive60Credentials(input, 1);
  input.end(JSON.stringify(credentials));
  await expect(result).resolves.toEqual([{ email: 'one@test.local', code: '001234' }]);
  clean(input);
});
it.each(['empty', 'invalid', 'oversize', 'error', 'close', 'timeout'])('safe input rejection and cleanup: %s', async (mode) => {
  const input = new PassThrough();
  const result = readLive60Credentials(input, 1);
  const rejected = expect(result).rejects.toThrow('Некорректные параметры, WAV или credentials');
  if (mode === 'empty') input.end();
  if (mode === 'invalid') input.end('private-code');
  if (mode === 'oversize') input.write('x'.repeat(CREDENTIALS_MAX_BYTES + 1));
  if (mode === 'error' || mode === 'close') input.emit(mode, new Error('private-code'));
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(CREDENTIALS_TIMEOUT_MS);
  await rejected;
  clean(input);
});
it('TTY rejects without reading or installing a timer', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const resume = vi.spyOn(input, 'resume');
  await expect(readLive60Credentials(input)).rejects.toThrow();
  expect(resume).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it('accepts the byte limit exactly, rejects duplicate normalized users and wrong count', async () => {
  const input = new PassThrough();
  const result = readLive60Credentials(input, 1);
  const json = JSON.stringify(credentials);
  input.end(json + ' '.repeat(CREDENTIALS_MAX_BYTES - Buffer.byteLength(json)));
  await expect(result).resolves.toHaveLength(1);
  clean(input);
  expect(() => validateCredentials([...credentials, { email: 'one@test.local', code: 'different' }])).toThrow();
  expect(() => validateCredentials(credentials, 30)).toThrow();
});

function wav() {
  const data = Buffer.alloc(48);
  data.write('RIFF'); data.writeUInt32LE(40, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24); data.writeUInt32LE(32000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(4, 40); data.writeInt16LE(1234, 44);
  return data;
}
it('decodes genuine PCM header and rejects silent, truncated, odd or unsupported WAV', () => {
  expect(decodeLive60Wav(wav())).toHaveLength(4);
  const silent = wav(); silent.fill(0, 44);
  const stereo = wav(); stereo.writeUInt16LE(2, 22);
  const odd = wav(); odd.writeUInt32LE(3, 40);
  const overrun = wav(); overrun.writeUInt32LE(8, 40);
  for (const invalid of [silent, stereo, odd, overrun, wav().subarray(0, 47), Buffer.alloc(0)]) {
    expect(() => decodeLive60Wav(invalid)).toThrow();
  }
});
