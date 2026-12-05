import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ streams: [] as any[], close: vi.fn() }));
vi.mock('../src/raw.js', () => ({ connect: () => ({ client: { streamAudio: () => mock.streams.shift() }, close: mock.close }) }));
import { TestClient } from '../src/client.js';

function stream() {
  return Object.assign(new EventEmitter(), {
    write: vi.fn((_data: unknown, cb?: () => void) => cb?.()),
    end: vi.fn(), cancel: vi.fn(), readableEnded: false,
  });
}
afterEach(() => { mock.streams.length = 0; vi.clearAllMocks(); });

it.each(['error', 'end', 'close'])('фиксирует преждевременный %s любой дорожки', (event) => {
  const me = stream(), them = stream(); mock.streams.push(me, them);
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s');
  audio.write('me', Buffer.alloc(2)); audio.write('them', Buffer.alloc(2));
  expect(audio.disconnected).toBe(false);
  them.emit(event, new Error('broken'));
  expect(audio.disconnected).toBe(true);
  client.close();
});
it('ненулевой статус после последнего write фиксируется', () => {
  const st = stream(); mock.streams.push(st);
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s'); audio.write('me', Buffer.alloc(2));
  st.emit('status', { code: 14 });
  expect(audio.disconnected).toBe(true);
  client.close();
});
it('штатный finish и закрытие клиента не считаются обрывом', async () => {
  const st = stream(); mock.streams.push(st);
  st.end.mockImplementation(() => { st.readableEnded = true; st.emit('end'); st.emit('status', { code: 0 }); st.emit('close'); });
  st.cancel.mockImplementation(() => st.emit('error', new Error('cancelled')));
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s'); audio.write('me', Buffer.alloc(2));
  await audio.flush(); await audio.finish(); client.close();
  expect(audio.disconnected).toBe(false);
});
it.each(['status', 'error'])('finish ждёт финальный результат после end и замечает поздний %s', async (event) => {
  const st = stream(); mock.streams.push(st);
  st.end.mockImplementation(() => { st.readableEnded = true; st.emit('end'); });
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s'); audio.write('me', Buffer.alloc(2));
  let settled = false;
  const finished = audio.finish(); void finished.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  st.emit(event, event === 'status' ? { code: 14 } : new Error('late failure'));
  await expect(finished).rejects.toThrow();
  expect(audio.disconnected).toBe(true); client.close();
});
it('finish учитывает ошибку до вызова и очищает ожидание другой дорожки', async () => {
  const me = stream(), them = stream(); mock.streams.push(me, them);
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s'); audio.write('me', Buffer.alloc(2)); audio.write('them', Buffer.alloc(2));
  me.emit('error', new Error('earlier failure'));
  await expect(audio.finish()).rejects.toThrow('earlier failure');
  expect(them.listenerCount('status')).toBe(1); // only the permanent tracking listener remains
  expect(them.cancel).toHaveBeenCalledOnce(); client.close();
});
it('end с успешным статусом не считается обрывом', () => {
  const st = stream(); mock.streams.push(st);
  const client = new TestClient({ addr: 'test' });
  const audio = client.openAudio('s'); audio.write('me', Buffer.alloc(2));
  audio.end(); st.emit('end'); st.emit('status', { code: 0 }); st.emit('close');
  expect(audio.disconnected).toBe(false); client.close();
});
