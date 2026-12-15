import type { MeetingEngine } from '../../engine/engine.js';
import { authAll, type Verifier } from '../auth.js';
import { toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

const timestamp = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 });

/** CreateSession, CompleteSession, UpdateSessionSettings. */
export function sessionHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  const unary = (fn: (userId: string, req: any) => Promise<object>) =>
    (user: { userId: string }, call: any, cb: any) => {
      fn(user.userId, call.request).then((r) => cb(null, r), (e) => cb(toGrpcError(e)));
    };
  return authAll(verifier, {
    createSession: unary(async (userId, r: { title: string; autoDetectionEnabled: boolean; resumeSessionId: string }) => {
      const m = await engine.openMeeting({
        userId, title: r.title, autoAnswer: r.autoDetectionEnabled,
        ...(r.resumeSessionId ? { resumeId: r.resumeSessionId } : {}),
      });
      return {
        id: m.meetingId, userId, title: r.title,
        startTime: timestamp(m.startedAt), createdAt: timestamp(m.startedAt),
        status: 'active', autoDetectionEnabled: r.autoDetectionEnabled,
      };
    }),
    completeSession: unary(async (userId) => {
      await engine.closeLegacyActiveMeeting(userId);
      return {};
    }),
    updateSessionSettings: unary(async (userId, r: { sessionId: string; autoDetectionEnabled: boolean }) => {
      await engine.setAutoAnswer({ meetingId: r.sessionId, userId, on: r.autoDetectionEnabled });
      return { success: true, message: '' };
    }),
  });
}
