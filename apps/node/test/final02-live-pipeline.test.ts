import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import WebSocket, { WebSocketServer } from 'ws';
import { CoreError, type DesktopDocumentFragment, type Snapshot, type SpeechModel, type TextModel } from '@ia/shared';
import { loadEngineConfig } from '../src/config.js';
import { MemoryCore } from '../src/core/memory-core.js';
import { searchDesktopDocumentsWithinBudget } from '../src/core/desktop-documents.js';
import { MeetingEngine } from '../src/engine/engine.js';
import { Meeting } from '../src/engine/meeting.js';
import type { DesktopEvent } from '../src/engine/session.js';
import { NexaraSpeech } from '../src/providers/speech-nexara.js';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from '../src/providers/speech.js';
import { OpenAiText } from '../src/providers/text-openai.js';
import type { TextEvent, TextProvider, TextRequest } from '../src/providers/text.js';
import {
  buildCandidateCatalog,
  discoverModels,
  isOperatorVerifiedEvidence,
  probeCandidateRoute,
  renderCandidateCatalogYaml,
} from '../src/providers/model-discovery.js';
import { answerSample } from '../src/model-benchmark.js';
import { memorySink, testDeps } from './helpers/deps.js';

const NEXARA_MODEL: SpeechModel = { key: 'nexara-realtime', provider: 'nexara', model: 'nexara-realtime' };
const SILENT_LOG = pino({ level: 'silent' });

function makeNexaraCore(): MemoryCore {
  const core = new MemoryCore();
  const origOpen = core.openMeeting.bind(core);
  const origStart = core.startSession.bind(core);
  const origResume = core.resumeSession.bind(core);
  core.openMeeting = async (a) => {
    const snap = await origOpen(a);
    return { ...snap, models: { ...snap.models, speech: NEXARA_MODEL } };
  };
  core.startSession = async (a) => {
    const res = await origStart(a);
    return { ...res, snapshot: { ...res.snapshot, models: { ...res.snapshot.models, speech: NEXARA_MODEL } } };
  };
  core.resumeSession = async (a) => {
    const res = await origResume(a);
    return { ...res, snapshot: { ...res.snapshot, models: { ...res.snapshot.models, speech: NEXARA_MODEL } } };
  };
  return core;
}

