import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLive60, live60Sleep, type Live60Options, type Live60Client, type Live60Dependencies } from '../src/live60.js';

const credentials = [{ email: ' One@Example.test ', code: 'first' }, { email: 'two@example.test', code: 'second' }];
const pcm = Buffer.from([1, 2, 3, 4]);
function fixture() {
  let bytes = 0;
  let active = 0;
  const clients = Array.from({ length: 2 }, () => {
    const audio = { disconnected: false, write: vi.fn((_lane: string, data: Buffer) => { bytes += data.length; }), flush: vi.fn(async () => {}), finish: vi.fn(async () => {}), end: vi.fn() };
    return { audio, confirmLogin: vi.fn(async () => {}), createSession: vi.fn(async () => { active++; return 'private-id'; }), openAudio: vi.fn(() => audio), complete: vi.fn(async () => {}), close: vi.fn() };
  });
  let next = 0;
  const metrics = () => ({ meetings: active, lanes: active * 2, speechConnections: { provider: 'deepgram', active: active * 2, opened: active * 2, closed: 0, failed: 0, audioBytesSent: bytes } });
  const deps: Live60Dependencies = { createClient: vi.fn(() => clients[next++]! as Live60Client), readMetrics: vi.fn(async () => metrics()), now: () => Date.now(), sleep: live60Sleep };
  const options = { addr: 'node:443', metrics: 'http://secret-metrics/metrics', credentials, them: pcm, me: pcm, seconds: 2, secure: true, caFile: '/tmp/root.pem' };
  return { deps, clients, options, metrics };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
async function run(options: Live60Options, deps: Live60Dependencies) {
  const result = runLive60(options, deps);
  await vi.runAllTimersAsync();
  return result;
}

describe('live60', () => {
  it('confirms individual codes, paces both looping PCM tracks and measures before cleanup', async () => {
    const f = fixture();
    const result = await run(f.options, f.deps);
    expect(result).toMatchObject({ passed: true, authenticatedUsers: 2, meetingsCreated: 2, seconds: 2 });
    expect(f.clients[0]!.confirmLogin).toHaveBeenCalledWith('one@example.test', 'first');
    expect(f.clients[1]!.confirmLogin).toHaveBeenCalledWith('two@example.test', 'second');
    expect(f.deps.createClient).toHaveBeenCalledWith({ addr: 'node:443', secure: true, caFile: '/tmp/root.pem' });
    for (const c of f.clients) {
      expect(c.createSession).toHaveBeenCalledWith(expect.any(String), false);
      expect(c.audio.write).toHaveBeenCalledWith('them', expect.any(Buffer));
      expect(c.audio.write.mock.calls[0]![1]).toHaveLength(3200);
      expect(c.audio.write.mock.calls.length).toBeGreaterThanOrEqual(40);
      expect(c.complete).toHaveBeenCalledOnce();
      expect(c.close).toHaveBeenCalledOnce();
    }
    expect(result.samples.at(-1)!.metrics.speechConnections.active).toBe(4);
    expect(JSON.stringify(result)).not.toMatch(/example|"first"|"second"|secret-metrics|private-id/);
  });

  it('completes every created meeting if openAudio fails', async () => {
    const f = fixture();
    f.clients[1]!.openAudio.mockImplementation(() => { throw new Error('private token'); });
    const result = await run(f.options, f.deps);
    expect(result.passed).toBe(false);
    expect(result.meetingsCreated).toBe(2);
    for (const c of f.clients) { expect(c.complete).toHaveBeenCalledOnce(); expect(c.close).toHaveBeenCalledOnce(); }
    expect(JSON.stringify(result)).not.toContain('private token');
  });

  it.each(['fake', 'missing', 'reset', 'reopen', 'disconnect', 'startup-timeout', 'foreign'])('rejects %s evidence', async (failure) => {
    const f = fixture();
    let reads = 0;
    f.deps.readMetrics = async () => {
      reads++;
      const m = f.metrics();
      if (failure === 'fake') m.speechConnections.provider = 'fake';
      if (failure === 'missing') return {};
      if (reads >= 3 && failure === 'reset') m.speechConnections.opened = 0;
      if (reads >= 3 && failure === 'reopen') { m.speechConnections.opened++; m.speechConnections.closed++; }
      if (reads >= 3 && failure === 'disconnect') f.clients[0]!.audio.disconnected = true;
      if (reads > 1 && failure === 'startup-timeout') { m.speechConnections.active = 0; m.speechConnections.opened = 0; }
      if (failure === 'foreign') m.meetings++;
      return m;
    };
    const result = await run({ ...f.options, startupTimeoutMs: 500 }, f.deps);
    expect(result.passed).toBe(false);
    for (const c of f.clients) expect(c.close).toHaveBeenCalledTimes(failure === 'fake' || failure === 'missing' || failure === 'foreign' ? 0 : 1);
  });

  it('waits for delayed WS ready before starting the measurement window', async () => {
    const f = fixture();
    let reads = 0;
    f.deps.readMetrics = async () => {
      const m = f.metrics();
      if (++reads === 2) { m.speechConnections.active = 2; m.speechConnections.opened = 2; }
      return m;
    };
    const result = await run(f.options, f.deps);
    expect(result.passed).toBe(true);
    expect(result.durationSec).toBeGreaterThanOrEqual(2.1);
  });

  it('validates every input before creating clients or fetching metrics', async () => {
    const f = fixture();
    await expect(runLive60({ ...f.options, credentials: [credentials[0]!, credentials[0]!] }, f.deps)).rejects.toThrow();
    await expect(runLive60({ ...f.options, me: Buffer.alloc(4) }, f.deps)).rejects.toThrow();
    expect(f.deps.createClient).not.toHaveBeenCalled();
    expect(f.deps.readMetrics).not.toHaveBeenCalled();
  });

  it('fails on a late disconnect delivered by finish, but still closes every meeting', async () => {
    const f = fixture();
    f.clients[0]!.audio.finish.mockImplementation(async () => { f.clients[0]!.audio.disconnected = true; });
    const result = await run(f.options, f.deps);
    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('audio_disconnected');
    for (const c of f.clients) { expect(c.complete).toHaveBeenCalledOnce(); expect(c.close).toHaveBeenCalledOnce(); }
  });

  it('keeps PCM pacing during a slow metrics request and joins sender on failure', async () => {
    const f = fixture();
    let calls = 0;
    f.deps.readMetrics = async () => {
      if (++calls > 2) {
        const sent = f.clients[0]!.audio.write.mock.calls.length;
        await live60Sleep(700);
        expect(f.clients[0]!.audio.write.mock.calls.length - sent).toBeGreaterThanOrEqual(12);
        throw new Error('private metrics error');
      }
      return f.metrics();
    };
    const result = await run(f.options, f.deps);
    expect(result.reasons).toEqual(['metrics_unavailable']);
    const sent = f.clients[0]!.audio.write.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.clients[0]!.audio.write).toHaveBeenCalledTimes(sent);
    expect(vi.getTimerCount()).toBe(0);
    for (const c of f.clients) expect(c.close).toHaveBeenCalledOnce();
  });

  it('does not accept readiness first observed after the startup deadline', async () => {
    const f = fixture();
    let calls = 0;
    f.deps.readMetrics = async () => {
      if (++calls > 1) await live60Sleep(600);
      return f.metrics();
    };
    const result = await run({ ...f.options, startupTimeoutMs: 500 }, f.deps);
    expect(result.reasons).toContain('startup_timeout');
  });

  it('failed confirmation cleans up previously created sessions without requesting another code', async () => {
    const f = fixture();
    f.clients[1]!.confirmLogin.mockRejectedValue(new Error('private code'));
    const result = await run(f.options, f.deps);
    expect(result).toMatchObject({ passed: false, authenticatedUsers: 1, meetingsCreated: 1, reasons: ['setup_failed'] });
    expect(f.clients[0]!.complete).toHaveBeenCalledOnce();
    expect(f.clients[1]!.complete).not.toHaveBeenCalled();
    for (const c of f.clients) expect(c.close).toHaveBeenCalledOnce();
  });

});
