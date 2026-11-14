import { randomUUID } from 'node:crypto';
import type { MeetingEvent } from '@ia/shared';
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

/** Answer event; its `at` defaults to T0 (a latency sample takes the event's `at`). */
export const answer = (
  meetingId: string,
  a: { model: string; request: number; modelFirst: number; outcome: 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed'; at?: number },
): MeetingEvent => ({
  id: newId(), meetingId, at: a.at ?? T0.getTime(), type: 'answer', turnId: newId(), model: a.model, fallbackIndex: 0,
  text: 'ответ', outcome: a.outcome, marks: { request: a.request, modelFirst: a.modelFirst }, usage: null,
});
