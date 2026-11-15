import * as grpc from '@grpc/grpc-js';
import type { ImageIn, MeetingEngine } from '../../engine/engine.js';
import { authAll, type Verifier } from '../auth.js';
import { grpcError, toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

const MIME: Record<string, ImageIn['mime']> = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png' };

/** `imageFormat` of the client to a mime type; anything else is refused before the answer stream starts. */
function toImage(imageData: Buffer, imageFormat: string): ImageIn {
  const mime = MIME[imageFormat.trim().toLowerCase()];
  if (!mime) throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неподдерживаемый формат изображения');
  return { mime, data: imageData };
}

/** SendManualMessage, SendImage and SendImages: the fragments of the engine's answer reader go out as AIResponseChat messages. */
export function answerHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  const answer = (user: { userId: string }, call: any, sessionId: string, text: string, images: () => ImageIn[]): void => {
    let reader: Awaited<ReturnType<MeetingEngine['ask']>> | null = null;
    let gone = false;
    const release = () => { gone = true; try { reader?.close(); } catch { /* ignore */ } };
    call.on('cancelled', release);
    if (call.cancelled) gone = true; // the client left while the token was being verified
    call.on('close', () => { if (!call.writableEnded) release(); });
    (async () => {
      if (gone) return;
      reader = await engine.ask({ meetingId: sessionId, userId: user.userId, text, images: images() });
      if (gone || call.cancelled) { release(); return; }
      for await (const content of reader) {
        if (gone) break;
        call.write({ sessionId, content, isDone: false, error: '' });
      }
      if (!gone) call.end();
    })().catch((e) => { if (!gone) call.emit('error', toGrpcError(e)); });
  };
  type Img = { imageData: Buffer; imageFormat: string };
  return authAll(verifier, {
    sendManualMessage: (user: { userId: string }, call: any) => {
      const { sessionId, text } = call.request as { sessionId: string; text: string };
      answer(user, call, sessionId, text, () => []);
    },
    sendImage: (user: { userId: string }, call: any) => {
      const { sessionId, imageData, imageFormat } = call.request as { sessionId: string } & Img;
      answer(user, call, sessionId, '', () => [toImage(imageData, imageFormat)]);
    },
    sendImages: (user: { userId: string }, call: any) => {
      const { sessionId, text, images } = call.request as { sessionId: string; text: string; images: Img[] };
      answer(user, call, sessionId, text, () => images.map((i) => toImage(i.imageData, i.imageFormat)));
    },
  } as Record<string, any>);
}
