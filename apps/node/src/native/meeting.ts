import * as grpc from '@grpc/grpc-js';
import { CoreError, type AuthUser } from '@ia/shared';
import type { Verifier } from '../compat/auth.js';
import { grpcError } from '../compat/errors.js';
import { sessionImage } from './image.js';
import type { SessionCommand, SessionScope } from '../engine/session.js';
import type { Handlers } from '../compat/server.js';
import { EngineError, type AnswerReader, type MeetingEngine } from '../engine/engine.js';

const TITLE_LIMIT = 200;
const TEXT_LIMIT = 4000;
const ID_LIMIT = 200;
// v1 delivery safety bound, separate from the compatibility reader's replay semantics.
const ANSWER_BUFFER_BYTES = 256 * 1024;

type UnaryCall = grpc.ServerUnaryCall<any, any>;
type StreamCall = grpc.ServerWritableStream<any, { textDelta: string; turnId?: string; sourceQuestionId?: string }>;

const TRUSTED_GRPC_MESSAGES: ReadonlyMap<grpc.status, ReadonlySet<string>> = new Map([
  [grpc.status.UNAUTHENTICATED, new Set(['Unauthenticated'])],
  [grpc.status.PERMISSION_DENIED, new Set(['Access denied', 'Обновите приложение GhostTalk'])],
  [grpc.status.NOT_FOUND, new Set(['Meeting not found'])],
  [grpc.status.FAILED_PRECONDITION, new Set(['Meeting state changed'])],
  [grpc.status.INVALID_ARGUMENT, new Set(['Invalid request'])],
  [grpc.status.RESOURCE_EXHAUSTED, new Set(['Resource limit reached'])],
  [grpc.status.UNIMPLEMENTED, new Set(['Safe lifecycle unavailable'])],
  [grpc.status.UNAVAILABLE, new Set(['Service unavailable', 'Answer interrupted'])],
  [grpc.status.ABORTED, new Set(['Audio stream replaced'])],
  [grpc.status.INTERNAL, new Set(['Internal error'])],
]);

/** Only fixed public messages; no raw exception, metadata or request content is logged. */
export function failure(error: unknown): grpc.ServiceError {
  if (error instanceof EngineError) {
    switch (error.code) {
      case 'session_not_active': return grpcError(grpc.status.NOT_FOUND, 'Meeting not found');
      case 'limit': return grpcError(grpc.status.RESOURCE_EXHAUSTED, 'Resource limit reached');
      case 'access_denied': return grpcError(grpc.status.PERMISSION_DENIED, 'Access denied');
      case 'access_unavailable': return grpcError(grpc.status.UNAVAILABLE, 'Service unavailable');
      case 'bad_request': return grpcError(grpc.status.INVALID_ARGUMENT, 'Invalid request');
      case 'upgrade_required': return grpcError(grpc.status.PERMISSION_DENIED, 'Обновите приложение GhostTalk');
      case 'unsupported': return grpcError(grpc.status.UNIMPLEMENTED, 'Safe lifecycle unavailable');
      case 'restarting': return grpcError(grpc.status.UNAVAILABLE, 'Service unavailable');
    }
  }
  if (error instanceof CoreError) {
    if (error.code === 'not_resumable') return grpcError(grpc.status.FAILED_PRECONDITION, 'Meeting state changed');
    if (error.code === 'not_found') return grpcError(grpc.status.NOT_FOUND, 'Meeting not found');
    if (error.code === 'invalid') return grpcError(grpc.status.INVALID_ARGUMENT, 'Invalid request');
    if (error.code === 'unavailable') return grpcError(grpc.status.UNAVAILABLE, 'Service unavailable');
    if (error.code === 'access_denied' || error.code === 'not_allowed') return grpcError(grpc.status.PERMISSION_DENIED, 'Access denied');
  }
  const grpcErr = error as { code?: unknown; details?: unknown } | null;
  if (
    error instanceof Error
    && grpcErr
    && typeof grpcErr.code === 'number'
    && Number.isInteger(grpcErr.code)
    && typeof grpcErr.details === 'string'
  ) {
    const allowed = TRUSTED_GRPC_MESSAGES.get(grpcErr.code as grpc.status);
    if (allowed?.has(grpcErr.details)) {
      // Return a fresh error with empty Metadata so arbitrary attached trailers/headers never leak.
      return grpcError(grpcErr.code as grpc.status, grpcErr.details);
    }
  }
  return grpcError(grpc.status.INTERNAL, 'Internal error');
}

