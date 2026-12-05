import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { excludeWindow } from '../src/display-affinity.js';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));
const SUPPORTED = 'сервер: да\nкомпозитор: да\nзахват идёт: нет\n';
const CLIENT_WINDOW = 'WM_STATE(WM_STATE):\n\twindow state: Normal\n_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL';

function responses(...outputs: string[]) {
  for (const stdout of outputs) execFile.mockImplementationOnce((_bin, _args, _options, callback) => callback(null, { stdout }));
}

function calls() {
  return execFile.mock.calls.map(([, args]) => args);
}

describe.skipIf(process.platform !== 'linux')('display-affinity X11 adapter', () => {
  beforeEach(() => { execFile.mockReset(); vi.stubEnv('XDG_SESSION_TYPE', 'x11'); });
  afterEach(() => vi.unstubAllEnvs());

  it('checks the server and marks exactly the canonical window ID', async () => {
    responses(SUPPORTED, CLIENT_WINDOW, '0x2a none\n', '0x2a exclude\n');
    await excludeWindow('42');
    expect(calls()).toEqual([['status'], ['-id', '0x2a', 'WM_STATE', '_NET_WM_WINDOW_TYPE'],
      ['get', '--id', '0x2a'], ['set', 'exclude', '--id', '0x2a']]);
  });

  it('does not accept a property-only exclusion on an unsupported compositor', async () => {
    responses(SUPPORTED.replace('композитор: да', 'композитор: нет'));
    await expect(excludeWindow('0x2a')).rejects.toThrow('not supported');
    expect(calls()).toEqual([['status']]);
  });

  it('does not mark a parent or child returned instead of the requested ID', async () => {
    responses(SUPPORTED, CLIENT_WINDOW, '0x2b none\n');
    await expect(excludeWindow('0x2a')).rejects.toThrow('top-level');
    expect(calls().at(-1)).toEqual(['get', '--id', '0x2a']);
  });

  it.each(['WM_STATE: not found.', CLIENT_WINDOW.replace('_NORMAL', '_DOCK')])('refuses a non-application target', async (props) => {
    responses(SUPPORTED, props);
    await expect(excludeWindow('0x2a')).rejects.toThrow('managed application');
    expect(calls()).toHaveLength(2);
  });

  it('reports a failed readback and does not reset an already marked window', async () => {
    responses(SUPPORTED, CLIENT_WINDOW, '0x2a monitor\n', '0x2a monitor\n');
    await expect(excludeWindow('0x2a')).rejects.toThrow('not confirmed');
    execFile.mockClear();
    responses(SUPPORTED, CLIENT_WINDOW, '0x2a exclude\n');
    await excludeWindow('0x2a');
    expect(calls()).toHaveLength(3);
  });

  it('rejects Wayland before invoking the external command', async () => {
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    await expect(excludeWindow('0x2a')).rejects.toThrow('X11');
    expect(execFile.mock.calls.length).toBe(0);
  });
});
