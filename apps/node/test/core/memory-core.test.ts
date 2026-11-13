import { describe, expect, it } from 'vitest';
import { CoreError, type MeetingEvent } from '@ia/shared';
import { MemoryCore } from '../../src/core/memory-core.js';

const ev = (id: string, at: number, meetingId: string): MeetingEvent =>
  ({ id, at, meetingId, type: 'service', kind: 'alive', data: {} });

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
    expect(c.closed).toEqual([[s1.meetingId, 'node']]);
    await expect(c.resumeMeeting(s1.meetingId)).rejects.toMatchObject({ code: 'not_resumable' });
    await c.pushEvents([ev('2', 20, s2.meetingId), ev('1', 10, s2.meetingId)]);
    await c.pushEvents([ev('1', 10, s2.meetingId)]);
    expect((await c.resumeMeeting(s2.meetingId)).events.map((e) => e.id)).toEqual(['1', '2']);
    expect(c.batches).toHaveLength(2);
    c.deny('u');
    await expect(c.openMeeting({ userId: 'u', title: '' })).rejects.toBeInstanceOf(CoreError);
  });
  it('failing даёт unavailable', async () => {
    const c = new MemoryCore();
    c.failing = true;
    await expect(c.jwks()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