function textField(value: unknown, limit: number): string {
  if (typeof value !== 'string') throw new EngineError('bad_request');
  const clean = value.trim();
  if (!clean || clean.length > 2 * limit || clean.includes('\0')) throw new EngineError('bad_request');
  let length = 0;
  for (const _character of clean) if (++length > limit) throw new EngineError('bad_request');
  return clean;
}
export function meetingId(value: unknown): string {
  const clean = textField(value, ID_LIMIT);
  if (value !== clean || /\s/u.test(clean)) throw new EngineError('bad_request');
  return clean;
}
export async function authenticate(call: { metadata: grpc.Metadata }, verifier: Verifier): Promise<AuthUser> {
  const raw = call.metadata.get('authorization');
  const value = raw.length === 1 && typeof raw[0] === 'string' ? raw[0] : '';
  const match = /^Bearer\s+(\S+)$/i.exec(value);
  if (!match) throw grpcError(grpc.status.UNAUTHENTICATED, 'Unauthenticated');
  try { return await verifier.verify(match[1]!); }
  catch (e) { throw e instanceof CoreError ? failure(e) : grpcError(grpc.status.UNAUTHENTICATED, 'Unauthenticated'); }
}

function sessionScope(userId: string, request: any): SessionScope {
  const expectedEpoch = Number(request.expectedEpoch);
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1) throw new EngineError('bad_request');
  return { userId, meetingId: meetingId(request.meetingId), expectedEpoch,
    commandLease: textField(request.commandLease, 2048) };
}
function sessionCommand(userId: string, request: any): SessionCommand {
  return { ...sessionScope(userId, request), opId: meetingId(request.opId) };
}

