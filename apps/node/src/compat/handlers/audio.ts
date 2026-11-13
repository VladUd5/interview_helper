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

interface Chunk { sessionId: string; data: Buffer; format: string; isLast: boolean; speaker: string }

const timestamp = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 });

/** StreamAudio: the first chunk picks the meeting and the lane, the rest is fed to the lane handle. */
export function audioHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  return authAll(verifier, {
    streamAudio: (user: { userId: string }, call: grpc.ServerDuplexStream<Chunk, unknown>) => {
      let handle: LaneHandle | null = null;
      let finished = false;       // the stream is over, in either direction
      let attaching = false;
      let queue: Promise<void> = Promise.resolve();
      let wire: 'user' | 'system' = 'system';

      const release = () => { try { handle?.close(); } catch { /* already released */ } handle = null; };
      const finish = (err?: unknown) => {
        if (finished) return;
        finished = true;
        release();
        if (err) call.emit('error', toGrpcError(err)); else call.end();
      };

      const onChunk = async (c: Chunk) => {
        if (finished) return;
        if (!handle) {
          if (attaching) return;
          attaching = true;
          const spec = LANES[c.speaker];
          if (c.format !== 'pcm') return finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный формат звука'));
          if (!spec) return finish(grpcError(grpc.status.INVALID_ARGUMENT, 'Неизвестный источник звука'));
          wire = spec.wire;
          try {
            const h = await engine.attachLane({
              meetingId: c.sessionId, userId: user.userId, lane: spec.lane,
              onUtterance: (u: UtteranceOut) => {
                if (finished) return;
                call.write({
                  id: u.id || newId(), sessionId: u.meetingId, text: u.text, speaker: wire,
                  confidence: u.confidence, startTime: u.startSec, endTime: u.endSec,
                  createdAt: timestamp(Date.now()), questionDetected: u.verdict === 'question',
                  questionConfidence: u.questionConfidence, autoAiTriggered: u.autoTriggered,
                });
              },
              onEnd: (err?: EngineError) => finish(err),
            });
            if (finished || call.cancelled) { finished = true; h.close(); return; }
            handle = h;
          } catch (e) {
            return finish(e);
          }
        }
        if (c.data && c.data.length > 0) handle?.audio(Buffer.from(c.data));
        if (c.isLast) finish();
      };

      if (call.cancelled) finished = true; // the client left while the token was being verified
      call.on('data', (c: Chunk) => { queue = queue.then(() => onChunk(c)).catch((e) => finish(e)); });
      call.on('end', () => { queue = queue.then(() => finish()); });
      call.on('cancelled', () => { finished = true; release(); });
      call.on('close', () => { finished = true; release(); });
      call.on('error', () => { finished = true; release(); });
    },
  } as Record<string, any>);
}
