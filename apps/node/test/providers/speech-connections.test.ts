import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { DeepgramSpeech } from '../../src/providers/speech-deepgram.js';
import { createSpeechConnections } from '../../src/providers/speech-connections.js';
import type { SpeechSignal, SpeechStream } from '../../src/providers/speech.js';

describe('speech connection metrics on local WebSockets', () => {
  let server: WebSocketServer;
  const streams: SpeechStream[] = [];
  const sockets: WebSocket[] = [];
  const upgrades: ((accepted: boolean, code?: number) => void)[] = [];
  const metrics = () => createSpeechConnections('deepgram');

  async function setup() {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_info, accept) => { upgrades.push(accept); } });
    server.on('connection', (ws) => { sockets.push(ws); });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  function open(url: string, connections: ReturnType<typeof metrics>, signals: SpeechSignal[] = []) {
    const speech = new DeepgramSpeech({ url, apiKey: 'local-key', config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }), connections });
    const stream = speech.open({ lane: 'me', model: 'nova-3', language: 'multi', terms: [], onSignal: (s) => signals.push(s) });
    streams.push(stream);
    return stream;
  }
  async function accept(index: number) {
    await vi.waitFor(() => expect(upgrades[index]).toBeDefined());
    upgrades[index]!(true);
    await vi.waitFor(() => expect(sockets[index]).toBeDefined());
    return sockets[index]!;
  }
  afterEach(async () => {
    for (const stream of streams.splice(0)) stream.close();
    for (const socket of sockets.splice(0)) socket.terminate();
    upgrades.splice(0);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('counts only successful opens, binary PCM and intentional closes across two streams', async () => {
    const url = await setup();
    const recorder = metrics();
    const signals: SpeechSignal[] = [];
    const first = open(url, recorder, signals), second = open(url, recorder, signals);
    first.write(Buffer.alloc(8, 1));
    await vi.waitFor(() => expect(upgrades).toHaveLength(2));
    const baseline = recorder.read();
    expect(baseline).toEqual({ provider: 'deepgram', active: 0, opened: 0, closed: 0, failed: 0, audioBytesSent: 0 });
    await accept(0); await accept(1);
    await vi.waitFor(() => expect(recorder.read()).toMatchObject({ active: 2, opened: 2, audioBytesSent: 8 }));
    const binary: Buffer[] = [];
    sockets[1]!.on('message', (data, isBinary) => { if (isBinary) binary.push(Buffer.from(data as Buffer)); });
    second.write(Buffer.alloc(12, 2));
    await vi.waitFor(() => expect(binary).toEqual([Buffer.alloc(12, 2)]));
    await vi.waitFor(() => expect(recorder.read().audioBytesSent).toBe(20));
    first.close(); first.close();
    expect(recorder.read()).toMatchObject({ active: 1, opened: 2, closed: 1, failed: 0, audioBytesSent: 20 });
    first.write(Buffer.alloc(16, 3));
    second.close();
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 2, closed: 2, failed: 0, audioBytesSent: 20 });
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals).toEqual([{ kind: 'closed' }, { kind: 'closed' }]);
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 2, closed: 2, failed: 0, audioBytesSent: 20 });
    expect(baseline.active).toBe(0);
  });

  it('counts handshake rejection once, without any opened or closed connection', async () => {
    const url = await setup();
    const recorder = metrics(), signals: SpeechSignal[] = [];
    open(url, recorder, signals);
    await vi.waitFor(() => expect(upgrades).toHaveLength(1));
    upgrades[0]!(false, 401);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 0, closed: 0, failed: 1, audioBytesSent: 0 });
  });

  it('counts abrupt disconnect once despite repeated error and close events', async () => {
    const url = await setup();
    const recorder = metrics(), signals: SpeechSignal[] = [];
    const stream = open(url, recorder, signals);
    const socket = await accept(0);
    await vi.waitFor(() => expect(recorder.read().active).toBe(1));
    socket.terminate();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const clientSocket = (stream as unknown as { ws: WebSocket }).ws;
    clientSocket.emit('error', new Error('duplicate'));
    clientSocket.emit('close', 1006);
    stream.close();
    expect(signals).toHaveLength(1);
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 1, closed: 1, failed: 1, audioBytesSent: 0 });
  });

  it('close before handshake discards audio and ignores a late open', async () => {
    const url = await setup();
    const recorder = metrics(), signals: SpeechSignal[] = [];
    const stream = open(url, recorder, signals);
    stream.write(Buffer.alloc(10, 1));
    await vi.waitFor(() => expect(upgrades).toHaveLength(1));
    stream.close();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    upgrades[0]!(true);
    (stream as unknown as { ws: WebSocket }).ws.emit('open');
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 0, closed: 0, failed: 0, audioBytesSent: 0 });
  });

  it('failed send counts a failed closed connection, not the unsent bytes', async () => {
    const url = await setup();
    const recorder = metrics(), signals: SpeechSignal[] = [];
    const stream = open(url, recorder, signals);
    await accept(0);
    await vi.waitFor(() => expect(recorder.read().active).toBe(1));
    const socket = (stream as unknown as { ws: WebSocket }).ws;
    vi.spyOn(socket, 'send').mockImplementationOnce((_data, callback) => {
      (callback as (error?: Error) => void)(new Error('local write failure'));
    });
    stream.write(Buffer.alloc(18, 1));
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 1, closed: 1, failed: 1, audioBytesSent: 0 });
  });

  it('recorder ignores duplicate lifecycle events and invalid byte counts', () => {
    const recorder = metrics();
    const closedBeforeOpen = recorder.connection();
    closedBeforeOpen.finish(false); closedBeforeOpen.opened(); closedBeforeOpen.audioSent(10);
    const connection = recorder.connection();
    connection.audioSent(10); connection.opened(); connection.opened();
    for (const invalid of [-1, NaN, Infinity, 0.5]) connection.audioSent(invalid);
    connection.audioSent(10); connection.finish(true); connection.finish(true); connection.opened();
    expect(recorder.read()).toEqual({ provider: 'deepgram', active: 0, opened: 1, closed: 1, failed: 1, audioBytesSent: 10 });
  });

  it('fake recorder always reports zero counters and returns independent snapshots', () => {
    const recorder = createSpeechConnections('fake');
    const connection = recorder.connection();
    connection.opened(); connection.audioSent(100); connection.finish(true);
    const snapshot = recorder.read();
    expect(snapshot).toEqual({ provider: 'fake', active: 0, opened: 0, closed: 0, failed: 0, audioBytesSent: 0 });
    snapshot.opened = 99;
    expect(recorder.read().opened).toBe(0);
  });
});