/** Native v1 commands share the compatibility engine, quota and token verifier. */
export function nativeMeetingHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  const unary = (run: (userId: string, request: any) => Promise<object>): grpc.handleUnaryCall<any, any> =>
    (call, callback) => {
      authenticate(call, verifier).then(
        (user) => { if (!call.cancelled) void Promise.resolve().then(() => run(user.userId, call.request)).then((r) => callback(null, r), (e) => callback(failure(e))); },
        (e) => callback(failure(e)),
      );
    };
  const sessionStream = (run: (userId: string, request: any, options: {
    maxBufferedBytes: number; structured: boolean; onOverflow(): void; onInterrupted(): void; isCancelled(): boolean; onClose(error: EngineError): void;
  }) => Promise<{ source: AsyncIterable<object>; close(): void; checkActive?(): void }>): grpc.handleServerStreamingCall<any, any> => (call) => {
    let closeReader: (() => void) | undefined;
    let stopped = false;
    let wakeDrain: (() => void) | undefined;
    const cleanup = () => {
      call.removeListener('cancelled', cancel); call.removeListener('close', cancel); call.removeListener('error', cancel);
      wakeDrain?.(); closeReader?.();
    };
    const cancel = () => { if (!stopped) { stopped = true; cleanup(); } };
    const fail = (error: grpc.ServiceError) => { if (!stopped) { stopped = true; cleanup(); call.emit('error', error); } };
    call.on('cancelled', cancel); call.on('close', cancel); call.on('error', cancel);
    if (call.cancelled) cancel();
    const drain = () => new Promise<void>((resolve) => {
      const done = () => { call.removeListener('drain', done); wakeDrain = undefined; resolve(); };
      wakeDrain = done; call.once('drain', done); if (stopped || call.cancelled) done();
    });
    void (async () => {
      let user: AuthUser;
      try { user = await authenticate(call, verifier); } catch (e) { fail(failure(e)); return; }
      if (stopped || call.cancelled) return;
      const result = await run(user.userId, call.request, {
        maxBufferedBytes: ANSWER_BUFFER_BYTES,
        structured: true,
        isCancelled: () => stopped || call.cancelled,
        onOverflow: () => fail(failure(new EngineError('limit'))),
        onInterrupted: () => fail(grpcError(grpc.status.UNAVAILABLE, 'Answer interrupted')),
        onClose: (error) => fail(failure(error)),
      });
      closeReader = result.close;
      if (stopped || call.cancelled) { closeReader(); return; }
      for await (const frame of result.source) {
        if (stopped || call.cancelled) break;
        result.checkActive?.();
        if (!call.write(frame)) await drain();
      }
      if (!stopped) { stopped = true; cleanup(); call.end(); }
    })().catch((e) => fail(failure(e)));
  };
  return {
    setAutoAnswer: unary(async (userId, request) => {
      if (typeof request.enabled !== 'boolean') throw new EngineError('bad_request');
      return engine.setSessionAutoAnswer({ ...sessionCommand(userId, request), enabled: request.enabled });
    }),
    askLast: sessionStream(async (userId, request, options) => {
      const result = await engine.askSessionLast({ ...sessionCommand(userId, request),
        expectedQuestionId: meetingId(request.expectedQuestionId), reader: options });
      const { turnId, sourceQuestionId, reader } = result;
      return { close: () => reader.close(), checkActive: reader.checkActive, source: {
        async *[Symbol.asyncIterator]() {
          yield { turnId, sourceQuestionId, textDelta: '' };
          for await (const textDelta of reader) yield { turnId, sourceQuestionId, textDelta, ...reader.currentChunk };
        },
      } };
    }),
    askImage: sessionStream(async (userId, request, options) => {
      const scope = sessionCommand(userId, request);
      const text = request.text === '' || request.text === undefined ? '' : textField(request.text, TEXT_LIMIT);
      const previewExpiresAtUnixMs = Number(request.previewExpiresAtUnixMs);
      if (!Number.isSafeInteger(previewExpiresAtUnixMs) || previewExpiresAtUnixMs <= Date.now()
        || previewExpiresAtUnixMs > Date.now() + 120_000) throw new EngineError('bad_request');
      const image = await sessionImage(request.mime, request.image);
      const result = await engine.askSessionImage({ ...scope, text, image, previewExpiresAtUnixMs, reader: options });
      const { turnId, sourceQuestionId, reader } = result;
      return { close: () => reader.close(), checkActive: reader.checkActive, source: {
        async *[Symbol.asyncIterator]() {
          yield { turnId, sourceQuestionId, textDelta: '' };
          for await (const textDelta of reader) yield { turnId, sourceQuestionId, textDelta, ...reader.currentChunk };
        },
      } };
    }),
    watchSession: sessionStream(async (userId, request, options) => {
      const afterSeq = Number(request.afterSeq ?? 0);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new EngineError('bad_request');
      const reader = await engine.watchSession({ ...sessionScope(userId, request), afterSeq, onClose: options.onClose });
      return { source: reader, close: () => reader.close(), checkActive: reader.checkActive };
    }),
    getActiveMeeting: unary(async (userId) => engine.getActiveSession(userId)),
    startSession: unary(async (userId, request) => {
      const commandLease = textField(request.commandLease, 2048);
      const opId = meetingId(request.opId);
      const contextRevision = textField(request.contextRevision, 200);
      const replaceExpectedId = request.replaceExpectedId === undefined ? undefined : meetingId(request.replaceExpectedId);
      return engine.startSession({ userId, commandLease, opId, contextRevision,
        ...(replaceExpectedId === undefined ? {} : { replaceExpectedId }) });
    }),
    resumeSession: unary(async (userId, request) => {
      return engine.resumeSession({ ...sessionCommand(userId, request),
        contextRevision: textField(request.contextRevision, 200) });
    }),
    endSession: unary(async (userId, request) => {
      const expectedEpoch = Number(request.expectedEpoch);
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1) throw new EngineError('bad_request');
      return engine.endSession({ userId, meetingId: meetingId(request.meetingId), expectedEpoch,
        commandLease: textField(request.commandLease, 2048), opId: meetingId(request.opId) });
    }),
    openMeeting: unary(async (userId, request) => {
      const title = textField(request.title, TITLE_LIMIT);
      const result = await engine.openMeeting({ userId, title, autoAnswer: false });
      return { meetingId: result.meetingId, startedAtUnixMs: result.startedAt };
    }),
    closeMeeting: unary(async (userId, request) => {
      await engine.closeMeeting({ userId, meetingId: meetingId(request.meetingId) });
      return {};
    }),
    askText: ((call: StreamCall) => {
      let reader: AnswerReader | undefined;
      let stopped = false;
      let wakeDrain: (() => void) | undefined;
      const cleanup = () => {
        call.removeListener('cancelled', cancel);
        call.removeListener('close', cancel);
        call.removeListener('error', cancel);
        wakeDrain?.();
        try { reader?.close(); } catch { /* reader already released */ }
      };
      const cancel = () => { if (!stopped) { stopped = true; cleanup(); } };
      const fail = (error: grpc.ServiceError) => {
        if (stopped) return;
        stopped = true; cleanup(); call.emit('error', error);
      };
      call.on('cancelled', cancel);
      call.on('close', cancel);
      call.on('error', cancel);
      if (call.cancelled) cancel();
      const drain = () => new Promise<void>((resolve) => {
        const done = () => { call.removeListener('drain', done); wakeDrain = undefined; resolve(); };
        wakeDrain = done; call.once('drain', done);
        if (stopped || call.cancelled) done();
      });
      void (async () => {
        let user: AuthUser;
        try { user = await authenticate(call, verifier); } catch (e) { fail(failure(e)); return; }
        if (stopped || call.cancelled) return;
        const id = meetingId(call.request.meetingId);
        const text = textField(call.request.text, TEXT_LIMIT);
        const options = { maxBufferedBytes: ANSWER_BUFFER_BYTES, structured: true, isCancelled: () => stopped || call.cancelled,
          onOverflow: () => fail(failure(new EngineError('limit'))), onClose: (error: EngineError) => fail(failure(error)),
          onInterrupted: () => fail(grpcError(grpc.status.UNAVAILABLE, 'Answer interrupted')) };
        const scoped = call.request.expectedEpoch !== undefined || call.request.commandLease !== undefined || call.request.opId !== undefined;
        let turnId: string | undefined;
        let sourceQuestionId: string | undefined;
        if (scoped) {
          const result = await engine.askSessionText({ ...sessionCommand(user.userId, call.request), text, reader: options });
          reader = result.reader; turnId = result.turnId; sourceQuestionId = result.sourceQuestionId;
        } else {
          reader = await engine.ask({ meetingId: id, userId: user.userId, text, images: [], activeOnly: true, reader: options });
          turnId = reader.turnId;
        }
        if (stopped || call.cancelled) { reader.close(); return; }
        const metadata = { turnId, sourceQuestionId };
        // Acceptance is explicit and precedes text; Watch can arrive before or after this frame.
        reader.checkActive?.();
        if (scoped && !call.write({ ...metadata, textDelta: '' })) await drain();
        for await (const textDelta of reader) {
          if (stopped || call.cancelled) break;
          reader.checkActive?.();
          if (!call.write({ ...metadata, textDelta, ...reader.currentChunk })) await drain();
        }
        if (!stopped) { stopped = true; cleanup(); call.end(); }
      })().catch((e) => fail(failure(e)));
    }) as grpc.handleServerStreamingCall<any, any>,
  };
}
