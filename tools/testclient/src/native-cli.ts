import type { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import { readLoginCode } from './login-code.js';
import { NativeClient, type NativeConnectionOptions, type NativeSessionClient } from './native.js';
import { AudioTrack, isNativeAudioLoss } from './native-audio.js';
import { readWavPcm } from './wav.js';
import { linuxSources, streamLinuxAudio } from './linux-capture.js';
import { excludeWindow, isXid } from './display-affinity.js';

interface CliDependencies {
  input: Readable & { isTTY?: boolean };
  out(text: string): void;
  error(text: string): void;
  createClient?(options: NativeConnectionOptions): NativeSessionClient;
  signal?: AbortSignal;
}
const USAGE = 'usage: native-testclient --addr <host:port> [--secure [--ca <file>]] --email <email> (--request-code | --code-stdin --title <title> --text <question> [--exclude-window <XID>] [--me <wav> --system <wav> | --live-seconds <1..600> [--mic-source <name>] [--monitor-source <name>]] [--expect-no-reconnect])\n';

export async function runNativeCli(args: string[], io: CliDependencies): Promise<number> {
  let v;
  try {
    v = parseArgs({ args, options: {
      addr: { type: 'string' }, email: { type: 'string' }, secure: { type: 'boolean', default: false }, ca: { type: 'string' },
      'request-code': { type: 'boolean' }, 'code-stdin': { type: 'boolean' }, title: { type: 'string' }, text: { type: 'string' },
      me: { type: 'string' }, system: { type: 'string' }, 'expect-no-reconnect': { type: 'boolean', default: false },
      'live-seconds': { type: 'string' }, 'mic-source': { type: 'string' }, 'monitor-source': { type: 'string' },
      'exclude-window': { type: 'string' },
    } }).values;
  } catch { io.error(USAGE); return 2; }
  const live = v['live-seconds'] !== undefined;
  const seconds = Number(v['live-seconds']);
  if (!v.addr || !v.email?.trim() || (v.ca && !v.secure) || Boolean(v['request-code']) === Boolean(v['code-stdin']) ||
      (v['exclude-window'] !== undefined && (v['request-code'] || !isXid(v['exclude-window']))) ||
      (live && (!Number.isInteger(seconds) || seconds < 1 || seconds > 600 || v.me !== undefined || v.system !== undefined || v['request-code'])) ||
      (!live && (v['mic-source'] !== undefined || v['monitor-source'] !== undefined)) ||
      (v['request-code'] && (v.title !== undefined || v.text !== undefined)) ||
      (v['code-stdin'] && (io.input.isTTY || !v.title?.trim() || !v.text?.trim()))) {
    io.error(USAGE); return 2;
  }
  if (v['exclude-window'] !== undefined) {
    try { await excludeWindow(v['exclude-window'], io.signal); }
    catch { io.error('Capture exclusion is unavailable. Check display-affinity, the X11 session and the window ID.\n'); return 1; }
  }
  let client: NativeSessionClient | undefined;
  let meetingId: string | undefined;
  let failed = false;
  const showUtterance: Parameters<NativeSessionClient['openAudio']>[2] = (u) =>
    io.out(`[audio] ${u.track === AudioTrack.MICROPHONE ? 'microphone' : 'system'}: ${u.text}\n`);
  const playSource = async (pcm: Buffer, track: 1 | 2): Promise<void> => {
    if (!client || !meetingId) return;
    let at = 0;
    let reconnects = 0;
    let pendingChunkBytes = 0;
    while (at < pcm.length) {
      const audio = client.openAudio(meetingId, track, showUtterance, io.signal);
      try {
        await audio.ready;
        while (at < pcm.length) {
          const chunk = pcm.subarray(at, at + 3200);
          pendingChunkBytes = chunk.length;
          await audio.write(chunk);
          at += chunk.length;
          pendingChunkBytes = 0;
        }
        await audio.finish();
        return;
      } catch (error) {
        if (!isNativeAudioLoss(error)) throw error;
        io.error('Audio interrupted; some audio was not transmitted. Reconnect explicitly; unsent audio is not replayed.\n');
        failed = true;
        at += pendingChunkBytes;
        pendingChunkBytes = 0;
        if (v['expect-no-reconnect'] || reconnects >= 1) {
          failed = true;
          return;
        }
        reconnects++;
      }
    }
  };
  try {
    client = (io.createClient ?? ((options) => new NativeClient(options)))({ addr: v.addr, secure: v.secure, caFile: v.ca });
    if (v['request-code']) {
      await client.requestLoginCode(v.email);
      io.out('Login code requested.\n');
    } else {
      let sources;
      if (live) {
        try { sources = await linuxSources(v['mic-source'], v['monitor-source'], io.signal); }
        catch { io.error('Live audio sources are unavailable. Check pactl, the microphone and the output monitor.\n'); return 1; }
      }
      const code = await readLoginCode(io.input, io.signal);
      if (io.signal?.aborted) throw new Error('cancelled');
      await client.confirmLogin(v.email, code);
      if (io.signal?.aborted) throw new Error('cancelled');
      meetingId = (await client.openMeeting(v.title!)).meetingId;
      if (sources) {
        failed = await streamLinuxAudio({
          sources, meetingId, client, durationMs: seconds * 1000, reconnect: !v['expect-no-reconnect'],
          utterance: showUtterance, error: io.error, signal: io.signal,
        });
      }
      if (v.me) {
        await playSource(readWavPcm(v.me!), AudioTrack.MICROPHONE);
      }
      if (v.system) {
        await playSource(readWavPcm(v.system!), AudioTrack.SYSTEM);
      }
      await client.askText(meetingId, v.text!, io.out, io.signal);
      io.out('\n');
    }
  } catch {
    io.error('Request failed or cancelled. Partial output is retained; meeting and question requests are not retried.\n');
    failed = true;
  } finally {
    // Only a known ID can be closed safely. Never repeat a possibly accepted OpenMeeting/AskText/CloseMeeting.
    if (meetingId && client) {
      try { await client.closeMeeting(meetingId); }
      catch { io.error('Meeting close was not confirmed.\n'); failed = true; }
    }
    client?.close();
  }
  return failed ? 1 : 0;
}
