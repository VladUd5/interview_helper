import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AudioTrack, isNativeAudioLoss, type AudioUtterance } from './native-audio.js';
import type { NativeSessionClient } from './native.js';

const CHUNK_BYTES = 640; // 20 ms of PCM S16LE, 16 kHz, mono.
const LEVEL_UPDATE_FRAMES = 5; // One UI update per 100 ms of audio.
const MAX_BUFFER_BYTES = 10 * CHUNK_BYTES; // At most 200 ms waiting behind the active write.
const MAX_WRITE_WAIT_MS = 200;
const KILL_GRACE_MS = 500;
const exec = promisify(execFile);
type Sources = readonly [microphone: string, monitor: string];
export interface LinuxAudioSource { id: string; label: string }
export interface LinuxAudioSources { microphone: LinuxAudioSource[]; system: LinuxAudioSource[] }
class CaptureBacklog extends Error {}

function sourceLabel(name: string, description: unknown, properties: unknown): string {
  const props = properties && typeof properties === 'object' ? properties as Record<string, unknown> : undefined;
  const labels = [description, props?.['device.description'], props?.['node.description'],
    props?.['alsa.name'], props?.['alsa.card_name'], props?.['device.product.name']];
  for (const candidate of labels) {
    if (typeof candidate !== 'string') continue;
    const label = candidate.trim();
    if (label && !/^(?:null|\(null\))$/i.test(label)) return label.slice(0, 256);
  }
  return name;
}

/** Device names are opaque IDs. Only enumerated monitor sources belong to the system channel. */
export async function linuxAvailableSources(signal?: AbortSignal): Promise<LinuxAudioSources> {
  if (process.platform !== 'linux') throw new Error('Live audio is only available on Linux.');
  const { stdout } = await exec('pactl', ['--format=json', 'list', 'sources'], {
    env: { ...process.env, LC_ALL: 'C' }, timeout: 3_000, maxBuffer: 1024 * 1024, signal,
  });
  const raw: unknown = JSON.parse(stdout);
  if (!Array.isArray(raw)) throw new Error('Audio sources unavailable.');
  const sources: LinuxAudioSources = { microphone: [], system: [] };
  for (const item of raw.slice(0, 256)) {
    if (!item || typeof item !== 'object') continue;
    const { name, description, properties, monitor_of_sink: monitor } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name || name.length > 512 || name.startsWith('@') || name.includes('\0')) continue;
    const system = name.endsWith('.monitor') || (monitor !== undefined && monitor !== null
      && monitor !== 4294967295 && monitor !== '4294967295' && monitor !== 'n/a');
    const source = { id: name, label: sourceLabel(name, description, properties) };
    sources[system ? 'system' : 'microphone'].push(source);
  }
  return sources;
}

export async function linuxSources(microphone?: string, monitor?: string, signal?: AbortSignal): Promise<Sources> {
  if (process.platform !== 'linux') throw new Error('Live audio is only available on Linux.');
  const { stdout } = await exec('pactl', ['info'], { env: { ...process.env, LC_ALL: 'C' }, timeout: 3_000, signal });
  const mic = microphone ?? /^Default Source: (.+)$/m.exec(stdout)?.[1]?.trim();
  const sink = /^Default Sink: (.+)$/m.exec(stdout)?.[1]?.trim();
  const system = monitor ?? (sink ? sink + '.monitor' : undefined);
  if (!mic?.trim() || mic.startsWith('@') || mic.endsWith('.monitor') || !system?.endsWith('.monitor')) {
    throw new Error('A separate microphone and monitor are required.');
  }
  return [mic, system];
}

/** Read one bounded chunk at a time. An aborted attempt discards its entire unread pipe. */
async function* capture(source: string, signal: AbortSignal): AsyncGenerator<Buffer> {
  if (signal.aborted) return;
  const child = spawn('parec', [
    '--raw', '--verbose', '--format=s16le', '--rate=16000', '--channels=1',
    '--latency-msec=40', '--process-time-msec=20', '--device=' + source,
  ], { env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnosticTail = '';
  let captureFailure: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    if (captureFailure) return;
    const diagnostic = diagnosticTail + text;
    if (diagnostic.includes('Stream moved to device ')) {
      captureFailure = new Error('Audio capture source changed.');
    } else if (diagnostic.includes('Stream overrun.')) {
      captureFailure = new CaptureBacklog();
    }
    if (captureFailure) child.stdout.destroy(captureFailure);
    // Never log device names or unbounded diagnostics from the recorder.
    diagnosticTail = diagnostic.slice(-32);
  });
  child.on('error', () => { child.stdout.destroy(); });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = () => child.stdout.destroy();
  signal.addEventListener('abort', stop, { once: true });
  const frame = Buffer.alloc(CHUNK_BYTES);
  let used = 0;
  try {
    for await (const data of child.stdout) {
      const bytes: Buffer = data;
      for (let offset = 0; offset < bytes.length && !signal.aborted;) {
        if (captureFailure) throw captureFailure;
        if (child.stdout.readableLength + bytes.length - offset > MAX_BUFFER_BYTES) throw new CaptureBacklog();
        const copied = bytes.copy(frame, used, offset, offset + CHUNK_BYTES - used);
        offset += copied;
        used += copied;
        if (used === CHUNK_BYTES) {
          yield frame;
          used = 0;
        }
      }
    }
    if (!signal.aborted) throw new Error('Audio capture stopped.');
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    try { await closed; } finally { clearTimeout(kill); }
  }
}

