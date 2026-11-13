import { CoreError, type Lane, type Snapshot, type Verdict } from '@ia/shared';
import type { EngineDeps } from './deps.js';
import { msg } from './messages.js';

export type EngineErrorCode = 'session_not_active' | 'limit' | 'access_denied' | 'bad_request';
export class EngineError extends Error {
  constructor(public code: EngineErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'EngineError';
  }
}

export interface UtteranceOut {
  id: string; meetingId: string; lane: Lane; text: string; confidence: number;
  startSec: number; endSec: number; verdict: Verdict | null; questionConfidence: number; autoTriggered: boolean;
}
export interface ImageIn { mime: 'image/jpeg' | 'image/png'; data: Buffer }
export interface AnswerReader extends AsyncIterable<string> { close(): void }
export interface LaneHandle { audio(pcm: Buffer): void; close(): void }

interface LaneRec { onEnd(err?: EngineError): void; ended: boolean }
interface MeetingRec {
  snapshot: Snapshot; userId: string; startedAt: number; autoAnswer: boolean; lanes: Set<LaneRec>;
}

export class MeetingEngine {
  private meetings = new Map<string, MeetingRec>();
  private byUser = new Map<string, string>();

  constructor(private deps: EngineDeps) {}

  async openMeeting(a: { userId: string; title: string; autoAnswer: boolean; resumeId?: string }):
    Promise<{ meetingId: string; startedAt: number }> {
    await this.closeActiveMeeting(a.userId);
    let snapshot: Snapshot;
    try {
      snapshot = await this.deps.core.openMeeting({ userId: a.userId, title: a.title });
    } catch (e) {
      if (e instanceof CoreError && e.code === 'access_denied') throw new EngineError('access_denied');
      throw e;
    }
    const rec: MeetingRec = { snapshot, userId: a.userId, startedAt: Date.now(), autoAnswer: a.autoAnswer, lanes: new Set() };
    this.meetings.set(snapshot.meetingId, rec);
    this.byUser.set(a.userId, snapshot.meetingId);
    return { meetingId: snapshot.meetingId, startedAt: rec.startedAt };
  }

  async closeActiveMeeting(userId: string): Promise<void> {
    const id = this.byUser.get(userId);
    if (!id) return;
    const rec = this.meetings.get(id);
    this.byUser.delete(userId);
    this.meetings.delete(id);
    if (rec) this.endLanes(rec);
    try {
      await this.deps.core.closeMeeting(id, 'user');
    } catch (e) {
      this.deps.log.warn({ meetingId: id, err: (e as Error).message }, 'closing meeting in core failed');
    }
  }

  async setAutoAnswer(a: { meetingId: string; userId: string; on: boolean }): Promise<void> {
    this.get(a.meetingId, a.userId).autoAnswer = a.on;
  }

  async attachLane(a: {
    meetingId: string; userId: string; lane: Lane;
    onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void;
  }): Promise<LaneHandle> {
    const rec = this.get(a.meetingId, a.userId);
    const lane: LaneRec = { onEnd: a.onEnd, ended: false };
    rec.lanes.add(lane);
    return {
      audio() { /* discarded until the lane is implemented */ },
      close() { rec.lanes.delete(lane); },
    };
  }

  async ask(a: { meetingId: string; userId: string; text: string; images: ImageIn[] }): Promise<AnswerReader> {
    const rec = this.get(a.meetingId, a.userId);
    const text = msg(rec.snapshot.language, 'no_question');
    return {
      async *[Symbol.asyncIterator]() { yield text; },
      close() { /* nothing to release */ },
    };
  }

  activeMeetings(): { meetingId: string; userId: string; startedAt: number }[] {
    return [...this.meetings.entries()].map(([meetingId, m]) => ({ meetingId, userId: m.userId, startedAt: m.startedAt }));
  }

  async shutdown(): Promise<void> {
    for (const userId of [...this.byUser.keys()]) await this.closeActiveMeeting(userId);
  }

  private get(meetingId: string, userId: string): MeetingRec {
    const rec = this.meetings.get(meetingId);
    if (!rec || rec.userId !== userId) throw new EngineError('session_not_active');
    return rec;
  }

  private endLanes(rec: MeetingRec): void {
    for (const lane of rec.lanes) {
      if (lane.ended) continue;
      lane.ended = true;
      try { lane.onEnd(new EngineError('session_not_active')); } catch { /* a broken sink must not stop the close */ }
    }
    rec.lanes.clear();
  }
}
