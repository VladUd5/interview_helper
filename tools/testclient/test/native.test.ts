import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ construct: vi.fn(), ssl: vi.fn(), insecure: vi.fn(), close: vi.fn(),
  request: vi.fn(), confirm: vi.fn(), open: vi.fn(), ask: vi.fn(), audio: vi.fn(), finish: vi.fn(), load: vi.fn() }));
vi.mock('@grpc/grpc-js', async (original) => {
  const real = await original<typeof import('@grpc/grpc-js')>();
  return { ...real, credentials: { createSsl: mock.ssl, createInsecure: mock.insecure },
    loadPackageDefinition: () => ({ assistant: { v1: { MeetingService: class {
      constructor(...args: unknown[]) { mock.construct(...args); }
      requestLoginCode = mock.request; confirmLoginCode = mock.confirm; openMeeting = mock.open;
      askText = mock.ask; streamAudio = mock.audio; closeMeeting = mock.finish; close = mock.close;
    } } } }) };
});
vi.mock('@grpc/proto-loader', () => ({ loadSync: mock.load }));
import { NativeClient } from '../src/native.js';
let stream: EventEmitter & { cancel: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.resetAllMocks();
  stream = Object.assign(new EventEmitter(), { cancel: vi.fn() });
  mock.ask.mockReturnValue(stream);
  mock.audio.mockReturnValue(stream);
  for (const fn of [mock.request, mock.confirm, mock.open, mock.finish]) fn.mockImplementation((_req, _meta, _opts, cb) => {
    cb(null, fn === mock.confirm ? { accessToken: 'secret-token' } : fn === mock.open ? { meetingId: 'meeting', startedAtUnixMs: 123 } : {});
    return { cancel: vi.fn() };
  });
});
afterEach(() => vi.useRealTimers());
it('невалидный ID аудиопотока безопасно отклоняется и закрывает поток', async () => {
  const c = new NativeClient({ addr: 'localhost:123' });
  const audio = c.openAudio('', 1, vi.fn());
  await expect(audio.ready).rejects.toThrow('some audio was not transmitted');
  await expect(audio.done).rejects.toThrow('some audio was not transmitted');
  c.close();
  expect(stream.cancel).toHaveBeenCalledOnce();
});
it.each(['example.com:50051', '0.0.0.0:50051', '127.0.0.1.evil:50051', 'dns:localhost:50051', 'localhost:0'])('не допускает insecure %s', (addr) => {
  expect(() => new NativeClient({ addr })).toThrow(); expect(mock.construct).not.toHaveBeenCalled();
});
it.each(['127.0.0.1:50051', '127.12.1.2:123', 'localhost:50051', '[::1]:50051'])('допускает loopback %s', (addr) => {
  const client = new NativeClient({ addr }); client.close(); expect(mock.insecure).toHaveBeenCalledOnce();
  expect(mock.construct.mock.calls[0]?.[2]).toMatchObject({ 'grpc.enable_http_proxy': 0, 'grpc.enable_retries': 0 });
});
it('TLS требует проверки сертификата, CA без TLS отклоняется', () => {
  expect(() => new NativeClient({ addr: 'localhost:443', caFile: 'missing' })).toThrow();
  const c = new NativeClient({ addr: 'example.test:443', secure: true }); c.close();
  expect(mock.ssl).toHaveBeenCalledWith(undefined); expect(mock.insecure).not.toHaveBeenCalled();
});
it('confirm не запрашивает код; методы встречи получают Bearer и deadline', async () => {
  const c = new NativeClient({ addr: 'localhost:123' });
  await c.confirmLogin('mail', 'secret-code');
  expect(mock.request).not.toHaveBeenCalled();
  expect(await c.openMeeting('title')).toEqual({ meetingId: 'meeting', startedAtUnixMs: 123 });
  const [, metadata, options] = mock.open.mock.calls[0]!;
  expect(metadata.get('authorization')).toEqual(['Bearer secret-token']); expect(options.deadline).toBeInstanceOf(Date);
  const delta = vi.fn(); const done = c.askText('meeting', 'question', delta);
  stream.emit('data', { textDelta: 'a' }); stream.emit('data', { textDelta: 'b' });
  let settled = false; void done.then(() => { settled = true; });
  stream.emit('end'); await Promise.resolve(); expect(settled).toBe(false);
  stream.emit('status', { code: 0 }); await done;
  expect(delta.mock.calls).toEqual([['a'], ['b']]);
  await c.closeMeeting('meeting'); c.close(); expect(mock.close).toHaveBeenCalledOnce();
});
it('ошибка после части ответа не считается успехом и не повторяется', async () => {
  const c = new NativeClient({ addr: 'localhost:123' });
  const delta = vi.fn(); const done = c.askText('meeting', 'question', delta);
  stream.emit('data', { textDelta: 'partial' }); stream.emit('error', new Error('secret-token secret-code'));
  await expect(done).rejects.not.toThrow(/secret-token|secret-code/);
  expect(mock.ask).toHaveBeenCalledOnce(); expect(delta).toHaveBeenCalledWith('partial'); c.close();
});
it('отмена до вызова не отправляет вопрос', async () => {
  const c = new NativeClient({ addr: 'localhost:123' }); const ctrl = new AbortController(); ctrl.abort();
  await expect(c.askText('meeting', 'question', vi.fn(), ctrl.signal)).rejects.toThrow();
  expect(mock.ask).not.toHaveBeenCalled(); c.close();
});
it('отмена/закрытие канала отменяют поток и снимают подписку signal', async () => {
  const c = new NativeClient({ addr: 'localhost:123' }); const ctrl = new AbortController();
  const remove = vi.spyOn(ctrl.signal, 'removeEventListener');
  const done = c.askText('meeting', 'question', vi.fn(), ctrl.signal); ctrl.abort();
  await expect(done).rejects.toThrow(); expect(stream.cancel).toHaveBeenCalledOnce(); expect(remove).toHaveBeenCalled();
  const pending = c.askText('meeting', 'question', vi.fn()); c.close();
  await expect(pending).rejects.toThrow(); expect(mock.close).toHaveBeenCalledOnce();
});
