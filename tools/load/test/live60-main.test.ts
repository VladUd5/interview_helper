import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { live60Main, type Live60CliDependencies } from '../src/live60-main.js';

function fixture() {
  const wav = Buffer.alloc(48);
  wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(4, 40); wav.writeInt16LE(1234, 44);
  const stdin = new PassThrough();
  const credentials = Array.from({ length: 30 }, (_, index) => ({ email: `user${index}@test.local`, code: `code-${index}` }));
  const deps: Live60CliDependencies = {
    stdin, readFile: vi.fn(async () => wav), writeFile: vi.fn(async () => {}),
    run: vi.fn(async () => ({ passed: true, seconds: 120, durationSec: 121, measuredSec: 120, authenticatedUsers: 30, meetingsCreated: 30, users: [], samples: [], reasons: [] })),
    stdout: vi.fn(), stderr: vi.fn(),
  };
  const args = ['--addr', 'localhost:443', '--secure', '--ca', 'root.pem', '--metrics', 'http://localhost/metrics', '--them', 'them.wav', '--me', 'me.wav', '--out', 'report.json'];
  stdin.end(JSON.stringify(credentials));
  return { deps, args, credentials };
}
it('CLI accepts 30 individual stdin credentials, TLS/CA and two WAV files, writes safe report', async () => {
  const { deps, args, credentials } = fixture();
  expect(await live60Main(args, deps)).toBe(0);
  expect(deps.run).toHaveBeenCalledWith(expect.objectContaining({ credentials, secure: true, caFile: 'root.pem', seconds: 120 }));
  expect(deps.writeFile).toHaveBeenCalledWith('report.json', expect.any(String));
  expect(JSON.stringify(vi.mocked(deps.stdout).mock.calls)).not.toMatch(/user0|code-0/);
});
it.each(['--unknown', '--code', '--minutes'])('invalid flags never start RPC: %s', async (flag) => {
  const { deps, args } = fixture();
  expect(await live60Main([...args, flag, 'secret'], deps)).toBe(2);
  expect(deps.run).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(deps.stderr).mock.calls)).not.toContain('secret');
});
it('TTY and insufficient credentials reject before RPC', async () => {
  for (const mode of ['tty', 'count']) {
    const { deps, args } = fixture();
    if (mode === 'tty') deps.stdin.isTTY = true;
    else { const input = new PassThrough(); input.end('[]'); deps.stdin = input; }
    expect(await live60Main(args, deps)).toBe(2);
    expect(deps.run).not.toHaveBeenCalled();
  }
});
it('runtime failures are neutral and unsuccessful result is still written', async () => {
  const { deps, args } = fixture();
  vi.mocked(deps.run).mockRejectedValue(new Error('private-token'));
  expect(await live60Main(args, deps)).toBe(1);
  expect(JSON.stringify(vi.mocked(deps.stderr).mock.calls)).not.toContain('private-token');
  const second = fixture();
  vi.mocked(second.deps.run).mockResolvedValue({ passed: false, seconds: 120, durationSec: 0, measuredSec: 0, authenticatedUsers: 0, meetingsCreated: 0, users: [], samples: [], reasons: ['setup_failed'] });
  expect(await live60Main(second.args, second.deps)).toBe(1);
  expect(second.deps.writeFile).toHaveBeenCalledOnce();
});
it('report write failure returns nonzero without reflecting filesystem details', async () => {
  const { deps, args } = fixture();
  vi.mocked(deps.writeFile).mockRejectedValue(new Error('private-path'));
  expect(await live60Main(args, deps)).toBe(1);
  expect(JSON.stringify(vi.mocked(deps.stderr).mock.calls)).not.toContain('private-path');
});
