import { TestClient } from '../../testclient/src/client.js';
import { LIVE60_SECONDS, Live60InputError, validateCredentials, validatePcm, type Live60Credential } from './live60-input.js';
import { checkLive60Counters, fetchLive60Metrics, Live60RuntimeError, parseLive60Metrics, type Live60Failure, type Live60Metrics } from './live60-metrics.js';

const CHUNK_BYTES = 3_200;
const CHUNK_MS = 100;
const POLL_MS = 1_000;
const STARTUP_TIMEOUT_MS = 30_000;

export interface Live60Audio {
  readonly disconnected: boolean;
  write(lane: 'me' | 'them', pcm: Buffer): void;
  flush(): Promise<void>;
  finish(): Promise<void>;
  end(): void;
}
export interface Live60Client {
  confirmLogin(email: string, code: string): Promise<void>;
  createSession(title: string, autoAnswer: boolean): Promise<string>;
  openAudio(id: string): Live60Audio;
  complete(): Promise<void>;
  close(): void;
}
export interface Live60Dependencies {
  createClient(options: { addr: string; secure?: boolean; caFile?: string }): Live60Client;
  readMetrics(url: string, signal?: AbortSignal): Promise<unknown>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
export interface Live60Options {
  addr: string; metrics: string; credentials: Live60Credential[];
  them: Buffer; me: Buffer; secure?: boolean; caFile?: string;
  seconds?: number; startupTimeoutMs?: number;
}
export interface Live60Result {
  passed: boolean;
  seconds: number;
  durationSec: number;
  measuredSec: number;
  authenticatedUsers: number;
  meetingsCreated: number;
  users: { ordinal: number; chunksSent: { me: number; them: number } }[];
  samples: { elapsedSec: number; phase: 'baseline' | 'startup' | 'measurement'; metrics: Live60Metrics }[];
  reasons: Live60Failure[];
}
const defaults: Live60Dependencies = {
  createClient: (options) => new TestClient(options), readMetrics: fetchLive60Metrics,
  now: () => performance.now(), sleep: live60Sleep,
};

/** Cancellable waits let the owner join the sender before releasing any client. */
export function live60Sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function validateLive60Options(options: Live60Options): Live60Credential[] {
  if (typeof options.addr !== 'string' || !options.addr.trim() || typeof options.metrics !== 'string' ||
      (options.caFile !== undefined && (!options.secure || !options.caFile.trim())) ||
      !Number.isFinite(options.seconds ?? LIVE60_SECONDS) || (options.seconds ?? LIVE60_SECONDS) <= 0 ||
      !Number.isFinite(options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS) || (options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS) <= 0) throw new Live60InputError();
  try {
    const url = new URL(options.metrics);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Live60InputError();
  } catch { throw new Live60InputError(); }
  validatePcm(options.them);
  validatePcm(options.me);
  return validateCredentials(options.credentials);
}

/** Cyclic PCM, preserving sample boundaries and producing exactly 100 ms per write. */
function chunk(pcm: Buffer, offset: number): Buffer {
  const result = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let written = 0; written < result.length;) {
    const source = (offset + written) % pcm.length;
    const count = Math.min(pcm.length - source, result.length - written);
    pcm.copy(result, written, source, source + count);
    written += count;
  }
  return result;
}

