import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_XID = 0xffff_ffff;
const COMMAND_TIMEOUT_MS = 3_000;

export function isXid(value: string): boolean {
  return /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value) && Number(value) > 0 && Number(value) <= MAX_XID;
}

async function command(program: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(program, args, {
    env: { ...process.env, LC_ALL: 'C' }, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4096, signal,
  });
  return stdout.trim();
}

/** Exclusion belongs to this window, not the client process or the terminal class. */
export async function excludeWindow(xid: string, signal?: AbortSignal): Promise<void> {
  if (!isXid(xid) || process.platform !== 'linux' || process.env.XDG_SESSION_TYPE === 'wayland') {
    throw new Error('An X11 window is required.');
  }
  const status = (await command('display-affinity', ['status'], signal)).split('\n');
  // On a stock server "set" can still write the property without excluding
  // anything. Check both components before touching the window.
  if (!status.includes('сервер: да') || !status.includes('композитор: да')) {
    throw new Error('Display affinity is not supported by this session.');
  }
  const target = '0x' + Number(xid).toString(16);
  const properties = await command('xprop', ['-id', target, 'WM_STATE', '_NET_WM_WINDOW_TYPE'], signal);
  if (!/^WM_STATE\(WM_STATE\):/m.test(properties) || /\b_NET_WM_WINDOW_TYPE_(?:DESKTOP|DOCK)\b/.test(properties)) {
    throw new Error('A managed application window is required.');
  }
  const current = await command('display-affinity', ['get', '--id', target], signal);
  if (![`${target} none`, `${target} monitor`, `${target} exclude`].includes(current)) {
    throw new Error('A top-level client window ID is required.');
  }
  if (current === `${target} exclude`) return;
  if (await command('display-affinity', ['set', 'exclude', '--id', target], signal) !== `${target} exclude`) {
    throw new Error('Window exclusion was not confirmed.');
  }
}