/** One second of local-only PCM metering, plus the bounded recorder shutdown grace. */
export async function linuxAudioLevel(track: keyof LinuxAudioSources, sourceId: string,
  signal?: AbortSignal): Promise<{ rms: number; peak: number }> {
  const sources = await linuxAvailableSources(signal);
  if (!sources[track].some((source) => source.id === sourceId)) throw new Error('Audio source unavailable.');
  if (signal?.aborted) throw new Error('Audio measurement cancelled.');
  const stop = new AbortController();
  const captureSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const timeout = setTimeout(() => stop.abort(), 1_000);
  let samples = 0;
  let sum = 0;
  let peak = 0;
  try {
    for await (const frame of capture(sourceId, captureSignal)) {
      if (captureSignal.aborted) break;
      for (let at = 0; at + 1 < frame.length; at += 2) {
        const sample = frame.readInt16LE(at) / 32768;
        peak = Math.max(peak, Math.abs(sample));
        sum += sample * sample;
        ++samples;
      }
    }
    if (signal?.aborted) throw new Error('Audio measurement cancelled.');
    if (!samples) throw new Error('Audio source returned no samples.');
    return { rms: Math.sqrt(sum / samples), peak };
  } finally { clearTimeout(timeout); stop.abort(); }
}

interface LiveAudioOptions {
  sources: Sources;
  meetingId: string;
  client: Pick<NativeSessionClient, 'openAudio'>;
  // Omit for a desktop session explicitly stopped via its AbortSignal.
  durationMs?: number;
  reconnect: boolean;
  /** Omit to preserve the CLI's dual-track capture. Desktop can own each track independently. */
  tracks?: readonly AudioTrack[];
  ready?(track: AudioTrack): void;
  level?(track: AudioTrack, peak: number): void;
  utterance(event: AudioUtterance): void;
  error(message: string): void;
  signal?: AbortSignal;
}

/** Both tracks use the same meeting; a reconnect starts a fresh capture, never a replay. */
export async function streamLinuxAudio(options: LiveAudioOptions): Promise<boolean> {
  const { sources, client, meetingId, utterance, signal, error } = options;
  const deadline = options.durationMs === undefined ? undefined : performance.now() + options.durationMs;
  let lost = false;
  await Promise.all((options.tracks ?? [AudioTrack.MICROPHONE, AudioTrack.SYSTEM]).map(async (track) => {
    const label = track === AudioTrack.MICROPHONE ? 'microphone' : 'system';
    for (let attempt = 0; !signal?.aborted && (deadline === undefined || performance.now() < deadline); attempt++) {
      const input = new AbortController();
      const captureSignal = signal ? AbortSignal.any([signal, input.signal]) : input.signal;
      const audio = client.openAudio(meetingId, track, utterance, signal);
      let captureError = false;
      let ready = false;
      let budgetExpired = false;
      // Wakes a silent capture on remote loss instead of waiting for another chunk.
      void audio.done.catch(() => input.abort());
      const stop = deadline === undefined ? undefined : setTimeout(() => {
        budgetExpired = true;
        input.abort();
        if (!ready) audio.cancel();
      }, Math.max(0, deadline - performance.now()));
      try {
        await audio.ready;
        ready = true;
        if (!signal?.aborted) options.ready?.(track);
        try {
          let frames = 0;
          let peak = 0;
          for await (const frame of capture(sources[track - 1]!, captureSignal)) {
            if (captureSignal.aborted) break;
            if (options.level) {
              for (let at = 0; at < frame.length; at += 2) {
                peak = Math.max(peak, Math.abs(frame.readInt16LE(at)));
              }
              if (++frames === LEVEL_UPDATE_FRAMES) {
                options.level(track, peak / 32768);
                frames = 0;
                peak = 0;
              }
            }
            const writeTimeout = setTimeout(audio.cancel, MAX_WRITE_WAIT_MS);
            try { await audio.write(frame); } finally { clearTimeout(writeTimeout); }
          }
        } catch (failure) {
          captureError = !isNativeAudioLoss(failure) && !(failure instanceof CaptureBacklog);
          throw failure;
        }
        await audio.finish();
        return;
      } catch {
        audio.cancel();
        if (signal?.aborted) return;
        lost = true;
        error(`[audio] ${label}: ${captureError ? 'capture stopped; check the audio source' : 'interrupted'}; some audio was not transmitted.\n`);
        if (budgetExpired || captureError || !options.reconnect || attempt > 0) return;
      } finally {
        clearTimeout(stop);
        input.abort();
      }
    }
  }));
  return lost;
}
