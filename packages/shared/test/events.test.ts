import { describe, it, expect } from 'vitest';
import { newId } from '../src/ids.js';
import { meetingEventSchema } from '../src/events.js';

describe('events', () => {
  const ok = { id: newId(), meetingId: newId(), at: 1, type: 'utterance', lane: 'them',
               text: 'x', confidence: 0.9, startSec: 0, endSec: 1, verdict: 'question' };
  it('схема события принимает реплику и отвергает неизвестный тип', () => {
    expect(meetingEventSchema.parse(ok)).toEqual(ok);
    expect(() => meetingEventSchema.parse({ ...ok, type: 'nope' })).toThrow();
  });
  it('схема принимает ответ, запрос и служебное событие', () => {
    const base = { id: newId(), meetingId: newId(), at: 2 };
    const answer = { ...base, type: 'answer', turnId: 't', model: 'm', fallbackIndex: 0, text: 'a',
      outcome: 'done', marks: { request: 1, end: 5 }, usage: { in: 1, out: 2 } };
    expect(meetingEventSchema.parse(answer)).toEqual(answer);
    const req = { ...base, type: 'request', turnId: 't', kind: 'ask', text: 'q', fileKeys: [] };
    expect(meetingEventSchema.parse(req)).toEqual(req);
    const svc = { ...base, type: 'service', kind: 'alive', data: { n: 1, s: 'x', b: true } };
    expect(meetingEventSchema.parse(svc)).toEqual(svc);
    expect(() => meetingEventSchema.parse({ ...svc, kind: 'bogus' })).toThrow();
    expect(() => meetingEventSchema.parse({ ...ok, lane: 'x' })).toThrow();
  });
});
