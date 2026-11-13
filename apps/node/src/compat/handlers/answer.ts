import type { MeetingEngine } from '../../engine/engine.js';
import { authAll, type Verifier } from '../auth.js';
import { toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

/** SendManualMessage: the fragments of the engine's answer reader go out as AIResponseChat messages. */
export function answerHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  return authAll(verifier, {
    sendManualMessage: (user: { userId: string }, call: any) => {
      const { sessionId, text } = call.request as { sessionId: string; text: string };
      let reader: Awaited<ReturnType<MeetingEngine['ask']>> | null = null;
      let gone = false;
      const release = () => { gone = true; try { reader?.close(); } catch { /* ignore */ } };
      call.on('cancelled', release);
      if (call.cancelled) gone = true; // the client left while the token was being verified
      call.on('close', () => { if (!call.writableEnded) release(); });
      (async () => {
        if (gone) return;
        reader = await engine.ask({ meetingId: sessionId, userId: user.userId, text, images: [] });
        if (gone || call.cancelled) { release(); return; }
        for await (const content of reader) {
          if (gone) break;
          call.write({ sessionId, content, isDone: false, error: '' });
        }
        if (!gone) call.end();
      })().catch((e) => { if (!gone) call.emit('error', toGrpcError(e)); });
    },
  } as Record<string, any>);
}
