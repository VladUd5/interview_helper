import { afterEach, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { closeSessions, collect, session } from '../harness.js';

const have = bundleAvailable();
const grpcErr = (stream: any): Promise<any> => new Promise((resolve) => {
  stream.on('data', () => {}); stream.on('error', resolve); stream.on('end', () => resolve({ code: null }));
});

describe.skipIf(!have)('SendImage и SendImages', () => {
  afterEach(closeSessions);

  it('SendImage с картинкой 3 МБ проходит', async () => {
    const s = await session();
    expect(await collect(s.client.sendImage({ sessionId: s.id, imageData: Buffer.alloc(3_000_000, 1), imageFormat: 'jpeg', ragEnabled: false })))
      .toEqual({ text: 'Ответ vision-model', error: null });
  });
  it('SendImages с текстом и двумя картинками', async () => {
    const s = await session();
    const r = await collect(s.client.sendImages({ sessionId: s.id, text: 'Что на экране?', ragEnabled: false,
      images: [{ imageData: Buffer.alloc(10, 1), imageFormat: 'jpeg' }, { imageData: Buffer.alloc(10, 1), imageFormat: 'jpeg' }] }));
    expect(r.error).toBeNull(); expect(s.fakeText.calls.at(-1)!.req.messages[0]!.parts).toHaveLength(3);
  });
  it('ограничения: формат, число, размер, пустая', async () => {
    const s = await session();
    const img = (n: number, f = 'jpeg') => ({ imageData: Buffer.alloc(n, 1), imageFormat: f });
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(10, 'gif'), ragEnabled: false }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImages({ sessionId: s.id, text: '', ragEnabled: false, images: Array.from({ length: 6 }, () => img(10)) }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(10_485_761), ragEnabled: false }))).code).toBe(3);
    expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(0), ragEnabled: false }))).code).toBe(3);
  });
  it('формат png принимается, текст отказа без двоеточия', async () => {
    const s = await session();
    const e = await grpcErr(s.client.sendImage({ sessionId: s.id, imageData: Buffer.alloc(10, 1), imageFormat: 'gif', ragEnabled: false }));
    expect(e.details).toBe('Неподдерживаемый формат изображения');
    expect(await collect(s.client.sendImage({ sessionId: s.id, imageData: Buffer.alloc(10, 1), imageFormat: 'png', ragEnabled: false })))
      .toEqual({ text: 'Ответ vision-model', error: null });
  });
  it('SendImages без картинок — обычный текстовый запрос', async () => {
    const s = await session();
    expect(await collect(s.client.sendImages({ sessionId: s.id, text: 'Привет', images: [], ragEnabled: false })))
      .toEqual({ text: 'Ответ smart-model', error: null });
  });
});
