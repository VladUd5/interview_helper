import { describe, expect, it } from 'vitest';
import { CoreError, type MeetingEvent } from '@ia/shared';
import { MemoryCore } from '../../src/core/memory-core.js';

const ev = (id: string, at: number, meetingId: string): MeetingEvent =>
  ({ id, at, meetingId, type: 'utterance', lane: 'them', text: '', confidence: 1, startSec: 0, endSec: 1, verdict: null });

describe('MemoryCore', () => {
  it('код из 6 цифр, фиксированный код, повтор раньше минуты', async () => {
    let t = 0;
    const c = new MemoryCore({ now: () => t });
    c.allow('a@b.c');
    await c.startLogin(' A@B.c ');
    expect(c.lastCode('a@b.c')).toMatch(/^\d{6}$/);
    await expect(c.startLogin('a@b.c')).rejects.toMatchObject({ code: 'code_already_sent' });
    t = 61_000;
    await c.startLogin('a@b.c');
    const f = new MemoryCore({ fixedCode: '123456' });
    f.allow('x@y.z');
    await f.startLogin('x@y.z');
    expect(f.lastCode('x@y.z')).toBe('123456');
  });
  it('встречи: закрытие предыдущей, deny, возобновление, дедупликация', async () => {
    const c = new MemoryCore();
    const s1 = await c.openMeeting({ userId: 'u', title: '' });
    expect(s1.models.text.primary.key).toBe('fake-smart');
    const s2 = await c.openMeeting({ userId: 'u', title: '' });
    expect(c.closed).toEqual([[s1.meetingId, 'user']]);
    await expect(c.resumeMeeting(s1.meetingId)).rejects.toMatchObject({ code: 'not_resumable' });
    await c.pushEvents([ev('2', 20, s2.meetingId), ev('1', 10, s2.meetingId)]);
    await c.pushEvents([ev('1', 10, s2.meetingId)]);
    expect((await c.resumeMeeting(s2.meetingId)).events.map((e) => e.id)).toEqual(['1', '2']);
    expect(c.batches).toHaveLength(2); // raw pushes
    await c.pushEvents([ev('9', 5, 'unknown-meeting')]);
    expect(c.events.map((e) => e.id)).toEqual(['2', '1']); // accepted only: no duplicates, no unknown meetings
    expect(c.batches).toHaveLength(3);
    c.deny('u');
    await expect(c.openMeeting({ userId: 'u', title: '' })).rejects.toBeInstanceOf(CoreError);
  });
  it('failing даёт unavailable', async () => {
    const c = new MemoryCore();
    c.failing = true;
    await expect(c.jwks()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('код живёт 10 минут', async () => {
    let t = 0;
    const c = new MemoryCore({ now: () => t });
    c.allow('a@b.c');
    await c.startLogin('a@b.c');
    const code = c.lastCode('a@b.c')!;
    t = 10 * 60_000 + 1;
    await expect(c.confirmLogin('a@b.c', code)).rejects.toMatchObject({ code: 'invalid_code' });
    await c.startLogin('a@b.c');
    t += 9 * 60_000;
    await expect(c.confirmLogin('a@b.c', c.lastCode('a@b.c')!)).resolves.toBeDefined();
  });
  it('после 5 неверных попыток верный код тоже отвергается', async () => {
    const c = new MemoryCore();
    c.allow('a@b.c');
    await c.startLogin('a@b.c');
    const code = c.lastCode('a@b.c')!;
    for (let i = 0; i < 5; i++) await expect(c.confirmLogin('a@b.c', 'x')).rejects.toMatchObject({ code: 'invalid_code' });
    await expect(c.confirmLogin('a@b.c', code)).rejects.toMatchObject({ code: 'invalid_code' });
  });
  it('4 неверные попытки не мешают верному коду, успешный вход гасит код', async () => {
    const c = new MemoryCore();
    c.allow('a@b.c');
    await c.startLogin('a@b.c');
    const code = c.lastCode('a@b.c')!;
    for (let i = 0; i < 4; i++) await expect(c.confirmLogin('a@b.c', 'x')).rejects.toMatchObject({ code: 'invalid_code' });
    await c.confirmLogin('a@b.c', code);
    await expect(c.confirmLogin('a@b.c', code)).rejects.toMatchObject({ code: 'invalid_code' });
  });
  it('почта, убранная из списка, больше не открывает встречи', async () => {
    const c = new MemoryCore();
    c.allow('a@b.c');
    const { user } = await (async () => { await c.startLogin('a@b.c'); return c.confirmLogin('a@b.c', c.lastCode('a@b.c')!); })();
    await c.openMeeting({ userId: user.id, title: '' });
    c.disallow(' A@b.c ');
    await expect(c.openMeeting({ userId: user.id, title: '' })).rejects.toMatchObject({ code: 'access_denied' });
    await expect(c.startLogin('a@b.c')).rejects.toMatchObject({ code: 'not_allowed' });
  });
});
