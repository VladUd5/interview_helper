import { randomUUID } from 'node:crypto';
import type { AnswerMarks, MeetingEvent } from '@ia/shared';
import type { Db } from '../../src/db.js';

export const newId = (): string => randomUUID();
/** Base time of meeting tests. */
export const T0 = new Date('2026-01-01T10:00:00Z');

export async function row(db: Db, meetingId: string): Promise<Record<string, unknown>> {
  return (await db.query('select * from meetings where id = $1', [meetingId])).rows[0];
}

/** Utterance; `at` is used as the event ordering key. */
export const utter = (meetingId: string, at: number, text: string): MeetingEvent => ({
  id: newId(), meetingId, at, type: 'utterance', lane: 'them', text, confidence: 0.9, startSec: 0, endSec: 1, verdict: null,
});

export const alive = (meetingId: string, at: number): MeetingEvent => ({
  id: newId(), meetingId, at, type: 'service', kind: 'alive', data: {},
});

/** Answer event; its `at` defaults to T0 (a latency sample takes the event's `at`). Marks come from `marks`, else from `request`/`modelFirst`. */
export const answer = (
  meetingId: string,
  a: {
    model: string; outcome: 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed'; at?: number; id?: number;
    request?: number; modelFirst?: number; marks?: AnswerMarks; fallbackIndex?: number;
  },
): MeetingEvent => ({
  id: newId(), meetingId, at: a.at ?? T0.getTime(), type: 'answer', turnId: newId(), model: a.model, fallbackIndex: a.fallbackIndex ?? 0,
  text: 'ответ', outcome: a.outcome, usage: null,
  marks: a.marks ?? { request: a.request, modelFirst: a.modelFirst },
});

export const request = (meetingId: string, kind: 'auto' | 'ask' | 'text', at = T0.getTime()): MeetingEvent => ({
  id: newId(), meetingId, at, type: 'request', turnId: newId(), kind, text: 'вопрос', fileKeys: [],
});

export const service = (meetingId: string, kind: 'prep_cancelled' | 'alive', at = T0.getTime(), data: Record<string, string | number | boolean> = {}): MeetingEvent => ({
  id: newId(), meetingId, at, type: 'service', kind, data,
});
