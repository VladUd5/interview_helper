import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { linuxAvailableSources, streamLinuxAudio } from '../src/linux-capture.js';
import { AudioTrack, LOSS_MESSAGE } from '../src/native-audio.js';
import type { NativeSessionClient } from '../src/native.js';

const { execFile, spawn } = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile,
  spawn,
}));

it.runIf(process.platform === 'linux')('uses device properties or the source ID instead of a null PulseAudio label', async () => {
  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, { stdout: JSON.stringify([
    { name: 'alsa-input', description: '(null)', properties: { 'device.description': '(null)', 'alsa.name': 'ALC256 Analog' } },
    { name: 'alsa-output.monitor', description: '(null)', properties: { 'alsa.card_name': 'HDA Intel PCH' } },
    { name: 'plain-input', description: 'null' },
    { name: 'usb-input', description: '  USB headset  ', properties: { 'alsa.name': 'Raw ALSA name' } },
  ]) }));

  expect(await linuxAvailableSources()).toEqual({
    microphone: [
      { id: 'alsa-input', label: 'ALC256 Analog' },
      { id: 'plain-input', label: 'plain-input' },
      { id: 'usb-input', label: 'USB headset' },
    ],
    system: [{ id: 'alsa-output.monitor', label: 'HDA Intel PCH' }],
  });
});

class Recorder extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => { this.stdout.destroy(); queueMicrotask(() => this.emit('close')); });
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function wire(ready = true) {
  const lost = deferred();
  const opened = deferred();
  if (ready) opened.resolve();
  return {
    ready: opened.promise,
    done: lost.promise,
    write: vi.fn<(frame: Buffer) => Promise<void>>().mockResolvedValue(undefined),
    finish: vi.fn(() => { lost.resolve(); return lost.promise; }),
    cancel: vi.fn(() => {
      opened.reject(new Error(LOSS_MESSAGE));
      lost.reject(new Error(LOSS_MESSAGE));
    }),
  };
}

function setup(durationMs: number) {
  const system = wire(), microphone = wire(), resumed = wire();
  const openAudio = vi.fn().mockImplementation((_id, track) => track === AudioTrack.SYSTEM ? system : microphone);
  const error = vi.fn();
  const options = {
    durationMs, reconnect: true, sources: ['mic', 'sink.monitor'] as const, meetingId: 'known-id',
    client: { openAudio } as unknown as NativeSessionClient, utterance: vi.fn(), error,
  };
  return { options, openAudio, error, system, microphone, resumed };
}

it('reports the peak and then silence without starting a second recorder or changing transmitted audio', async () => {
  spawn.mockReset();
  const input = new Recorder();
  spawn.mockReturnValue(input);
  const { options, microphone } = setup(2_000);
  const stop = new AbortController();
  const level = vi.fn();
  const written: Buffer[] = [];
  microphone.write.mockImplementation(async frame => { written.push(Buffer.from(frame)); });
  const done = streamLinuxAudio({ ...options, tracks: [AudioTrack.MICROPHONE], signal: stop.signal, level });
  const silence = Buffer.alloc(5 * 640);
  const signal = Buffer.from(silence);
  signal.writeInt16LE(-16_384, 0);
  try {
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    input.stdout.write(signal);
    await vi.waitFor(() => expect(microphone.write).toHaveBeenCalledTimes(5));
    input.stdout.write(silence);
    await vi.waitFor(() => expect(microphone.write).toHaveBeenCalledTimes(10));
    expect(level.mock.calls).toEqual([[AudioTrack.MICROPHONE, 0.5], [AudioTrack.MICROPHONE, 0]]);
    expect(Buffer.concat(written)).toEqual(Buffer.concat([signal, silence]));
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    stop.abort();
    await done;
  }
});

it('limits a stuck gRPC Ready to the capture budget without opening an input process', async () => {
  spawn.mockReset();
  const { options, openAudio, error } = setup(40);
  const mic = wire(false), monitor = wire(false);
  openAudio.mockReturnValueOnce(mic).mockReturnValueOnce(monitor);
  expect(await streamLinuxAudio(options)).toBe(true);
  expect(mic.cancel).toHaveBeenCalled();
  expect(monitor.cancel).toHaveBeenCalled();
  expect(spawn.mock.calls.length).toBe(0);
  expect(error).toHaveBeenCalledTimes(2);
});

it.each(['backlog', 'transport'])('drops queued frames after %s and reopens with the same meeting ID', async (fault) => {
  spawn.mockReset();
  const { options, openAudio, error, microphone, resumed, system } = setup(600);
  const firstInput = new Recorder(), monitorInput = new Recorder(), secondInput = new Recorder();
  spawn.mockImplementation((_exe, args: string[]) => args.includes('--device=mic')
    ? (spawn.mock.calls.filter(([, cli]) => cli.includes('--device=mic')).length === 1 ? firstInput : secondInput)
    : monitorInput);
  openAudio.mockReturnValueOnce(microphone).mockReturnValueOnce(system).mockReturnValueOnce(resumed);
  const done = streamLinuxAudio(options);
  const initial = Buffer.alloc(640, 0x11);
  const pastDue = Buffer.alloc(640 * 11, 0x22);
  const fresh = Buffer.alloc(640, 0x33);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  firstInput.stdout.write(initial);
  await vi.waitFor(() => expect(microphone.write).toHaveBeenCalledOnce());
  if (fault === 'backlog') firstInput.stdout.write(pastDue);
  else microphone.cancel();
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  secondInput.stdout.write(fresh);
  expect(await done).toBe(true);
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('some audio was not transmitted'));
  expect(microphone.write.mock.calls.map(([frame]) => frame[0])).toEqual([0x11]);
  expect(resumed.write.mock.calls.map(([frame]) => frame[0])).toEqual([0x33]);
  expect(openAudio.mock.calls.map(([id, track]) => [id, track])).toEqual([
    ['known-id', AudioTrack.MICROPHONE], ['known-id', AudioTrack.SYSTEM], ['known-id', AudioTrack.MICROPHONE],
  ]);
  for (const recorder of [firstInput, monitorInput, secondInput]) expect(recorder.kill).toHaveBeenCalledOnce();
  expect(resumed.finish).toHaveBeenCalledOnce();
  expect(system.finish).toHaveBeenCalledOnce();
});

it.each(['exit', 'move'])('reports recorder %s, without retrying the missing source', async (failure) => {
  spawn.mockReset();
  const { options, openAudio, error } = setup(300);
  const microphone = new Recorder(), monitor = new Recorder();
  spawn.mockReturnValueOnce(microphone).mockReturnValueOnce(monitor);
  const done = streamLinuxAudio(options);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  if (failure === 'exit') microphone.stdout.end();
  else {
    microphone.stderr.write('Stream mov');
    microphone.stderr.write('ed to device other_source.');
  }
  expect(await done).toBe(true);
  expect(openAudio).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('capture stopped'));
  expect(microphone.kill).toHaveBeenCalledOnce();
  expect(monitor.kill).toHaveBeenCalledOnce();
});