describe('FINAL-02 live Nexara STT, capacity, reconnect & cancellation', () => {
  const servers: WebSocketServer[] = [];
  const httpServers: Server[] = [];
  const providers: NexaraSpeech[] = [];
  const engines: MeetingEngine[] = [];

  async function startWsServer(
    onConnection?: (ws: WebSocket, req: IncomingMessage) => void,
  ): Promise<{ url: string; server: WebSocketServer }> {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    servers.push(server);
    if (onConnection) server.on('connection', onConnection);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    return { url: `ws://127.0.0.1:${port}/v1/transcribe`, server };
  }

  async function startHttpServer(
    handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void,
  ): Promise<string> {
    const server = createServer(handler);
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}/v1`;
  }

  afterEach(async () => {
    for (const e of engines.splice(0)) await e.shutdown();
    for (const p of providers.splice(0)) await p.shutdown();
    for (const s of servers.splice(0)) {
      for (const client of s.clients) client.terminate();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const h of httpServers.splice(0)) {
      await new Promise<void>((resolve) => h.close(() => resolve()));
    }
  });

  it('enforces Nexara delay_ms=80 PCM16/16kHz mono, no ready before handshake, and measures provider RTT during active audio', async () => {
    const observed: { urls: string[]; auths: (string | undefined)[]; pings: number } = { urls: [], auths: [], pings: 0 };
    const { url } = await startWsServer((ws, req) => {
      observed.urls.push(req.url ?? '');
      observed.auths.push(req.headers.authorization);
      ws.on('ping', () => { observed.pings++; });
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 80 }));
          ws.close(1000);
        }
      });
      // Delay session.created slightly to prove 'connected' is never emitted before handshake.
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
        }
      }, 40);
    });

    const speech = new NexaraSpeech({ apiKey: 'test-nexara-secret', url, maxStreams: 2, log: SILENT_LOG });
    providers.push(speech);
    const signals: SpeechSignal[] = [];
    const stream = speech.open({ lane: 'them', model: 'ignored', language: 'ru', terms: [], onSignal: (s) => signals.push(s) });

    // Before session.created, only 'connecting' is allowed — never 'connected'.
    expect(signals).toEqual([{ kind: 'status', state: 'connecting' }]);

    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected')).toBe(true), { timeout: 3000 });
    expect(new URLSearchParams(observed.urls[0]?.split('?')[1])).toEqual(new URLSearchParams({
      encoding: 'pcm_s16le', sample_rate: '16000', channels: '1', diarize: 'false', turn_detection: 'smart', delay_ms: '80',
    }));
    expect(observed.auths[0]).toBe('Bearer test-nexara-secret');

    // Configured 80 ms must NEVER be reported as measured firstWordMs when no speech.started onset exists.
    stream.write(Buffer.alloc(2560, 3));
    const internal = stream as unknown as { sendKeepalive(): void };
    // Even with recent audio, WS ping measures real provider transport RTT.
    internal.sendKeepalive();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'status' && s.state === 'connected' && typeof s.rttMs === 'number')).toBe(true), { timeout: 3000 });
    expect(observed.pings).toBe(1);
    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true), { timeout: 3000 });
  });

  it('reserves both me and them lanes atomically or fails with actionable error without leaking a single stream', async () => {
    const { url } = await startWsServer((ws) => {
      ws.on('message', (data, isBinary) => {
        if (!isBinary && data.toString().includes('input_audio.end')) {
          ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 0 }));
          ws.close(1000);
        }
      });
      ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
    });

    // maxStreams: 3 -> Meeting 1 takes 2 lanes (1 slot left). Meeting 2 MUST fail atomically with 0 leaked slots!
    const speech = new NexaraSpeech({ apiKey: 'test-key', url, maxStreams: 3, log: SILENT_LOG });
    providers.push(speech);
    const core = makeNexaraCore();
    const engine = new MeetingEngine(testDeps({ core, speech }));
    engines.push(engine);

    const m1 = await engine.openMeeting({ userId: 'u1', title: 'first', autoAnswer: false });
    expect(speech.capacity).toEqual({ active: 2, max: 3, available: 1 });

    // Direct openPair must also fail atomically with 0 leaked slots.
    expect(() => speech.openPair(
      { lane: 'me', model: 'nexara-realtime', language: 'ru', terms: [], onSignal() {} },
      { lane: 'them', model: 'nexara-realtime', language: 'ru', terms: [], onSignal() {} },
    )).toThrow(/capacity.*2 independent lanes/);
    expect(speech.capacity.active).toBe(2);

    // Meeting 2 via engine must fail with actionable 'limit' error and leave active === 2 (no leaked single stream!).
    await expect(engine.openMeeting({ userId: 'u2', title: 'second', autoAnswer: false }))
      .rejects.toMatchObject({ code: 'limit', message: expect.stringContaining('два независимых канала') });
    expect(speech.capacity.active).toBe(2);
    expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([m1.meetingId]);

    // Closing meeting 1 releases both streams so meeting 2 can now succeed.
    await engine.closeMeeting({ meetingId: m1.meetingId, userId: 'u1' });
    await vi.waitFor(() => expect(speech.capacity.active).toBe(0), { timeout: 3000 });
    const m2 = await engine.openMeeting({ userId: 'u2', title: 'second-retry', autoAnswer: false });
    expect(speech.capacity.active).toBe(2);
    expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([m2.meetingId]);
  });

  it('rolls back the first lane if a provider fails opening the second lane (mock provider without canOpenLanes)', async () => {
    const opened: { lane: string; closed: boolean }[] = [];
    const flakySpeech: SpeechProvider = {
      authoritativeTurns: true,
      open(o) {
        if (opened.length >= 1) throw new Error('second lane rejected');
        const rec = { lane: o.lane, closed: false };
        opened.push(rec);
        return { write() {}, close() { rec.closed = true; } };
      },
    };
    const core = makeNexaraCore();
    const engine = new MeetingEngine(testDeps({ core, speech: flakySpeech }));
    engines.push(engine);

    await expect(engine.openMeeting({ userId: 'u1', title: 'atomic-rollback', autoAnswer: false }))
      .rejects.toMatchObject({ code: 'limit' });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.closed).toBe(true);
    expect(engine.activeMeetings()).toHaveLength(0);
    expect(core.closed).toHaveLength(1);
  });

  it('refuses any fallback STT provider on Nexara engine and refuses Nexara profile on non-Nexara engine', async () => {
    const core = new MemoryCore();
    const origOpen = core.openMeeting.bind(core);
    let speechProfile: SpeechModel = { key: 'deepgram-nova-3', provider: 'deepgram', model: 'nova-3' };
    core.openMeeting = async (a) => {
      const snap = await origOpen(a);
      return { ...snap, models: { ...snap.models, speech: speechProfile } };
    };
    const nexaraStub: SpeechProvider = {
      authoritativeTurns: true,
      open: () => ({ write() {}, close() {} }),
    };
    const nexaraEngine = new MeetingEngine(testDeps({ core, speech: nexaraStub }));
    engines.push(nexaraEngine);
    await expect(nexaraEngine.openMeeting({ userId: 'u1', title: '', autoAnswer: false }))
      .rejects.toMatchObject({ code: 'restarting' });

    speechProfile = NEXARA_MODEL;
    const legacyEngine = new MeetingEngine(testDeps({ core }));
    engines.push(legacyEngine);
    await expect(legacyEngine.openMeeting({ userId: 'u2', title: '', autoAnswer: false }))
      .rejects.toMatchObject({ code: 'restarting' });
  });

  it('keeps drafts distinct from finals, deduplicates reconnect/duplicate turn.end, disables desktop earlyStart, and cancels on permission loss', async () => {
    const streams: { lane: string; onSignal: SpeechOpen['onSignal']; closed: boolean }[] = [];
    const speech: SpeechProvider = {
      authoritativeTurns: true,
      open(o) {
        const entry = { lane: o.lane, onSignal: o.onSignal, closed: false };
        streams.push(entry);
        o.onSignal({ kind: 'status', state: 'connected' });
        return { write() {}, close() { entry.closed = true; } };
      },
    };
    const core = makeNexaraCore();
    const sink = memorySink();
    // Explicitly try enabling earlyStart in config — desktop MUST force earlyStart: false!
    const engine = new MeetingEngine(testDeps({
      core, speech, sink,
      config: { ...loadEngineConfig({}), earlyStart: true, classifierEnabled: true },
    }));
    engines.push(engine);

    const userId = randomUUID();
    const initial = await engine.getActiveSession(userId);
    const started = await engine.startSession({
      userId,
      opId: randomUUID(),
      commandLease: initial.startCommandLease,
      contextRevision: core.sessionContext(userId).revision,
    });
    const events: DesktopEvent[] = [];
    const watcher = await engine.watchSession({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch, commandLease: started.commandLease, afterSeq: 0,
    });
    const collect = (async () => {
      try { for await (const ev of watcher) events.push(ev); } catch { /* closed */ }
    })();

    await engine.setSessionAutoAnswer({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch,
      commandLease: started.commandLease, opId: randomUUID(), enabled: true,
    });

    const them = streams.find((s) => s.lane === 'them')!;
    // Draft transcript and provisional silence MUST NOT create utterances or trigger auto-answer.
    them.onSignal({ kind: 'transcript', text: 'What is a', startSec: 0, endSec: 0.4, firstWordMs: 120 });
    them.onSignal({ kind: 'speech_ended', turn: 0, endSec: 0.4 });
    them.onSignal({ kind: 'speech_resumed', turn: 0, startSec: 0.6 });
    them.onSignal({ kind: 'transcript', text: ' mutex?', startSec: 0.6, endSec: 1.0 });
    expect(sink.events.filter((e) => e.type === 'utterance')).toHaveLength(0);
    expect(sink.events.filter((e) => e.type === 'request')).toHaveLength(0);
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'transcriptDraft' && e.lane === 'them' && e.questionText === 'What is a')).toBe(true), { timeout: 2000 });

    // Authoritative turn.end triggers ONE utterance and ONE auto-answer turn.
    them.onSignal({ kind: 'speech_ended', turn: 0, endSec: 1.0 });
    them.onSignal({ kind: 'turn_end', turn: 0, text: 'What is a mutex?', startSec: 0, endSec: 1.0, confidence: 0.95 });
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'turnEnded')).toBe(true), { timeout: 3000 });
    expect(sink.events.filter((e) => e.type === 'request' && e.kind === 'auto')).toHaveLength(1);
    expect(events.some((e) => e.kind === 'speechRecognition' && e.recognitionMetric === 'firstWord' && e.recognitionMs === 120)).toBe(true);
    expect(events.some((e) => e.kind === 'speechRecognition' && e.recognitionMetric === 'silenceToFinal')).toBe(true);

    // Asking last question for the same questionId reuses the existing turn (once per question).
    const qEvent = events.find((e) => e.kind === 'utterance' && e.questionId);
    expect(qEvent?.questionId).toBeTruthy();
    await engine.askSessionLast({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch,
      commandLease: started.commandLease, opId: randomUUID(), expectedQuestionId: qEvent!.questionId!,
      reader: { maxBufferedBytes: 64 * 1024, onOverflow() {} },
    });
    expect(sink.events.filter((e) => e.type === 'request')).toHaveLength(1);

    // Reattaching a lane cancels the old handle so stale audio/close calls are ignored.
    let oldEnded = false;
    const h1 = await engine.attachLane({
      meetingId: started.meetingId, userId, lane: 'them',
      sessionScope: { expectedEpoch: started.epoch, commandLease: started.commandLease },
      onUtterance() {}, onEnd() { oldEnded = true; },
    });
    const h2 = await engine.attachLane({
      meetingId: started.meetingId, userId, lane: 'them',
      sessionScope: { expectedEpoch: started.epoch, commandLease: started.commandLease },
      onUtterance() {}, onEnd() {},
    });
    expect(oldEnded).toBe(true);
    h1.close();
    expect(engine.activeLanes()).toBe(1);
    h2.close();

    // Simulate permission loss / logout -> immediately cancels callbacks and releases BOTH Nexara streams!
    core.verifySessionCommandLease = async () => { throw new CoreError('access_denied'); };
    await expect(engine.setSessionAutoAnswer({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch,
      commandLease: started.commandLease, opId: randomUUID(), enabled: false,
    })).rejects.toMatchObject({ code: 'access_denied' });
    expect(streams.every((s) => s.closed)).toBe(true);
    expect(engine.activeMeetings()).toHaveLength(0);
    await collect;
  });

  it('classifies unsure utterances in desktop sessions and triggers auto-answer when classifier confirms', async () => {
    const streams: { lane: string; onSignal: SpeechOpen['onSignal']; closed: boolean }[] = [];
    const speech: SpeechProvider = {
      authoritativeTurns: true,
      open(o) {
        const entry = { lane: o.lane, onSignal: o.onSignal, closed: false };
        streams.push(entry);
        o.onSignal({ kind: 'status', state: 'connected' });
        return { write() {}, close() { entry.closed = true; } };
      },
    };
    const core = makeNexaraCore();
    const sink = memorySink();
    let classifierCalls = 0;
    const textProvider: TextProvider = {
      async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
        if (req.maxTokens === 3) {
          classifierCalls++;
          yield { type: 'delta', text: 'yes' };
          return;
        }
        yield { type: 'delta', text: 'Ответ на неявный вопрос' };
      },
    };
    const engine = new MeetingEngine(testDeps({
      core, speech, sink,
      text: () => textProvider,
      config: { ...loadEngineConfig({}), earlyStart: true, classifierEnabled: true, classifierTimeoutMs: 2000 },
    }));
    engines.push(engine);

    const userId = randomUUID();
    const initial = await engine.getActiveSession(userId);
    const started = await engine.startSession({
      userId,
      opId: randomUUID(),
      commandLease: initial.startCommandLease,
      contextRevision: core.sessionContext(userId).revision,
    });
    const events: DesktopEvent[] = [];
    const watcher = await engine.watchSession({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch, commandLease: started.commandLease, afterSeq: 0,
    });
    const collect = (async () => {
      try { for await (const ev of watcher) events.push(ev); } catch { /* closed */ }
    })();

    await engine.setSessionAutoAnswer({
      userId, meetingId: started.meetingId, expectedEpoch: started.epoch,
      commandLease: started.commandLease, opId: randomUUID(), enabled: true,
    });

    const them = streams.find((s) => s.lane === 'them')!;
    // Declarative-looking phrase with >=4 words -> rule detector returns 'unsure', classifier confirms 'yes'.
    them.onSignal({ kind: 'turn_end', turn: 0, text: 'интересно узнать про ваш опыт с индексами в постгресе', startSec: 0, endSec: 2.5, confidence: 0.92 });
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'turnEnded')).toBe(true), { timeout: 3000 });
    expect(sink.events.filter((e) => e.type === 'request' && e.kind === 'auto')).toHaveLength(1);
    const utt = events.find((e) => e.kind === 'utterance' && e.lane === 'them');
    expect(classifierCalls).toBe(1);
    expect(utt?.verdict).toBe('question');

    // Second unsure utterance where classifier answers 'no' -> stays 'unsure', no auto-answer.
    const prevRequests = sink.events.filter((e) => e.type === 'request').length;
    textProvider.stream = async function* (req: TextRequest): AsyncGenerator<TextEvent> {
      if (req.maxTokens === 3) {
        classifierCalls++;
        yield { type: 'delta', text: 'no' };
        return;
      }
      yield { type: 'delta', text: 'Не должно вызваться' };
    };
    them.onSignal({ kind: 'transcript', text: 'обычное утверждение без вопроса', startSec: 3.0, endSec: 3.5 });
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'transcriptDraft' && e.questionText === 'обычное утверждение без вопроса')).toBe(true), { timeout: 2000 });
    them.onSignal({ kind: 'turn_end', turn: 1, text: 'обычное утверждение без вопроса вообще', startSec: 3.0, endSec: 4.0, confidence: 0.9 });
    await vi.waitFor(() => expect(events.filter((e) => e.kind === 'utterance' && e.lane === 'them')).toHaveLength(2), { timeout: 3000 });
    expect(classifierCalls).toBe(2);
    expect(events.filter((e) => e.kind === 'utterance' && e.lane === 'them')[1]?.verdict).toBe('unsure');
    expect(sink.events.filter((e) => e.type === 'request')).toHaveLength(prevRequests);

    // Empty turn_end clears an active draft without creating an utterance.
    them.onSignal({ kind: 'transcript', text: 'обрывок речи', startSec: 5.0, endSec: 5.2 });
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'transcriptDraft' && e.questionText === 'обрывок речи')).toBe(true), { timeout: 2000 });
    them.onSignal({ kind: 'turn_end', turn: 2, text: '   ', startSec: 5.0, endSec: 5.3, confidence: 0.1 });
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'transcriptDraft' && e.questionText === '')).toBe(true), { timeout: 2000 });

    watcher.close();
    await collect;
  });

  it('flushes the trailing transcriptDraft after the 100ms throttle window without dropping rapid chunks', async () => {
    const streams: { lane: string; onSignal: SpeechOpen['onSignal'] }[] = [];
    const speech: SpeechProvider = {
      authoritativeTurns: true,
      open(o) {
        streams.push({ lane: o.lane, onSignal: o.onSignal });
        return { write() {}, close() {} };
      },
    };
    const primary: TextModel = { key: 'getapi-fast', provider: 'getapi', model: 'fast', reasoning: 'off', firstTokenDeadlineMs: 5000 };
    const snapshot: Snapshot = {
      meetingId: 'm-draft-trailing', userId: 'u1', language: 'en', context: { text: '', terms: [] },
      models: { speech: NEXARA_MODEL, text: { primary, fallbacks: [primary, primary] }, vision: { primary, fallbacks: [primary, primary] }, fast: primary },
      settings: { dualAnswer: false },
    };
    const desktopEvents: DesktopEvent[] = [];
    const meeting = new Meeting({
      snapshot, autoAnswer: false,
      deps: testDeps({ speech, config: { ...loadEngineConfig({}), earlyStart: false, classifierEnabled: false } }),
      desktop: { canServe: () => true, onEvent: (ev) => desktopEvents.push(ev) },
    });
    try {
      meeting.warmSpeech();
      const them = streams.find((s) => s.lane === 'them')!;
      const drafts = () => desktopEvents.filter((e) => e.kind === 'transcriptDraft' && e.lane === 'them').map((e) => e.questionText);

      // Leading edge emits immediately; subsequent chunks inside 100ms coalesce into one trailing flush.
      them.onSignal({ kind: 'transcript', text: 'What is a', startSec: 0, endSec: 0.3 });
      them.onSignal({ kind: 'transcript', text: ' mutex', startSec: 0.3, endSec: 0.5 });
      them.onSignal({ kind: 'transcript', text: '?', startSec: 0.5, endSec: 0.7 });
      expect(drafts()).toEqual(['What is a']);

      await vi.waitFor(() => expect(drafts()).toEqual(['What is a', 'What is a mutex?']), { timeout: 2000 });
    } finally {
      meeting.close();
    }
  });

  it('cancels pending trailing transcriptDraft timer on utterance, empty draft, reconnecting status, and close', async () => {
    const streams: { lane: string; onSignal: SpeechOpen['onSignal'] }[] = [];
    const speech: SpeechProvider = {
      authoritativeTurns: true,
      open(o) {
        streams.push({ lane: o.lane, onSignal: o.onSignal });
        return { write() {}, close() {} };
      },
    };
    const primary: TextModel = { key: 'getapi-fast', provider: 'getapi', model: 'fast', reasoning: 'off', firstTokenDeadlineMs: 5000 };
    const snapshot: Snapshot = {
      meetingId: 'm-draft-cancel', userId: 'u1', language: 'en', context: { text: '', terms: [] },
      models: { speech: NEXARA_MODEL, text: { primary, fallbacks: [primary, primary] }, vision: { primary, fallbacks: [primary, primary] }, fast: primary },
      settings: { dualAnswer: false },
    };
    const desktopEvents: DesktopEvent[] = [];
    const meeting = new Meeting({
      snapshot, autoAnswer: false,
      deps: testDeps({ speech, config: { ...loadEngineConfig({}), earlyStart: false, classifierEnabled: false } }),
      desktop: { canServe: () => true, onEvent: (ev) => desktopEvents.push(ev) },
    });
    const drafts = () => desktopEvents.filter((e) => e.kind === 'transcriptDraft' && e.lane === 'them').map((e) => e.questionText);
    try {
      meeting.warmSpeech();
      const them = streams.find((s) => s.lane === 'them')!;

      // 1) utterance cancels pending trailing draft
      them.onSignal({ kind: 'transcript', text: 'First', startSec: 0, endSec: 0.2 });
      them.onSignal({ kind: 'transcript', text: ' trailing', startSec: 0.2, endSec: 0.4 });
      them.onSignal({ kind: 'turn_end', turn: 0, text: 'First trailing', startSec: 0, endSec: 0.4, confidence: 0.9 });
      await new Promise((r) => setTimeout(r, 150));
      expect(drafts()).toEqual(['First']);

      // 2) empty draft (via empty turn_end) cancels pending trailing draft and clears active draft
      them.onSignal({ kind: 'transcript', text: 'Partial', startSec: 1, endSec: 1.2 });
      them.onSignal({ kind: 'transcript', text: ' tail', startSec: 1.2, endSec: 1.4 });
      them.onSignal({ kind: 'turn_end', turn: 1, text: '   ', startSec: 1, endSec: 1.4, confidence: 0.1 });
      await new Promise((r) => setTimeout(r, 150));
      expect(drafts()).toEqual(['First', 'Partial', '']);

      // 3) reconnecting status cancels pending trailing draft and clears active draft
      them.onSignal({ kind: 'transcript', text: 'Live', startSec: 2, endSec: 2.2 });
      them.onSignal({ kind: 'transcript', text: ' chunk', startSec: 2.2, endSec: 2.4 });
      them.onSignal({ kind: 'status', state: 'reconnecting' });
      await new Promise((r) => setTimeout(r, 150));
      expect(drafts()).toEqual(['First', 'Partial', '', 'Live', '']);

      // 4) meeting.close() cancels pending trailing draft
      them.onSignal({ kind: 'transcript', text: 'Before', startSec: 3, endSec: 3.2 });
      them.onSignal({ kind: 'transcript', text: ' close', startSec: 3.2, endSec: 3.4 });
      meeting.close();
      await new Promise((r) => setTimeout(r, 150));
      expect(drafts()).toEqual(['First', 'Partial', '', 'Live', '', 'Before']);
    } finally {
      meeting.close();
    }
  });

  it('deduplicates turn-less duplicate turn.end events and does not double-count lostAudioBytes across reconnect failures', async () => {
    let attempt = 0;
    const { url } = await startWsServer((ws) => {
      attempt++;
      if (attempt === 1) {
        ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
        ws.on('message', (_data, isBinary) => {
          if (isBinary) ws.close(1012, 'restart');
        });
      } else if (attempt === 2) {
        // Immediate close before session.created
        ws.close(1011, 'still restarting');
      } else {
        ws.send(JSON.stringify({ type: 'session.created', model: 'nexara-realtime', delay_ms: 80 }));
        ws.on('message', (data, isBinary) => {
          if (!isBinary && data.toString().includes('input_audio.end')) {
            const dup = JSON.stringify({ type: 'turn.end', start: 0, end: 500, text: 'Explain CAP theorem?' });
            ws.send(dup);
            ws.send(dup);
            ws.send(JSON.stringify({ type: 'session.ended', billed_ms: 500 }));
            ws.close(1000);
          }
        });
      }
    });

    const speech = new NexaraSpeech({ apiKey: 'test-key', url, maxReconnects: 2, log: SILENT_LOG });
    providers.push(speech);
    const signals: SpeechSignal[] = [];
    const stream = speech.open({ lane: 'them', model: 'nexara-realtime', language: 'en', terms: [], onSignal: (s) => signals.push(s) });

    await vi.waitFor(() => expect(signals.filter((s) => s.kind === 'status' && s.state === 'connected')).toHaveLength(1), { timeout: 3000 });
    stream.write(Buffer.alloc(2560, 1));
    await vi.waitFor(() => expect(signals.filter((s) => s.kind === 'status' && s.state === 'connected')).toHaveLength(2), { timeout: 5000 });

    const reconnects = signals.filter((s): s is Extract<SpeechSignal, { kind: 'status' }> => s.kind === 'status' && s.state === 'reconnecting');
    expect(reconnects).toHaveLength(2);
    expect(reconnects[0]!.lostAudioBytes).toBe(2560);
    // Second reconnect failure must NOT double-count the 2560 bytes from attempt 1.
    expect(reconnects[1]!.lostAudioBytes).toBe(0);

    stream.close();
    await vi.waitFor(() => expect(signals.some((s) => s.kind === 'closed')).toBe(true), { timeout: 3000 });
    expect(signals.filter((s) => s.kind === 'turn_end')).toHaveLength(1);
  });

  it('never counts reasoning-only or whitespace tokens as visible answer and separates TTFT from question-end->first-visible', async () => {
    const baseUrl = await startHttpServer((req, res) => {
      if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Reasoning-only chunk at t+5ms and whitespace-only chunk at t+20ms; first VISIBLE token at t+90ms!
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'hidden chain of thought', reasoning_content: 'more thought', content: '' } }] })}\n\n`);
      }, 5);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '   \n' } }] })}\n\n`);
      }, 20);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Use an index.' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }, 90);
    });

    const provider = new OpenAiText({ baseUrl, apiKey: 'local-test-key', log: SILENT_LOG, reasoning: false });
    try {
      const bench = await answerSample(provider, 'test-model', 'How to speed up SQL?');
      expect(bench.text).toBe('Use an index.');
      // First visible token arrived at ~90ms, NOT at 5ms (reasoning) or 20ms (whitespace).
      expect(bench.ttftMs).toBeGreaterThanOrEqual(70);

      // Now test through Meeting with real speech end -> RAG -> OpenAiText to verify separate local-monotonic metrics!
      const streams: { lane: string; onSignal: SpeechOpen['onSignal'] }[] = [];
      const speech: SpeechProvider = {
        authoritativeTurns: true,
        open(o) {
          streams.push({ lane: o.lane, onSignal: o.onSignal });
          return { write() {}, close() {} };
        },
      };
      const primary: TextModel = { key: 'getapi-fast', provider: 'getapi', model: 'test-model', reasoning: 'off', firstTokenDeadlineMs: 5000 };
      const snapshot: Snapshot = {
        meetingId: 'm-metrics', userId: 'u1', language: 'en', context: { text: '', terms: [] },
        models: { speech: NEXARA_MODEL, text: { primary, fallbacks: [primary, primary] }, vision: { primary, fallbacks: [primary, primary] }, fast: primary },
        settings: { dualAnswer: false },
      };
      const desktopEvents: DesktopEvent[] = [];
      const sink = memorySink();
      const meeting = new Meeting({
        snapshot, autoAnswer: true,
        deps: testDeps({
          speech, sink, text: () => provider,
          desktopSearchDocuments: async () => { await new Promise((r) => setTimeout(r, 35)); return []; },
          config: { ...loadEngineConfig({}), earlyStart: false, classifierEnabled: false, documentSearchMs: 200 },
        }),
        desktop: { canServe: () => true, onEvent: (ev) => desktopEvents.push(ev) },
      });
      try {
        meeting.warmSpeech();
        const them = streams.find((s) => s.lane === 'them')!;
        them.onSignal({ kind: 'turn_end', turn: 0, text: 'How to speed up SQL?', startSec: 0, endSec: 1.0 });
        await vi.waitFor(() => expect(desktopEvents.some((e) => e.kind === 'turnEnded')).toBe(true), { timeout: 3000 });

        const metrics = meeting.lastAnswerMetrics;
        expect(metrics).not.toBeNull();
        expect(metrics!.boundary).toBe('node-monotonic-local');
        expect(metrics!.model).toBe('getapi-fast');
        expect(metrics!.fallbackIndex).toBe(0);
        expect(metrics!.ttftMs).toBeGreaterThanOrEqual(70);
        // question-end -> first-visible includes the ~35ms document lookup BEFORE LLM dispatch, so it exceeds ttftMs!
        expect(metrics!.answerAfterQuestionMs).toBeGreaterThanOrEqual(metrics!.ttftMs! + 20);
        expect(desktopEvents.find((e) => e.kind === 'answerRoute')).toMatchObject({
          model: 'getapi-fast', fallbackIndex: 0, ttftMs: metrics!.ttftMs,
        });
      } finally {
        meeting.close();
      }
    } finally {
      await provider.close();
    }
  });

  it('enforces hard bounded RAG timeout without blocking first visible answer and emits honest materialsStatus', async () => {
    let aborted = false;
    const hangingSearch = (_u: string, _m: string, _q: string, signal: AbortSignal): Promise<DesktopDocumentFragment[]> =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
      });

    const start = performance.now();
    const res = await searchDesktopDocumentsWithinBudget(hangingSearch, 'u1', 'm1', 'query', new AbortController().signal, 40);
    const elapsed = performance.now() - start;
    expect(res).toEqual({ fragments: [], available: false });
    expect(aborted).toBe(true);
    expect(elapsed).toBeLessThan(250);

    // Non-positive budget immediately returns unavailable without invoking search.
    const spy = vi.fn();
    expect(await searchDesktopDocumentsWithinBudget(spy, 'u1', 'm1', 'query', new AbortController().signal, 0))
      .toEqual({ fragments: [], available: false });
    expect(spy).not.toHaveBeenCalled();

    // End-to-end inside Meeting: hanging RAG search times out at 40ms, answer still streams with materialsStatus: 'unavailable'.
    const desktopEvents: DesktopEvent[] = [];
    const sink = memorySink();
    const primary: TextModel = { key: 'getapi-fast', provider: 'getapi', model: 'fast', reasoning: 'off', firstTokenDeadlineMs: 5000 };
    const instantText: TextProvider = {
      async *stream(): AsyncGenerator<TextEvent> { yield { type: 'delta', text: 'Immediate answer' }; },
    };
    const meeting = new Meeting({
      snapshot: {
        meetingId: 'm-rag', userId: 'u1', language: 'en', context: { text: '', terms: [] },
        models: { speech: NEXARA_MODEL, text: { primary, fallbacks: [primary, primary] }, vision: { primary, fallbacks: [primary, primary] }, fast: primary },
        settings: { dualAnswer: false },
      },
      autoAnswer: false,
      deps: testDeps({
        text: () => instantText, sink,
        desktopSearchDocuments: hangingSearch,
        config: { ...loadEngineConfig({}), documentSearchMs: 40 },
      }),
      desktop: { canServe: () => true, onEvent: (ev) => desktopEvents.push(ev) },
    });
    try {
      const turn = meeting.askDesktopText('What is Raft?');
      const chunks: string[] = [];
      for await (const chunk of turn.attach()) chunks.push(chunk);
      expect(chunks.join('')).toBe('Immediate answer');
      expect(desktopEvents.find((e) => e.kind === 'turnMaterials')).toMatchObject({
        materials: [], materialsStatus: 'unavailable',
      });
      expect(sink.events.find((e) => e.type === 'answer')).toMatchObject({
        outcome: 'done', materialsStatus: 'unavailable', materials: [],
      });
    } finally {
      meeting.close();
    }
  });

  it('preserves exact fallback model and fallbackReason in answerRoute, turnEnded, and answer events', async () => {
    const primary: TextModel = { key: 'getapi-claude-sonnet-55', provider: 'getapi', model: 'claude-sonnet-5-5', reasoning: 'off', firstTokenDeadlineMs: 5000 };
    const backup: TextModel = { key: 'getapi-gpt-luna', provider: 'getapi', model: 'gpt-6-luna', reasoning: 'off', firstTokenDeadlineMs: 5000 };
    const textProvider: TextProvider = {
      async *stream(req: TextRequest): AsyncGenerator<TextEvent> {
        if (req.model === 'claude-sonnet-5-5') return; // EmptyStreamError -> triggers fallbackReason: 'empty'
        yield { type: 'delta', text: 'Fallback answer text' };
      },
    };
    const desktopEvents: DesktopEvent[] = [];
    const sink = memorySink();
    const meeting = new Meeting({
      snapshot: {
        meetingId: 'm-fb', userId: 'u1', language: 'en', context: { text: '', terms: [] },
        models: { speech: NEXARA_MODEL, text: { primary, fallbacks: [backup, backup] }, vision: { primary, fallbacks: [backup, backup] }, fast: primary },
        settings: { dualAnswer: false },
      },
      autoAnswer: false,
      deps: testDeps({
        text: () => textProvider, sink,
        config: { ...loadEngineConfig({}), llmBudget: { softMs: 1500, hardMs: 5000 } },
      }),
      desktop: { canServe: () => true, onEvent: (ev) => desktopEvents.push(ev) },
    });
    try {
      const turn = meeting.askDesktopText('Explain B-trees');
      const chunks: string[] = [];
      for await (const chunk of turn.attach()) chunks.push(chunk);
      expect(chunks.join('')).toBe('Fallback answer text');
      expect(desktopEvents.find((e) => e.kind === 'answerRoute')).toMatchObject({
        model: 'getapi-gpt-luna', fallbackIndex: 1, fallbackReason: 'empty',
      });
      expect(desktopEvents.find((e) => e.kind === 'turnEnded')).toMatchObject({
        model: 'getapi-gpt-luna', fallbackIndex: 1, fallbackReason: 'empty', outcome: 'done',
      });
      expect(sink.events.find((e) => e.type === 'answer')).toMatchObject({
        model: 'getapi-gpt-luna', fallbackIndex: 1, outcome: 'done',
      });
      expect(meeting.lastAnswerMetrics).toMatchObject({
        model: 'getapi-gpt-luna', fallbackIndex: 1, fallbackReason: 'empty',
      });
    } finally {
      meeting.close();
    }
  });
});

describe('FINAL-02 candidate discovery, operator-verified probe & catalog sync reconciliation', () => {
  type CatalogModule = {
    parseCatalog(yamlText: string): { defaults: Record<string, string>; models: Record<string, unknown>[] };
    validateCatalogValue(value: unknown): { defaults: Record<string, string>; models: Record<string, unknown>[] };
    syncCatalog(db: unknown, file: unknown): Promise<{
      upserted: number; disabled: number;
      reconciled?: { userId: string; kind: string; previousModel: string; reconciledTo: string; reason: string }[];
    }>;
    setEnabled(db: unknown, key: string, enabled: boolean): Promise<void>;
  };

  async function loadCatalogMod(): Promise<CatalogModule> {
    return await import(/* @vite-ignore */ new URL('../../core/src/catalog.js', import.meta.url).href) as CatalogModule;
  }

  it('generates operator-reviewable candidate catalog offline without auto-enabling and requires authenticated streamed probe (+ synthetic image for vision) for operator-verified', async () => {
    const discovery = await discoverModels({}, true);
    const artifact = await buildCandidateCatalog(discovery);
    const yaml = renderCandidateCatalogYaml(artifact);
    const catalogMod = await loadCatalogMod();

    // Generated YAML must pass real catalog validation out of the box!
    const parsed = catalogMod.parseCatalog(yaml);
    expect(parsed.defaults).toEqual({
      speech: 'nexara-realtime',
      text: 'getapi-claude-sonnet-55',
      vision: 'getapi-vision-claude-sonnet-55',
      fast: 'getapi-claude-sonnet-55',
    });

    // No candidate route outside the baseline is auto-enabled or marked operator-verified.
    const polzaEntries = artifact.models.filter((m) => m.provider === 'polza');
    expect(polzaEntries.length).toBeGreaterThan(10);
    expect(polzaEntries.every((m) => m.enabled === false && m.operatorVerified === false && !m.features.includes('operator-verified'))).toBe(true);
    expect(artifact.missingIdentities.some((m) => m.identity === 'qwen3.7-plus')).toBe(true);

    // Unauthenticated probe NEVER qualifies for operator-verified.
    const noAuth = await probeCandidateRoute({
      provider: 'polza', kind: 'text', identity: 'claude-sonnet-5.5', exactModelId: 'anthropic/claude-sonnet-5.5',
      authenticated: false,
      textProvider: { async *stream() { yield { type: 'delta', text: 'OK' }; } },
    });
    expect(isOperatorVerifiedEvidence(noAuth, { provider: 'polza', kind: 'text', exactModelId: 'anthropic/claude-sonnet-5.5' })).toBe(false);

    // Whitespace-only stream NEVER qualifies for operator-verified.
    const emptyVisible = await probeCandidateRoute({
      provider: 'polza', kind: 'text', identity: 'claude-sonnet-5.5', exactModelId: 'anthropic/claude-sonnet-5.5',
      authenticated: true,
      textProvider: { async *stream() { yield { type: 'delta', text: '   \n  ' }; } },
    });
    expect(isOperatorVerifiedEvidence(emptyVisible, { provider: 'polza', kind: 'text', exactModelId: 'anthropic/claude-sonnet-5.5' })).toBe(false);

    // Vision probe sends a synthetic image and qualifies only when real streamed nonempty output arrives.
    let sawImagePart = false;
    const visionOk = await probeCandidateRoute({
      provider: 'polza', kind: 'vision', identity: 'claude-sonnet-5.5', exactModelId: 'anthropic/claude-sonnet-5.5',
      authenticated: true,
      textProvider: {
        async *stream(req) {
          sawImagePart = req.messages.some((m) => m.parts.some((p) => p.type === 'image' && p.mime === 'image/png' && p.data.length > 0));
          yield { type: 'delta', text: 'OK' };
        },
      },
    });
    expect(sawImagePart).toBe(true);
    expect(visionOk.syntheticImagePassed).toBe(true);
    expect(isOperatorVerifiedEvidence(visionOk, { provider: 'polza', kind: 'vision', exactModelId: 'anthropic/claude-sonnet-5.5' })).toBe(true);

    // Building candidate catalog with verified vision evidence marks operator-verified while STILL keeping enabled: false!
    const withVerified = await buildCandidateCatalog(discovery, { evidence: [visionOk] });
    const polzaVision = withVerified.models.find((m) => m.key === 'polza-vision-claude-sonnet-55');
    expect(polzaVision).toMatchObject({ enabled: false, operatorVerified: true });
    expect(polzaVision?.features).toContain('operator-verified');
  });

  it('rejects disabled fallbacks, cycles, >2 fallbacks, speech fallbacks, and unverified enabled candidates', async () => {
    const catalogMod = await loadCatalogMod();
    const base = catalogMod.parseCatalog(readFileSync('config/catalog.nexara.yaml', 'utf8'));

    // Disabled route cannot be a fallback.
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: base.models.map((m) => m.key === 'getapi-gpt-luna' ? { ...m, fallbacks: ['polza-claude-sonnet-55'] } : m),
    })).toThrow(/отключена/);

    // Acyclic fallback enforcement on Nexara catalog.
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: base.models.map((m) => m.key === 'getapi-gpt-luna' ? { ...m, fallbacks: ['getapi-claude-sonnet-55'] } : m),
    })).toThrow(/цикл/);

    // Max 2 fallbacks on Nexara catalog.
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: [
        ...base.models.map((m) => m.key === 'getapi-claude-sonnet-55'
          ? { ...m, fallbacks: ['getapi-claude-opus-55', 'getapi-gpt-luna', 'getapi-extra'] } : m),
        { key: 'getapi-extra', kind: 'text', provider: 'getapi', model: 'extra', title: 'Extra', features: ['streaming'] },
      ],
    })).toThrow(/не больше двух/);

    // Speech profile cannot have fallbacks.
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: base.models.map((m) => m.key === 'nexara-realtime' ? { ...m, fallbacks: ['getapi-gpt-luna'] } : m),
    })).toThrow(/для профиля речи запасные модели не допускаются/);

    // Unverified candidate cannot be enabled; contradictory operatorVerified=false + feature rejected.
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: base.models.map((m) => m.key === 'polza-claude-sonnet-55' ? { ...m, enabled: true, operatorVerified: undefined } : m),
    })).toThrow(/не подтверждён оператором/);
    expect(() => catalogMod.validateCatalogValue({
      ...base,
      models: base.models.map((m) => m.key === 'polza-claude-sonnet-55'
        ? { ...m, enabled: false, operatorVerified: false, features: ['streaming', 'operator-verified'] } : m),
    })).toThrow(/противоречивая/);
  });

  it('reconciles disabled/removed user choices to active defaults on syncCatalog with structured notices while preserving enabled choices and active snapshots', async () => {
    const catalogMod = await loadCatalogMod();
    const dbHelper = await import(/* @vite-ignore */ new URL('../../core/test/helpers/db.js', import.meta.url).href) as {
      testDb(): Promise<{ db: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }; drop(): Promise<void> }>;
      insertUser(db: unknown, label: string): Promise<string>;
    };
    const settingsMod = await import(/* @vite-ignore */ new URL('../../core/src/settings.js', import.meta.url).href) as {
      setModel(db: unknown, userId: string, kind: 'speech' | 'text' | 'vision', key: string): Promise<void>;
      getModelChoices(db: unknown, userId: string): Promise<{ speech: string | null; text: string | null; vision: string | null }>;
    };
    const snapshotMod = await import(/* @vite-ignore */ new URL('../../core/src/snapshot.js', import.meta.url).href) as {
      buildSnapshot(db: unknown, userId: string, meetingId: string): Promise<Snapshot>;
    };

    const { db, drop } = await dbHelper.testDb();
    try {
      const nexara = catalogMod.parseCatalog(readFileSync('config/catalog.nexara.yaml', 'utf8'));
      await catalogMod.syncCatalog(db, nexara);

      // setEnabled on Nexara refuses disabling a route referenced as an enabled fallback!
      await expect(catalogMod.setEnabled(db, 'getapi-gpt-luna', false))
        .rejects.toMatchObject({ code: 'invalid' });

      const userId = await dbHelper.insertUser(db, 'reconcile-user');
      await settingsMod.setModel(db, userId, 'text', 'getapi-claude-opus-55');
      await settingsMod.setModel(db, userId, 'vision', 'getapi-vision-gpt-luna');

      // Capture active meeting snapshot BEFORE catalog sync — must remain immutable!
      const activeSnapshot = await snapshotMod.buildSnapshot(db, userId, 'active-meeting-1');
      expect(activeSnapshot.models.text.primary.key).toBe('getapi-claude-opus-55');
      expect(activeSnapshot.models.vision.primary.key).toBe('getapi-vision-gpt-luna');

      // Sync a new catalog that keeps getapi-claude-opus-55 enabled, but removes getapi-vision-gpt-luna.
      const updated = {
        ...nexara,
        models: nexara.models
          .filter((m) => m.key !== 'getapi-vision-gpt-luna')
          .map((m) => {
            const fb = (m.fallbacks as string[] | undefined)?.filter((k) => k !== 'getapi-vision-gpt-luna');
            return fb ? { ...m, fallbacks: fb } : m;
          }),
      };
      const syncResult = await catalogMod.syncCatalog(db, updated);
      expect(syncResult.disabled).toBe(1);
      expect(syncResult.reconciled).toEqual([
        {
          userId,
          kind: 'vision',
          previousModel: 'getapi-vision-gpt-luna',
          reconciledTo: 'getapi-vision-claude-sonnet-55',
          reason: 'disabled_or_removed',
        },
      ]);

      // Enabled text choice is preserved; disabled/removed vision choice remains in user_settings so Desktop
      // and Cabinet UIs can surface reconciliationNotices until the user saves a new choice, while the NEXT
      // session snapshot falls back to the active default.
      const choicesAfter = await settingsMod.getModelChoices(db, userId);
      expect(choicesAfter).toEqual({ speech: null, text: 'getapi-claude-opus-55', vision: 'getapi-vision-gpt-luna' });

      const nextSnapshot = await snapshotMod.buildSnapshot(db, userId, 'next-meeting-2');
      expect(nextSnapshot.models.text.primary.key).toBe('getapi-claude-opus-55');
      expect(nextSnapshot.models.vision.primary.key).toBe('getapi-vision-claude-sonnet-55');

      // Active snapshot captured before sync was never mutated.
      expect(activeSnapshot.models.vision.primary.key).toBe('getapi-vision-gpt-luna');

      // Saving a new enabled choice clears the stale vision key.
      await settingsMod.setModel(db, userId, 'vision', 'getapi-vision-claude-sonnet-55');
      expect(await settingsMod.getModelChoices(db, userId)).toEqual({
        speech: null, text: 'getapi-claude-opus-55', vision: 'getapi-vision-claude-sonnet-55',
      });
    } finally {
      await drop();
    }
  });
});
