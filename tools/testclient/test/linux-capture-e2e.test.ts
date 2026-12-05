import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { FIXED_CODE, SECRET, startCoreApp } from '../../../apps/core/test/helpers/app.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { FakeSpeech } from '../../../apps/node/src/providers/speech-fake.js';
import { linuxSources } from '../src/linux-capture.js';
import { NativeClient } from '../src/native.js';
import { runNativeCli } from '../src/native-cli.js';

const exec = promisify(execFile);
const sampleRate = 16_000;
const toneHz = 1_000;

function hasTestTone(pcm: Buffer): boolean {
  let correlation = 0, quadrature = 0;
  const count = pcm.length / 2;
  for (let sample = 0; sample < count; sample++) {
    const phase = 2 * Math.PI * toneHz * sample / sampleRate;
    const value = pcm.readInt16LE(sample * 2);
    correlation += value * Math.cos(phase);
    quadrature += value * Math.sin(phase);
  }
  return Math.hypot(correlation, quadrature) / count > 2_000;
}

// This opt-in test uses the default physical microphone and an isolated
// temporary output. No microphone samples are written to disk or printed.
it.skipIf(process.env.NATIVE_LINUX_AUDIO_E2E !== '1')('Linux CLI separates sources and reports removal of the output while capturing', async () => {
  const [microphone] = await linuxSources();
  const sink = 'ia_live_test_' + process.pid;
  const { stdout: module } = await exec('pactl', ['load-module', 'module-null-sink', 'sink_name=' + sink]);
  let moduleLoaded = true;
  let files: string | undefined;
  let player: ChildProcess | undefined;
  let playback: Promise<number | null> | undefined;
  let done: Promise<number> | undefined;
  const abort = new AbortController();
  try {
    files = await mkdtemp(join(tmpdir(), 'ia-live-test-'));
    const script = join(files, 'fake.json');
    await writeFile(script, JSON.stringify([
      { lane: 'me', atSec: 0.1, text: 'Mic' },
      { lane: 'them', atSec: 0.1, text: 'System' },
    ]));
    const core = await startCoreApp({ listen: true });
    const httpCore = new HttpCore({ url: core.url, secret: SECRET });
    const node = buildNode({
      core: httpCore, log: pino({ level: 'silent' }),
      env: { GRPC_PORT: '0', HTTP_PORT: '0', FAKE_SPEECH_SCRIPT: script },
    });
    try {
      const email = 'native-live-linux@example.test';
      await core.allow(email);
      const { addr } = await node.start();
      const speech = node.providers.speech;
      if (!(speech instanceof FakeSpeech)) throw new Error('Expected fake speech');
      const attach = vi.spyOn(node.engine, 'attachLane');
      const client = new NativeClient({ addr });
      try { await client.requestLoginCode(email); } finally { client.close(); }
      const input = new PassThrough();
      const output: string[] = [];
      const errors: string[] = [];
      done = runNativeCli(['--addr', addr, '--email', email, '--code-stdin', '--title', 'Linux capture',
        '--text', 'Ответь вручную', '--live-seconds', '4', '--mic-source', microphone,
        '--monitor-source', sink + '.monitor'], {
        input, out: (line) => output.push(line), error: (line) => errors.push(line), signal: abort.signal,
      });
      input.end(FIXED_CODE + '\n');
      await expect.poll(() => speech.streams('me')[0]?.bytes ?? 0, { timeout: 2_000 }).toBeGreaterThan(0);
      await expect.poll(() => speech.streams('them')[0]?.bytes ?? 0, { timeout: 2_000 }).toBeGreaterThan(0);
      const mic = speech.streams('me')[0]!;
      const system = speech.streams('them')[0]!;
      const micWrite = vi.spyOn(mic, 'write');
      const original = system.write.bind(system);
      let heardAt: number | undefined;
      vi.spyOn(system, 'write').mockImplementation((pcm) => {
        if (heardAt === undefined && hasTestTone(pcm)) heardAt = performance.now();
        original(pcm);
      });

      const tone = Buffer.alloc(sampleRate * 2 / 2);
      for (let i = 0; i < tone.length / 2; i++) {
        tone.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * toneHz * i / sampleRate)), i * 2);
      }
      const tonePlayer = spawn('pacat', ['--playback', '--raw', '--device=' + sink, '--rate=16000',
        '--channels=1', '--format=s16le', '--latency-msec=40'], { stdio: ['pipe', 'ignore', 'ignore'] });
      player = tonePlayer;
      const startedAt = performance.now();
      playback = new Promise<number | null>((resolve) => tonePlayer.once('close', resolve));
      tonePlayer.on('error', () => undefined);
      tonePlayer.stdin.on('error', () => undefined);
      tonePlayer.stdin.end(tone);
      await expect.poll(() => heardAt, { timeout: 2_000 }).toBeDefined();
      expect(await playback).toBe(0);
      await expect.poll(() => output.join(''), { timeout: 2_000 }).toContain('[audio] microphone: Mic\n');
      await expect.poll(() => output.join(''), { timeout: 2_000 }).toContain('[audio] system: System\n');
      await exec('pactl', ['unload-module', module.trim()]);
      moduleLoaded = false;
      expect(await done).toBe(1);
      expect(errors).toEqual([expect.stringContaining('[audio] system: capture stopped')]);
      expect(output.filter((line) => !line.startsWith('[audio]')).join('').trim()).not.toBe('');
      expect(micWrite.mock.calls.length).toBeGreaterThan(0);
      expect(micWrite.mock.calls.some(([pcm]) => hasTestTone(pcm))).toBe(false);
      expect(attach.mock.calls.map(([arg]) => arg.lane).sort()).toEqual(['me', 'them']);
      expect(new Set(attach.mock.calls.map(([arg]) => arg.meetingId)).size).toBe(1);
      expect(node.engine.activeLanes()).toBe(0);
      expect(node.engine.activeMeetings()).toEqual([]);
      expect(mic.closed && system.closed).toBe(true);
      // Includes local playback startup and capture, excludes STT/model latency.
      console.info('Local tone submission to node PCM: %d ms', Math.round(heardAt! - startedAt));
    } finally {
      abort.abort();
      await done?.catch(() => undefined);
      await node.stop(); await httpCore.close(); await core.stop();
    }
  } finally {
    player?.kill();
    await playback;
    if (moduleLoaded) await exec('pactl', ['unload-module', module.trim()]);
    if (files) await rm(files, { recursive: true, force: true });
  }
}, 20_000);