/** One owned sender, joined on every exit; slow metrics requests do not stop PCM pacing. */
export async function runLive60(options: Live60Options, dependencies: Live60Dependencies = defaults): Promise<Live60Result> {
  const credentials = validateLive60Options(options);
  const { now, sleep, createClient, readMetrics } = dependencies;
  const started = now();
  const result: Live60Result = { passed: false, seconds: options.seconds ?? LIVE60_SECONDS, durationSec: 0, measuredSec: 0,
    authenticatedUsers: 0, meetingsCreated: 0, users: [], samples: [], reasons: [] };
  const actors: { client: Live60Client; created: boolean; audio?: Live60Audio; user: Live60Result['users'][number] }[] = [];
  let phase: Live60Failure = 'setup_failed';
  let measurementStart: number | undefined;
  const stop = new AbortController();
  let sender: Promise<void> | undefined;
  let senderFailed = false;
  const fail = (reason: Live60Failure): never => { throw new Live60RuntimeError(reason); };
  const snapshot = async (phase: 'baseline' | 'startup' | 'measurement'): Promise<Live60Metrics> => {
    let raw: unknown;
    try { raw = await readMetrics(options.metrics, stop.signal); } catch { return fail('metrics_unavailable'); }
    const metrics = parseLive60Metrics(raw);
    result.samples.push({ elapsedSec: (now() - started) / 1000, phase, metrics });
    return metrics;
  };
  const disconnected = (): void => { if (actors.some((a) => a.audio?.disconnected)) fail('audio_disconnected'); };
  const send = async (): Promise<void> => {
    disconnected();
    for (const actor of actors) {
      for (const lane of ['me', 'them'] as const) {
        actor.audio!.write(lane, chunk(options[lane], actor.user.chunksSent[lane] * CHUNK_BYTES));
        actor.user.chunksSent[lane]++;
      }
    }
    await Promise.all(actors.map((actor) => actor.audio!.flush()));
    disconnected();
  };
  try {
    const baseline = await snapshot('baseline');
    if (baseline.meetings !== 0 || baseline.lanes !== 0 || baseline.speechConnections.active !== 0) fail('baseline_not_isolated');
    for (const [index, credential] of credentials.entries()) {
      const client = createClient({ addr: options.addr, secure: options.secure, caFile: options.caFile });
      const user = { ordinal: index + 1, chunksSent: { me: 0, them: 0 } };
      const actor: typeof actors[number] = { client, created: false, user };
      actors.push(actor);
      result.users.push(user);
      await client.confirmLogin(credential.email, credential.code);
      result.authenticatedUsers++;
      const id = await client.createSession(`Live60 ${index + 1}`, false);
      actor.created = true;
      result.meetingsCreated++;
      actor.audio = client.openAudio(id);
    }
    phase = 'audio_failed';
    const expected = credentials.length * 2;
    const startupDeadline = now() + (options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
    let previous = baseline;
    let ready: Live60Metrics;
    sender = (async () => {
      try {
        while (!stop.signal.aborted) {
          const tick = now();
          await send();
          await sleep(Math.max(0, tick + CHUNK_MS - now()), stop.signal);
        }
      } catch {
        senderFailed = true;
        stop.abort();
      }
    })();
    while (true) {
      if (senderFailed) fail('audio_failed');
      disconnected();
      const tick = now();
      const current = await snapshot('startup');
      checkLive60Counters(current, previous, baseline, expected);
      if (current.meetings !== credentials.length || current.lanes > expected) fail('unexpected_meetings');
      previous = current;
      if (now() >= startupDeadline) fail('startup_timeout');
      if (current.speechConnections.active === expected && current.speechConnections.opened - baseline.speechConnections.opened === expected && current.lanes === expected) {
        ready = current;
        break;
      }
      await sleep(Math.max(0, Math.min(tick + CHUNK_MS, startupDeadline) - now()), stop.signal);
    }
    measurementStart = now();
    const end = measurementStart + result.seconds * 1000;
    while (now() < end) {
      await sleep(Math.max(0, Math.min(now() + POLL_MS, end) - now()), stop.signal);
      if (senderFailed) fail('audio_failed');
      disconnected();
      const current = await snapshot('measurement');
      checkLive60Counters(current, previous, baseline, expected);
      if (current.meetings !== credentials.length || current.lanes !== expected) fail('unexpected_meetings');
      const s = current.speechConnections;
      if (s.active !== expected || s.opened !== ready.speechConnections.opened) fail('speech_connection_changed');
      if (s.audioBytesSent <= previous.speechConnections.audioBytesSent) fail('audio_not_advancing');
      previous = current;
    }
    // Last snapshot is taken before any intentional stream or meeting termination.
    disconnected();
  } catch (error) {
    result.reasons.push(senderFailed ? 'audio_failed' : error instanceof Live60RuntimeError ? error.reason : phase);
  } finally {
    stop.abort();
    await sender;
    if (senderFailed) result.reasons.push('audio_failed');
    if (actors.some((a) => a.audio?.disconnected)) result.reasons.push('audio_disconnected');
    if (measurementStart !== undefined) result.measuredSec = (now() - measurementStart) / 1000;
    result.durationSec = (now() - started) / 1000;
    const cleanup = await Promise.allSettled(actors.map(async (actor) => {
      try {
        if (actor.audio) {
          if (!result.reasons.length) {
            await actor.audio.flush();
            await actor.audio.finish();
            if (actor.audio.disconnected) result.reasons.push('audio_disconnected');
          }
          else actor.audio.end();
        }
      } finally {
        if (actor.created) await actor.client.complete();
      }
    }));
    if (cleanup.some((r) => r.status === 'rejected')) result.reasons.push('cleanup_failed');
    for (const actor of actors) {
      try { actor.client.close(); } catch { result.reasons.push('cleanup_failed'); }
    }
    result.reasons = [...new Set(result.reasons)];
  }
  result.passed = result.reasons.length === 0 && result.authenticatedUsers === credentials.length &&
    result.meetingsCreated === credentials.length && result.measuredSec >= result.seconds;
  return result;
}
