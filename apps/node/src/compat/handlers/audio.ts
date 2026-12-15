import { AsyncLocalStorage } from 'node:async_hooks';
import * as grpc from '@grpc/grpc-js';
import { newId, type Lane } from '@ia/shared';
import { EngineError, type LaneHandle, type MeetingEngine, type UtteranceOut } from '../../engine/engine.js';
import { authAll, type Verifier } from '../auth.js';
import { grpcError, toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

const LANES: Record<string, { lane: Lane; wire: 'user' | 'system' }> = {
  user: { lane: 'me', wire: 'user' },
  interviewer: { lane: 'them', wire: 'system' },
  system: { lane: 'them', wire: 'system' },
};

const MAX_COMPAT_CHUNK_BYTES = 1_048_576;
const OUTPUT_MAX_BYTES = 256 * 1024;
const OUTPUT_MAX_EVENTS = 256;
const EVENT_OVERHEAD_BYTES = 64;

interface Chunk { sessionId: string; data: Buffer; format: string; isLast: boolean; speaker: string }

const timestamp = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 });

/** StreamAudio: the first chunk picks the meeting and the lane, the rest is fed to the lane handle with backpressure. */
export function audioHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  return authAll(verifier, {
    streamAudio: (user: { userId: string }, call: grpc.ServerDuplexStream<Chunk, unknown>) => {
      let handle: LaneHandle | null = null;
      let finished = false;       // the stream is over, in either direction
      let attaching = false;
      let inputEnded = false;
      let blocked = false;
      let wire: 'user' | 'system' = 'system';
      let queuedBytes = 0;
      const outQueue: { event: unknown; bytes: number }[] = [];

      const release = () => {
        const acquired = handle;
        handle = null;
        try { acquired?.close(); } catch { /* already released */ }
      };
      const cleanup = () => {
        call.removeListener('data', onAuthorizedData);
        call.removeListener('end', onEnd);
        call.removeListener('cancelled', onCancel);
        call.removeListener('close', onCancel);
        call.removeListener('error', onCancel);
        call.removeListener('drain', onDrain);
        outQueue.length = 0;
        queuedBytes = 0;
        release();
      };
      const finish = (err?: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        if (err) call.emit('error', toGrpcError(err)); else call.end();
      };
      const onCancel = () => {
        if (finished) return;
        finished = true;
        cleanup();
      };
      const flush = () => {
        if (finished || blocked) return;
        while (!finished && outQueue.length > 0) {
          const item = outQueue.shift()!;
          queuedBytes -= item.bytes;
          if (!call.write(item.event)) {
            blocked = true;
            return;
          }
        }
        if (!finished && inputEnded && !attaching) {
          finish();
        }
      };
      const enqueue = (event: unknown, bytes: number) => {
        if (finished) return;
        if (outQueue.length >= OUTPUT_MAX_EVENTS || queuedBytes + bytes > OUTPUT_MAX_BYTES) {
          finish(new EngineError('limit'));
          return;
        }
        outQueue.push({ event, bytes });
        queuedBytes += bytes;
        flush();
      };
      function onDrain() {
        blocked = false;
        flush();
      }

      const feedChunk = (c: Chunk) => {
        if (finished) return;
        if (c.data && c.data.length > MAX_COMPAT_CHUNK_BYTES) {
          finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Слишком большой фрагмент звука'));
          return;
        }
        if (c.data && c.data.length > 0) {
          const buf = Buffer.isBuffer(c.data) ? c.data : Buffer.from(c.data);
          handle?.audio(buf);
        }
        if (c.isLast) {
          inputEnded = true;
          flush();
        }
      };

      function onData(c: Chunk) {
        if (finished) return;
        try {
          if (c.data && c.data.length > MAX_COMPAT_CHUNK_BYTES) {
            finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Слишком большой фрагмент звука'));
            return;
          }
          if (!handle) {
            if (attaching) return;
            const spec = LANES[c.speaker];
            if (c.format !== 'pcm') { finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный формат звука')); return; }
            if (!spec) { finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Неизвестный источник звука')); return; }
            attaching = true;
            wire = spec.wire;
            call.pause();
            void engine.attachLane({
              meetingId: c.sessionId, userId: user.userId, lane: spec.lane,
              onUtterance: (u: UtteranceOut) => {
                if (finished) return;
                const id = u.id || newId();
                const bytes = Buffer.byteLength(u.text, 'utf8') + Buffer.byteLength(id, 'utf8') + EVENT_OVERHEAD_BYTES;
                enqueue({
                  id, sessionId: u.meetingId, text: u.text, speaker: wire,
                  confidence: u.confidence, startTime: u.startSec, endTime: u.endSec,
                  createdAt: timestamp(Date.now()), questionDetected: u.verdict === 'question',
                  questionConfidence: u.questionConfidence, autoAiTriggered: u.autoTriggered,
                }, bytes);
              },
              onEnd: (err?: EngineError) => finish(err),
            }).then((h) => {
              attaching = false;
              if (finished || call.cancelled) { finished = true; h.close(); return; }
              handle = h;
              try {
                feedChunk(c);
              } catch (e) {
                finish(e);
                return;
              }
              if (!finished && !inputEnded) call.resume();
              else flush();
            }, (e) => finish(e));
            return;
          }
          feedChunk(c);
        } catch (e) {
          finish(e);
        }
      }

      function onEnd() {
        if (finished) return;
        inputEnded = true;
        if (!attaching) flush();
      }

      if (call.cancelled) { finished = true; return; }
      const onAuthorizedData = AsyncLocalStorage.bind(onData);
      call.on('data', onAuthorizedData);
      call.on('end', onEnd);
      call.on('cancelled', onCancel);
      call.on('close', onCancel);
      call.on('error', onCancel);
      call.on('drain', onDrain);
    },
  } as Record<string, any>);
}
