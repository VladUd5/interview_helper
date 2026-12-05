import { expect, it, vi } from 'vitest';
import { DesktopBridge } from '../src/desktop-bridge.js';
import type { NativeSessionClient } from '../src/native.js';

function setup() {
  const client = {
    requestLoginCode: vi.fn(), confirmLogin: vi.fn(),
    openMeeting: vi.fn().mockResolvedValue({ meetingId: 'current' }),
    closeMeeting: vi.fn(), close: vi.fn(),
    askText: vi.fn<NativeSessionClient['askText']>(),
  };
  const send = vi.fn();
  const create = vi.fn(() => client as unknown as NativeSessionClient);
  const sources = vi.fn().mockResolvedValue(['mic', 'sink.monitor']);
  const record = vi.fn<typeof import('../src/linux-capture.js').streamLinuxAudio>().mockResolvedValue(false);
  const protect = vi.fn<typeof import('../src/display-affinity.js').excludeWindow>().mockResolvedValue(undefined);
  const bridge = new DesktopBridge(send, { create, sources, record, protect });
  const account = { addr: '127.0.0.1:50051', email: 'test@example.test', secure: false };
  const login = async () => {
    await bridge.handle({ id: 90, op: 'protect', xid: '0x123' });
    await bridge.handle({ id: 1, op: 'confirm-code', ...account, code: '123456' });
  };
  return { client, bridge, send, create, sources, record, protect, login, account };
}

it('requires confirmed startup protection before making any login request', async () => {
  const { bridge, create, protect, account } = setup();
  await bridge.handle({ id: 1, op: 'request-code', ...account });
  protect.mockRejectedValueOnce(new Error('raw details'));
  await bridge.handle({ id: 2, op: 'protect', xid: '0x123' });
  await bridge.handle({ id: 3, op: 'confirm-code', ...account, code: '123456' });
  expect(create).not.toHaveBeenCalled();
  await bridge.handle({ id: 4, op: 'protect', xid: '0x123' });
  await bridge.handle({ id: 5, op: 'request-code', ...account });
  expect(create).toHaveBeenCalledOnce();
});

it('uses the same authenticated client and meeting for concurrent Linux audio and streamed text', async () => {
  const { bridge, client, record, send, login } = setup();
  await login();
  client.askText.mockImplementation(async (_id, _text, emit) => { emit('часть '); emit('ответа'); });
  await bridge.handle({ id: 2, op: 'open', title: 'Test', audio: true });
  await bridge.handle({ id: 3, op: 'ask', text: 'Вопрос' });
  expect(record).toHaveBeenCalledOnce();
  expect(record.mock.calls[0]![0]).toMatchObject({ meetingId: 'current', client });
  expect(record.mock.calls[0]![0].durationMs).toBeUndefined();
  expect(client.askText.mock.calls[0]?.slice(0, 2)).toEqual(['current', 'Вопрос']);
  expect(send.mock.calls.flat()).toEqual(expect.arrayContaining([
    { id: 1, ok: true }, { id: 2, ok: true }, { event: 'delta', id: 3, text: 'часть ' },
    { event: 'delta', id: 3, text: 'ответа' }, { id: 3, ok: true },
  ]));
  await bridge.handle({ id: 4, op: 'close' });
  expect(client.closeMeeting).toHaveBeenCalledExactlyOnceWith('current');
});

it('closing cancels a running answer and capture before closing the known meeting', async () => {
  const { bridge, client, record, login } = setup();
  await login();
  record.mockImplementation(({ signal }) => new Promise((resolve) => {
    signal!.addEventListener('abort', () => resolve(false), { once: true });
  }));
  client.askText.mockImplementation((_id, _text, _delta, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(new Error('raw secret')), { once: true });
  }));
  await bridge.handle({ id: 2, op: 'open', title: 'Test', audio: true });
  const asking = bridge.handle({ id: 3, op: 'ask', text: 'Вопрос' });
  await bridge.handle({ id: 4, op: 'shutdown' });
  await asking;
  expect(record.mock.calls[0]![0].signal?.aborted).toBe(true);
  expect(client.askText.mock.calls[0]![3]?.aborted).toBe(true);
  expect(client.closeMeeting).toHaveBeenCalledExactlyOnceWith('current');
  expect(client.close).toHaveBeenCalledOnce();
  await bridge.shutdown();
  expect(client.closeMeeting).toHaveBeenCalledOnce();
});

it('never exposes raw errors and does not keep a client from a rejected login', async () => {
  const { bridge, client, send, login } = setup();
  client.confirmLogin.mockRejectedValueOnce(new Error('raw secret'));
  await login();
  expect(client.close).toHaveBeenCalledOnce();
  expect(JSON.stringify(send.mock.calls)).not.toContain('raw secret');
  await bridge.handle({ id: 2, op: 'open', title: 'Test', audio: false });
  expect(client.openMeeting).not.toHaveBeenCalled();
});
