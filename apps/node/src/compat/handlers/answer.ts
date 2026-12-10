import * as grpc from '@grpc/grpc-js';
import { EngineError, type ImageIn, type MeetingEngine } from '../../engine/engine.js';
import { authAll, type Verifier } from '../auth.js';
import { grpcError, toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

const MIME: Record<string, ImageIn['mime']> = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png' };
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_LIMIT = 4000;
const ANSWER_BUFFER_BYTES = 256 * 1024;

function checkText(text: string): string {
  if (typeof text !== 'string') throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный текст запроса');
  if (text.length > TEXT_LIMIT || text.includes('\0')) {
    throw grpcError(grpc.status.INVALID_ARGUMENT, 'Слишком длинный текст запроса');
  }
  return text;
}

/** `imageFormat` of the client to a mime type with magic-byte verification; anything else is refused before the answer stream starts. */
function toImage(imageData: Buffer, imageFormat: string): ImageIn {
  const mime = MIME[imageFormat.trim().toLowerCase()];
  if (!mime) throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неподдерживаемый формат изображения');
  if (!Buffer.isBuffer(imageData) || imageData.length === 0) {
    throw grpcError(grpc.status.INVALID_ARGUMENT, 'Пустое изображение');
  }
  if (mime === 'image/png') {
    if (imageData.length < PNG_MAGIC.length || !imageData.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный формат изображения');
    }
  } else if (imageData.length < 2 || imageData[0] !== 0xff || imageData[1] !== 0xd8) {
    throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный формат изображения');
  }
  return { mime, data: imageData };
}

/** SendManualMessage, SendImage and SendImages: the fragments of the engine's answer reader go out as AIResponseChat messages. */
export function answerHandlers(engine: MeetingEngine, verifier: Verifier): Handlers {
  const answer = (user: { userId: string }, call: any, sessionId: string, text: string, images: () => ImageIn[]): void => {
    let reader: Awaited<ReturnType<MeetingEngine['ask']>> | null = null;
    let gone = false;
    let wakeDrain: (() => void) | undefined;
    const cleanup = () => {
      call.removeListener('cancelled', release);
      call.removeListener('close', onClose);
      call.removeListener('error', release);
      wakeDrain?.();
      try { reader?.close(); } catch { /* ignore */ }
    };
    const release = () => { if (!gone) { gone = true; cleanup(); } };
    const onClose = () => { if (!call.writableEnded) release(); };
    const fail = (err: unknown) => {
      if (gone) return;
      gone = true;
      cleanup();
      call.emit('error', toGrpcError(err));
    };
    const drain = () => new Promise<void>((resolve) => {
      const done = () => { call.removeListener('drain', done); wakeDrain = undefined; resolve(); };
      wakeDrain = done;
      call.once('drain', done);
      if (gone || call.cancelled) done();
    });

    call.on('cancelled', release);
    call.on('close', onClose);
    call.on('error', release);
    if (call.cancelled) { release(); return; }

    (async () => {
      if (gone) return;
      const safeText = checkText(text);
      reader = await engine.ask({
        meetingId: sessionId,
        userId: user.userId,
        text: safeText,
        images: images(),
        reader: {
          maxBufferedBytes: ANSWER_BUFFER_BYTES,
          isCancelled: () => gone || call.cancelled,
          onOverflow: () => fail(new EngineError('limit')),
          onInterrupted: () => fail(grpcError(grpc.status.UNAVAILABLE, 'Ответ прерван')),
          onClose: (err) => fail(err),
        },
      });
      if (gone || call.cancelled) { release(); return; }
      for await (const content of reader) {
        if (gone || call.cancelled) break;
        if (!call.write({ sessionId, content, isDone: false, error: '' })) await drain();
      }
      if (!gone) { gone = true; cleanup(); call.end(); }
    })().catch((e) => fail(e));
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
