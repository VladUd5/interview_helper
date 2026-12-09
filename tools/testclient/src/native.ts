import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { clientCredentials } from './tls.js';
import { NativeAudioStream, type AudioTrack, type AudioUtterance, type AudioWireStream } from './native-audio.js';

export interface NativeConnectionOptions { addr: string; secure?: boolean; caFile?: string }
export interface OpenMeetingResponse { meetingId: string; startedAtUnixMs: number }
export interface NativeMeetingRef {
  meetingId: string; title: string; startedAtUnixMs: number; state: 'active' | 'closed';
  epoch: number; contextRevision: string; commandLease: string; canContinue: boolean; canResume: boolean;
}
export interface NativeActiveMeeting { meeting: NativeMeetingRef | null; startCommandLease: string }
export interface NativeSessionSummary { state: string; text: string }
export interface NativeStartSession { commandLease: string; opId: string; contextRevision: string; replaceExpectedId?: string }
export interface NativeEndSession { meetingId: string; expectedEpoch: number; commandLease: string; opId: string }
export interface NativeResumeSession extends NativeEndSession { contextRevision: string }
export interface NativeSessionScope { meetingId: string; expectedEpoch: number; commandLease: string }
export interface NativeAskLast extends NativeSessionScope { opId: string; expectedQuestionId: string }
export interface NativeAskImage extends NativeSessionScope { opId: string; mime: string; image: Buffer; text: string; previewExpiresAtUnixMs: number }
export interface NativeSetAuto extends NativeSessionScope { opId: string; enabled: boolean }
export interface NativeSessionAnswer {
  turnId: string; sourceQuestionId: string; textDelta: string;
  section?: 'short' | 'detail'; partIndex?: number; sectionOutcome?: string;
}
export interface NativeMaterialRef {
  documentId: string; documentName: string; documentVersion: string; fragmentId: string; label: string;
}
export type NativeMaterialsStatus = 'included' | 'no_match' | 'unavailable' | 'not_requested';
export interface NativeSessionEvent {
  epoch: number; seq: number; kind: string; turnId: string; sourceQuestionId: string; textDelta: string;
  outcome: string; questionId: string; questionText: string; enabled: boolean; lane: string; verdict: string;
  materials?: NativeMaterialRef[]; materialsStatus?: NativeMaterialsStatus;
  section?: 'short' | 'detail'; partIndex?: number; requestKind?: string;
}
/** Safe status codes only. Never carry gRPC metadata, server details or credentials. */
export class NativeRequestError extends Error {
  constructor(readonly status: number) { super('Request failed.'); }
}
export interface NativeSessionClient {
  requestLoginCode(email: string): Promise<void>;
  confirmLogin(email: string, code: string): Promise<void>;
  openMeeting(title: string): Promise<OpenMeetingResponse>;
  openAudio(meetingId: string, track: AudioTrack, utterance: (message: AudioUtterance) => void, signal?: AbortSignal): NativeAudioStream;
  askText(meetingId: string, text: string, delta: (text: string) => void, signal?: AbortSignal): Promise<void>;
  closeMeeting(meetingId: string): Promise<void>;
  close(): void;
}
export const NATIVE_RPC_TIMEOUT_MS = 30_000;

function protoPath(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'proto/assistant/v1/meeting.proto');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Native protocol not found.');
    dir = parent;
  }
}
type UnaryMethod<Request, Response> = (
  request: Request, metadata: grpc.Metadata, options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response?: Response) => void,
) => grpc.ClientUnaryCall;
type StreamMethod<Request, Response> = (request: Request, metadata: grpc.Metadata, options: grpc.CallOptions) => grpc.ClientReadableStream<Response>;
interface WireClient extends grpc.Client {
  requestLoginCode: UnaryMethod<{ email: string }, object>;
  confirmLoginCode: UnaryMethod<{ email: string; code: string }, { accessToken: string }>;
  getActiveMeeting: UnaryMethod<object, NativeActiveMeeting>;
  startSession: UnaryMethod<NativeStartSession, NativeMeetingRef>;
  endSession: UnaryMethod<NativeEndSession, NativeMeetingRef>;
  resumeSession: UnaryMethod<NativeResumeSession, NativeMeetingRef>;
  summarizeSession: UnaryMethod<{ meetingId: string }, NativeSessionSummary>;
  askLast: StreamMethod<NativeAskLast, NativeSessionAnswer>;
  askImage: StreamMethod<NativeAskImage, NativeSessionAnswer>;
  setAutoAnswer: UnaryMethod<NativeSetAuto, { enabled: boolean }>;
  watchSession: StreamMethod<NativeSessionScope & { afterSeq: number }, NativeSessionEvent>;
  openMeeting: UnaryMethod<{ title: string }, OpenMeetingResponse>;
  closeMeeting: UnaryMethod<{ meetingId: string }, object>;
  askText: StreamMethod<{ meetingId: string; text: string } | (NativeEndSession & { text: string }), NativeSessionAnswer>;
  streamAudio(metadata: grpc.Metadata): AudioWireStream;
}
let Client: (new (addr: string, credentials: grpc.ChannelCredentials, options: grpc.ClientOptions) => WireClient) | undefined;
function clientConstructor(): NonNullable<typeof Client> {
  if (!Client) {
    const definition = protoLoader.loadSync(protoPath(), { keepCase: false, longs: Number, defaults: true, oneofs: true });
    const pkg = grpc.loadPackageDefinition(definition) as unknown as { assistant: { v1: { MeetingService: NonNullable<typeof Client> } } };
    Client = pkg.assistant.v1.MeetingService;
  }
  return Client;
}

