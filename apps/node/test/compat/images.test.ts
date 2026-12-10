import { afterEach, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { closeSessions, collect, session } from '../harness.js';

const have = bundleAvailable();
const grpcErr = (stream: any): Promise<any> => new Promise((resolve) => {
  stream.on('data', () => {}); stream.on('error', resolve); stream.on('end', () => resolve({ code: null }));
});

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function makeImage(size: number, format: 'jpeg' | 'png' | 'gif' = 'jpeg'): { imageData: Buffer; imageFormat: string } {
  const buf = Buffer.alloc(size, 1);
  if (format === 'jpeg' && size >= 2) { buf[0] = 0xff; buf[1] = 0xd8; }
  if (format === 'png' && size >= 8) { PNG_HEADER.copy(buf, 0); }
  return { imageData: buf, imageFormat: format };
}

describe.skipIf(!have)('SendImage и SendImages', () => {
  afterEach(closeSessions);

  it('SendImage с картинкой 3 МБ проходит', async () => {
    const s = await session();
    expect(await collect(s.client.sendImage({ sessionId: s.id, ...makeImage(3_000_000, 'jpeg'), ragEnabled: false })))
      .toEqual({ text: 'Ответ vision-model', error: null });
  });
  it('SendImages с текстом и двумя картинками', async () => {
    const s = await session();
    const r = await collect(s.client.sendImages({ sessionId: s.id, text: 'Что на экране?', ragEnabled: false,
      images: [makeImage(16, 'jpeg'), makeImage(16, 'jpeg')] }));
    expect(r.error).toBeNull(); expect(s.fakeText.calls.at(-1)!.req.messages[0]!.parts).toHaveLength(3);
  });
  it('ограничения: формат, число, размер, пустая, magic bytes', async () => {
    const s = await session();
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...makeImage(16, 'gif'), ragEnabled: false }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImages({ sessionId: s.id, text: '', ragEnabled: false, images: Array.from({ length: 6 }, () => makeImage(16)) }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...makeImage(10_485_761), ragEnabled: false }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...makeImage(0), ragEnabled: false }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, imageData: Buffer.alloc(16, 1), imageFormat: 'png', ragEnabled: false }))).code).toBe(3);
  });
  it('формат png принимается, текст отказа без двоеточия', async () => {
    const s = await session();
    const e = await grpcErr(s.client.sendImage({ sessionId: s.id, ...makeImage(16, 'gif'), ragEnabled: false }));
    expect(e.details).toBe('Неподдерживаемый формат изображения');
    expect(await collect(s.client.sendImage({ sessionId: s.id, ...makeImage(16, 'png'), ragEnabled: false })))
      .toEqual({ text: 'Ответ vision-model', error: null });
  });
  it('SendImages без картинок — обычный текстовый запрос', async () => {
    const s = await session();
    expect(await collect(s.client.sendImages({ sessionId: s.id, text: 'Привет', images: [], ragEnabled: false })))
      .toEqual({ text: 'Ответ smart-model', error: null });
  });
});
