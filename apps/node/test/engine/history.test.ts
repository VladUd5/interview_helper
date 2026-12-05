import { describe, expect, it } from 'vitest';
import type { MeetingEvent } from '@ia/shared';
import { autoAnswerFrom } from '../../src/engine/history.js';

type ServiceEvent = Extract<MeetingEvent, { type: 'service' }>;

const open = (at: number, on: boolean): ServiceEvent => ({
  id: 'open', meetingId: 'meeting', at, type: 'service', kind: 'meeting_open', data: { autoAnswer: on },
});
const toggle = (at: number, on: boolean): ServiceEvent => ({
  id: 'toggle', meetingId: 'meeting', at, type: 'service', kind: 'auto_answer', data: { on },
});

describe('состояние автоответа из истории', () => {
  it.each([true, false])('переключение в %s побеждает открытие в ту же миллисекунду независимо от порядка', (on) => {
    expect(autoAnswerFrom([open(1000, !on), toggle(1000, on)])).toBe(on);
    expect(autoAnswerFrom([toggle(1000, on), open(1000, !on)])).toBe(on);
  });

  it('время важнее вида события', () => {
    expect(autoAnswerFrom([toggle(1000, false), open(1001, true)])).toBe(true);
    expect(autoAnswerFrom([open(1001, true), toggle(1000, false)])).toBe(true);
  });

  it('невалидные значения не заменяют сохранённое состояние', () => {
    const invalid: MeetingEvent = { ...open(1001, true), data: { autoAnswer: 'true' } };
    expect(autoAnswerFrom([toggle(1000, false), invalid])).toBe(false);
    expect(autoAnswerFrom([])).toBe(true);
  });
});