/** No resolver schemes or plaintext remote credentials; TLS uses normal host verification. */
function checkAddress({ addr, secure, caFile }: NativeConnectionOptions): boolean {
  if (caFile && !secure) throw new Error('CA requires TLS.');
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(addr);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new Error('Invalid server address.');
  const rawHost = match[1]!;
  const host = rawHost.startsWith('[') ? rawHost.slice(1, -1) : rawHost;
  if (!isIP(host) && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host)) throw new Error('Invalid server address.');
  const loopback = host.toLowerCase() === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!secure && !loopback) throw new Error('Remote servers require TLS.');
  return loopback;
}

/** Own v1 protocol. No transparent RPC retry, token persistence or raw server diagnostics. */
export class NativeClient implements NativeSessionClient {
  private readonly client: WireClient;
  private token = '';
  private closed = false;
  private readonly active = new Set<() => void>();

  constructor(options: NativeConnectionOptions) {
    const loopback = checkAddress(options);
    const credentials = clientCredentials(options, grpc.credentials);
    this.client = new (clientConstructor())(options.addr, credentials, {
      'grpc.enable_retries': 0,
      ...(loopback ? { 'grpc.enable_http_proxy': 0 } : {}),
    });
  }
  private metadata(): grpc.Metadata {
    const metadata = new grpc.Metadata();
    if (this.token) metadata.set('authorization', `Bearer ${this.token}`);
    return metadata;
  }
  private options(): grpc.CallOptions { return { deadline: new Date(Date.now() + NATIVE_RPC_TIMEOUT_MS) }; }
  private unary<Request, Response>(method: UnaryMethod<Request, Response>, request: Request): Promise<Response> {
    if (this.closed) return Promise.reject(new Error('Client is closed.'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let call: grpc.ClientUnaryCall | undefined;
      const finish = (error?: Error, response?: Response): void => {
        if (settled) return;
        settled = true;
        this.active.delete(cancel);
        if (error) reject(error); else resolve(response!);
      };
      const cancel = (): void => { finish(new Error('Request cancelled.')); call?.cancel(); };
      call = method.call(this.client, request, this.metadata(), this.options(), (error, response) => {
        finish(error ? new NativeRequestError(error.code) : response === undefined ? new Error('Request failed.') : undefined, response);
      });
      if (!settled) this.active.add(cancel);
    });
  }
  async requestLoginCode(email: string): Promise<void> { await this.unary(this.client.requestLoginCode, { email }); }
  async confirmLogin(email: string, code: string): Promise<void> {
    const result = await this.unary(this.client.confirmLoginCode, { email, code });
    if (!result.accessToken) throw new Error('Login failed.');
    this.token = result.accessToken;
  }
  /** Trusted desktop host only: never forward this value to renderer IPC or stdout. */
  getAccessToken(): string {
    if (this.closed || !this.token) throw new Error('Not authenticated.');
    return this.token;
  }
  restoreToken(token: string): void {
    if (this.closed) throw new Error('Connection closed.');
    this.token = token;
  }
  getActiveMeeting(): Promise<NativeActiveMeeting> { return this.unary(this.client.getActiveMeeting, {}); }
  startSession(request: NativeStartSession): Promise<NativeMeetingRef> { return this.unary(this.client.startSession, request); }
  endSession(request: NativeEndSession): Promise<NativeMeetingRef> { return this.unary(this.client.endSession, request); }
  resumeSession(request: NativeResumeSession): Promise<NativeMeetingRef> { return this.unary(this.client.resumeSession, request); }
  summarizeSession(meetingId: string): Promise<NativeSessionSummary> { return this.unary(this.client.summarizeSession, { meetingId }); }
  setAutoAnswer(request: NativeSetAuto): Promise<{ enabled: boolean }> { return this.unary(this.client.setAutoAnswer, request); }
  askLast(request: NativeAskLast, delta: (answer: NativeSessionAnswer) => void, signal?: AbortSignal): Promise<void> {
    return this.readStream(this.client.askLast, request, delta, signal, true);
  }
  askImage(request: NativeAskImage, delta: (answer: NativeSessionAnswer) => void, signal?: AbortSignal): Promise<void> {
    return this.readStream(this.client.askImage, request, delta, signal, true);
  }
  askSessionText(request: NativeEndSession & { text: string }, delta: (answer: NativeSessionAnswer) => void, signal?: AbortSignal): Promise<void> {
    return this.readStream(this.client.askText, request, delta, signal, true);
  }
  watchSession(request: NativeSessionScope & { afterSeq: number }, event: (event: NativeSessionEvent) => void, signal?: AbortSignal): Promise<void> {
    return this.readStream(this.client.watchSession, request, event, signal, false);
  }
  private readStream<Request, Response>(method: StreamMethod<Request, Response>, request: Request,
    next: (value: Response) => void, signal: AbortSignal | undefined, deadline: boolean): Promise<void> {
    if (this.closed || signal?.aborted) return Promise.reject(new Error('Request cancelled.'));
    return new Promise((resolve, reject) => {
      const stream = method.call(this.client, request, this.metadata(), deadline ? this.options() : {});
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.active.delete(cancel);
        signal?.removeEventListener('abort', cancel);
        stream.removeListener('data', data);
        stream.removeListener('status', status);
        stream.removeListener('close', close);
        if (error) reject(error); else resolve();
      };
      const cancel = (): void => { finish(new Error('Request cancelled.')); stream.cancel(); };
      const data = (value: Response): void => {
        if (settled) return;
        try { next(value); } catch { cancel(); }
      };
      const status = (value: grpc.StatusObject): void => finish(value.code === grpc.status.OK ? undefined : new NativeRequestError(value.code));
      const close = (): void => finish(new Error('Stream interrupted.'));
      stream.on('data', data);
      stream.on('status', status);
      stream.on('close', close);
      // Keep a guarded error listener for late CANCELLED, never retain raw diagnostics.
      stream.on('error', (error: grpc.ServiceError) => finish(new NativeRequestError(error.code)));
      this.active.add(cancel);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }
  openMeeting(title: string): Promise<OpenMeetingResponse> { return this.unary(this.client.openMeeting, { title }); }
  async closeMeeting(meetingId: string): Promise<void> { await this.unary(this.client.closeMeeting, { meetingId }); }

  openAudio(meetingId: string, track: AudioTrack, utterance: (message: AudioUtterance) => void, signal?: AbortSignal): NativeAudioStream {
    if (this.closed || signal?.aborted) throw new Error('Request cancelled.');
    let cancel: (() => void) | undefined;
    const audio = new NativeAudioStream(this.client.streamAudio(this.metadata()), meetingId, track, utterance,
      () => { if (cancel) this.active.delete(cancel); }, signal);
    cancel = audio.cancel;
    if (audio.state !== 'lost' && audio.state !== 'finished') this.active.add(cancel);
    return audio;
  }

  openSessionAudio(scope: NativeSessionScope, track: AudioTrack, utterance: (message: AudioUtterance) => void, signal?: AbortSignal): NativeAudioStream {
    if (this.closed || signal?.aborted) throw new Error('Request cancelled.');
    let cancel: (() => void) | undefined;
    const audio = new NativeAudioStream(this.client.streamAudio(this.metadata()), scope.meetingId, track, utterance,
      () => { if (cancel) this.active.delete(cancel); }, signal,
      { expectedEpoch: scope.expectedEpoch, commandLease: scope.commandLease });
    cancel = audio.cancel;
    if (audio.state !== 'lost' && audio.state !== 'finished') this.active.add(cancel);
    return audio;
  }

  askText(meetingId: string, text: string, delta: (text: string) => void, signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return Promise.reject(new Error('Request cancelled.'));
    return new Promise((resolve, reject) => {
      const stream = this.client.askText({ meetingId, text }, this.metadata(), this.options());
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.active.delete(cancel);
        signal?.removeEventListener('abort', cancel);
        stream.removeListener('data', onData);
        stream.removeListener('status', onStatus);
        stream.removeListener('close', onClose);
        // Keep the guarded error listener: grpc may emit a late CANCELLED after cancel().
        if (error) reject(error); else resolve();
      };
      const cancel = (): void => { finish(new Error('Answer cancelled; partial output is retained.')); stream.cancel(); };
      const onData = (message: { textDelta: string }): void => {
        try { delta(message.textDelta); } catch { cancel(); }
      };
      const onStatus = (status: grpc.StatusObject): void => finish(status.code === grpc.status.OK ? undefined : new Error('Answer failed; partial output is retained.'));
      const onClose = (): void => finish(new Error('Answer interrupted; partial output is retained.'));
      stream.on('data', onData);
      stream.on('error', () => finish(new Error('Answer failed; partial output is retained.')));
      stream.on('status', onStatus);
      stream.on('close', onClose);
      this.active.add(cancel);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.token = '';
    for (const cancel of [...this.active]) cancel();
    this.client.close();
  }
}
