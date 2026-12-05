import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { NativeAudioStream, AudioTrack, playNativePcm, NATIVE_AUDIO_TIMEOUT_MS } from '../src/native-audio.js';

class Wire extends EventEmitter {
  blocked = false;
  callbacks: (() => void)[] = [];
  write = vi.fn((_frame: object, callback: () => void) => { this.callbacks.push(callback); return !this.blocked; });
  end = vi.fn();
  cancel = vi.fn();
  flush() { this.callbacks.splice(0).forEach((callback) => callback()); }
}
const setup = () => {
  const wire = new Wire(), utterance = vi.fn(), cleanup = vi.fn();
  const audio = new NativeAudioStream(wire as any, 'meeting', AudioTrack.MICROPHONE, utterance, cleanup);
  return { wire, audio, utterance, cleanup };
};
const ready = async (wire: Wire) => { wire.flush(); wire.emit('data', { event: 'ready', ready: {} }); await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

it('sends only open until ready, numeric track, bytes Buffer and camelCase utterance', async () => {
  const { audio, wire, utterance, cleanup } = setup();
  expect(wire.write.mock.calls[0]?.[0]).toEqual({ open: { meetingId: 'meeting', track: 1 } });
  const written = audio.write(Buffer.alloc(640));
  expect(wire.write).toHaveBeenCalledTimes(1);
  await ready(wire); await audio.ready;
  expect(wire.write.mock.calls[1]?.[0]).toEqual({ pcm: Buffer.alloc(640) });
  wire.flush(); await written;
  const message = { id: 'utterance', track: 1, text: 'слова', startMs: 10, endMs: 310 };
  wire.emit('data', { event: 'utterance', utterance: message });
  expect(utterance).toHaveBeenCalledWith(message);
  const done = audio.finish();
  await vi.waitFor(() => expect(wire.end).toHaveBeenCalledOnce());
  wire.emit('end');
  let finished = false; void done.then(() => { finished = true; }); await Promise.resolve(); expect(finished).toBe(false);
  wire.emit('status', { code: 0 }); await done;
  expect(audio.state).toBe('finished'); expect(cleanup).toHaveBeenCalledOnce();
  expect(wire.listenerCount('data')).toBe(0); expect(wire.listenerCount('drain')).toBe(0);
});

it('file producer waits for callback AND drain, with no growing outbound queue', async () => {
  const { audio, wire } = setup(); await ready(wire); wire.blocked = true;
  const playing = playNativePcm(audio, Buffer.alloc(6400));
  await Promise.resolve(); wire.flush(); await Promise.resolve();
  expect(wire.write).toHaveBeenCalledTimes(2);
  wire.blocked = false; wire.emit('drain'); await vi.waitFor(() => expect(wire.write).toHaveBeenCalledTimes(3));
  wire.flush(); await playing;
  expect(wire.write.mock.calls.slice(1).map(([frame]) => frame)).toEqual([{ pcm: Buffer.alloc(3200) }, { pcm: Buffer.alloc(3200) }]);
  audio.cancel(); await expect(audio.done).rejects.toThrow('some audio was not transmitted');
});

it('concurrent realtime producer fails explicitly instead of retaining another chunk', async () => {
  const { audio, wire } = setup(); await ready(wire);
  const first = audio.write(Buffer.alloc(640));
  const second = audio.write(Buffer.alloc(640));
  await expect(first).rejects.toThrow('some audio was not transmitted');
  await expect(second).rejects.toThrow('some audio was not transmitted');
  expect(audio.state).toBe('lost'); expect(wire.cancel).toHaveBeenCalledOnce();
  expect(wire.write).toHaveBeenCalledTimes(2);
});

it.each([0, 1, 6402])('invalid chunk %s never reaches wire', async (bytes) => {
  const { audio, wire } = setup(); await ready(wire);
  await expect(audio.write(Buffer.alloc(bytes))).rejects.toThrow('Invalid PCM chunk');
  expect(wire.write).toHaveBeenCalledTimes(1); audio.cancel();
});

it.each(['error', 'close'])('transport %s is loss, no hidden replay and no raw diagnostics', async (event) => {
  const { audio, wire, cleanup } = setup(); await ready(wire); wire.blocked = true;
  const writing = audio.write(Buffer.alloc(640));
  wire.emit(event, new Error('secret-token secret-transcript'));
  await expect(writing).rejects.toThrow('some audio was not transmitted');
  await expect(audio.finish()).rejects.not.toThrow(/secret-token|secret-transcript/);
  expect(audio.state).toBe('lost'); expect(cleanup).toHaveBeenCalledOnce();
  expect(wire.listenerCount('drain')).toBe(0);
  expect(wire.write).toHaveBeenCalledTimes(2);
});

it('premature status OK is not successful completion', async () => {
  const { audio, wire } = setup(); await ready(wire); wire.emit('status', { code: 0 });
  await expect(audio.done).rejects.toThrow('some audio was not transmitted');
});

it('status OK received before sending EOF fails even after requesting finish', async () => {
  const { audio, wire } = setup(); await ready(wire);
  const finishing = audio.finish();
  wire.emit('status', { code: 0 });
  await expect(finishing).rejects.toThrow('some audio was not transmitted');
  expect(wire.end).not.toHaveBeenCalled();
  expect(wire.cancel).toHaveBeenCalledOnce();
});

it.each(['ready', 'write', 'finish'])('bounded timeout while waiting for %s cleans up', async (stage) => {
  vi.useFakeTimers(); const { audio, wire } = setup();
  if (stage !== 'ready') await ready(wire);
  const waiting = stage === 'ready' ? audio.ready : stage === 'write' ? audio.write(Buffer.alloc(640)) : audio.finish();
  const rejected = expect(waiting).rejects.toThrow('some audio was not transmitted');
  await vi.advanceTimersByTimeAsync(NATIVE_AUDIO_TIMEOUT_MS); await rejected;
  expect(wire.cancel).toHaveBeenCalledOnce(); expect(wire.listenerCount('drain')).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancellation before ready rejects a pending write and ignores late data', async () => {
  const { audio, wire, utterance } = setup(); const writing = audio.write(Buffer.alloc(640)); audio.cancel();
  wire.emit('data', { event: 'ready', ready: {} }); wire.emit('data', { event: 'utterance', utterance: {} });
  await expect(writing).rejects.toThrow('some audio was not transmitted');
  expect(wire.write).toHaveBeenCalledTimes(1); expect(utterance).not.toHaveBeenCalled();
});
