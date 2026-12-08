import { expect, it } from 'vitest';
import type { SpeechModel } from '@ia/shared';
import { MemoryCore } from '../src/core/memory-core.js';
import { MeetingEngine } from '../src/engine/engine.js';
import type { SpeechOpen, SpeechProvider } from '../src/providers/speech.js';
import { memorySink, testDeps } from './helpers/deps.js';

const nexara: SpeechModel = { key: 'nexara-realtime', provider: 'nexara', model: 'nexara-realtime' };

it('routes two authenticated meetings to four isolated streams, and only publishes on authoritative final', async () => {
  const core = new MemoryCore();
  const original = core.openMeeting.bind(core);
  let selected = nexara;
  core.openMeeting = async (a) => {
    const snapshot = await original(a);
    return { ...snapshot, models: { ...snapshot.models, speech: selected } };
  };
  const sockets: { options: SpeechOpen; bytes: Buffer[]; closed: boolean }[] = [];
  const speech: SpeechProvider = { authoritativeTurns: true, open(options) {
    const socket = { options, bytes: [] as Buffer[], closed: false };
    sockets.push(socket);
    return { write(data) { socket.bytes.push(Buffer.from(data)); }, close() { socket.closed = true; } };
  } };
  const sink = memorySink();
  const engine = new MeetingEngine(testDeps({ core, sink, speech }));
  try {
    const a = await engine.openMeeting({ userId: 'u1', title: '', autoAnswer: false });
    const b = await engine.openMeeting({ userId: 'u2', title: '', autoAnswer: false });
    expect(sockets.map((socket) => socket.options.lane)).toEqual(['me', 'them', 'me', 'them']);
    expect(sockets.every((socket) => socket.options.model === 'nexara-realtime')).toBe(true);
    const handle = await engine.attachLane({ meetingId: b.meetingId, userId: 'u2', lane: 'them', onUtterance() {}, onEnd() {} });
    handle.audio(Buffer.from([7, 0]));
    expect(sockets.map((socket) => socket.bytes.length)).toEqual([0, 0, 0, 1]);
    const remote = sockets[3]!.options.onSignal;
    remote({ kind: 'transcript', text: ' How do', startSec: 0, endSec: 0.5 });
    remote({ kind: 'speech_ended', endSec: 0.5 });
    remote({ kind: 'speech_resumed', turn: 1, startSec: 0.7 });
    expect(sink.events.filter((e) => e.type === 'utterance')).toEqual([]);
    remote({ kind: 'turn_end', text: 'How do locks work?', startSec: 0, endSec: 1 });
    expect(sink.events.filter((e) => e.type === 'utterance')).toMatchObject([
      { meetingId: b.meetingId, lane: 'them', text: 'How do locks work?', confidence: null },
    ]);
    selected = { key: 'old', provider: 'deepgram', model: 'nova-3' };
    await expect(engine.openMeeting({ userId: 'u3', title: '', autoAnswer: false })).rejects.toMatchObject({ code: 'restarting' });
    expect(engine.activeMeetings().map((meeting) => meeting.meetingId)).toEqual([a.meetingId, b.meetingId]);
  } finally { await engine.shutdown(); }
  expect(sockets.every((socket) => socket.closed)).toBe(true);
});

it('never accepts a Nexara catalog route on a different speech provider', async () => {
  const core = new MemoryCore();
  const original = core.openMeeting.bind(core);
  core.openMeeting = async (input) => {
    const snapshot = await original(input);
    return { ...snapshot, models: { ...snapshot.models, speech: nexara } };
  };
  const engine = new MeetingEngine(testDeps({ core }));
  try {
    await expect(engine.openMeeting({ userId: 'u1', title: '', autoAnswer: false })).rejects.toMatchObject({ code: 'restarting' });
    expect(core.closed).toHaveLength(1);
  } finally { await engine.shutdown(); }
});
