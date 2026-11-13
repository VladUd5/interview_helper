import { beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { CoreError } from '@ia/shared';
import { MeetingEngine, EngineError } from '../../src/engine/engine.js';
import { msg } from '../../src/engine/messages.js';
import { loadEngineConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';

describe('MeetingEngine registry', () => {
  let core: MemoryCore;
  let engine: MeetingEngine;
  beforeEach(() => {
    core = new MemoryCore();
    engine = new MeetingEngine({ core, config: loadEngineConfig({}), log: pino({ level: 'silent' }) });
  });

  it('новая встреча того же пользователя закрывает прежнюю', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
    const b = await engine.openMeeting({ userId: 'u1', title: 'b', autoAnswer: true });
    expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([b.meetingId]);
    await expect(engine.ask({ meetingId: a.meetingId, userId: 'u1', text: 'x', images: [] }))
      .rejects.toMatchObject({ code: 'session_not_active' });
    expect(core.closed.some(([id, r]) => id === a.meetingId && r === 'user')).toBe(true);
  });
  it('чужая встреча недоступна', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
    await expect(engine.setAutoAnswer({ meetingId: a.meetingId, userId: 'u2', on: false }))
      .rejects.toMatchObject({ code: 'session_not_active' });
  });
  it('closeActiveMeeting без встречи не бросает', async () => { await engine.closeActiveMeeting('nobody'); });
  it('closeActiveMeeting закрывает дорожки ошибкой session_not_active', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
    let ended: EngineError | undefined | 'no' = 'no';
    await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd: (e) => { ended = e; } });
    await engine.closeActiveMeeting('u1');
    expect(ended).toMatchObject({ code: 'session_not_active' });
    expect(engine.activeMeetings()).toEqual([]);
  });
  it('сбой закрытия прежней встречи игнорируется', async () => {
    await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
    core.failing = true;
    await expect(engine.closeActiveMeeting('u1')).resolves.toBeUndefined();
  });
  it('access_denied ядра становится EngineError, прочее проходит как есть', async () => {
    const u = 'u9';
    core.deny(u);
    await expect(engine.openMeeting({ userId: u, title: 'a', autoAnswer: true })).rejects.toMatchObject({ code: 'access_denied' });
    core.failing = true;
    await expect(engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true })).rejects.toBeInstanceOf(CoreError);
  });
  it('ask отдаёт no_question и закрывается', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
    const r = await engine.ask({ meetingId: a.meetingId, userId: 'u1', text: '', images: [] });
    const parts: string[] = [];
    for await (const p of r) parts.push(p);
    expect(parts).toEqual([msg('ru', 'no_question')]);
  });
  it('msg: русские и английские тексты', () => {
    expect(msg('ru', 'cut')).toBe('\n\n— Ответ оборван. Нажмите «Спросить» ещё раз.');
    expect(msg('ru', 'exhausted')).toBe('Модели сейчас недоступны. Попробуйте ещё раз.');
    expect(msg('en', 'no_question')).not.toBe(msg('ru', 'no_question'));
  });
});
