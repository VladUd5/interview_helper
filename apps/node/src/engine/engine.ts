import { CoreError, type Lane, type MeetingEvent, type Snapshot, type Verdict } from '@ia/shared';
import type { EngineDeps } from './deps.js';
import { autoAnswerFrom } from './history.js';
import { Meeting } from './meeting.js';

export type EngineErrorCode = 'session_not_active' | 'limit' | 'access_denied' | 'bad_request' | 'restarting';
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

interface MeetingRec {
  meeting: Meeting; snapshot: Snapshot; userId: string; startedAt: number;
  readers: Set<AnswerReader>; timers: Set<NodeJS.Timeout>; noStream: NodeJS.Timeout | null;
}
type CloseReason = 'user' | 'node';

export class MeetingEngine {
  private meetings = new Map<string, MeetingRec>();
  private byUser = new Map<string, string>();
  private resuming = new Map<string, Promise<{ snapshot: Snapshot; events: MeetingEvent[] }>>();
  private stopped = false;

  constructor(private deps: EngineDeps) {}

  async openMeeting(a: { userId: string; title: string; autoAnswer: boolean; resumeId?: string }):
    Promise<{ meetingId: string; startedAt: number }> {
    this.checkRunning();
    if (a.resumeId) {
      const rec = await this.resume(a.resumeId, a.userId);
      return { meetingId: rec.snapshot.meetingId, startedAt: rec.startedAt };
    }
    await this.closeActiveMeeting(a.userId);
    if (this.meetings.size >= this.deps.config.maxMeetings) {
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    let snapshot: Snapshot;
    try {
      snapshot = await this.deps.core.openMeeting({ userId: a.userId, title: a.title });
    } catch (e) {
      if (e instanceof CoreError && e.code === 'access_denied') throw new EngineError('access_denied');
      throw e;
    }
    // a concurrent open of the same user may have registered a meeting while the core was answering
    while (this.byUser.has(a.userId)) await this.closeActiveMeeting(a.userId);
    if (this.meetings.size >= this.deps.config.maxMeetings) {
      try { await this.deps.core.closeMeeting(snapshot.meetingId, 'node'); } catch { /* nothing registered yet */ }
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    const rec = this.register(snapshot, a.autoAnswer);
    this.service(snapshot.meetingId, 'meeting_open', { autoAnswer: a.autoAnswer });
    this.deps.log.info({ meetingId: snapshot.meetingId, userId: a.userId }, 'meeting opened');
    return { meetingId: snapshot.meetingId, startedAt: rec.startedAt };
  }

  async closeActiveMeeting(userId: string): Promise<void> {
    const id = this.byUser.get(userId);
    if (id) await this.closeById(id, 'user');
  }

  async setAutoAnswer(a: { meetingId: string; userId: string; on: boolean }): Promise<void> {
    this.checkRunning();
    const rec = await this.resume(a.meetingId, a.userId);
    rec.meeting.setAutoAnswer(a.on);
    this.service(a.meetingId, 'auto_answer', { on: a.on });
  }

  async attachLane(a: {
    meetingId: string; userId: string; lane: Lane;
    onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void;
  }): Promise<LaneHandle> {
    this.checkRunning();
    const rec = await this.resume(a.meetingId, a.userId);
    let ended = false;
    const detached = (reason: string): void => {
      if (ended) return;
      ended = true;
      this.deps.log.info({ meetingId: a.meetingId, userId: a.userId, lane: a.lane, reason }, 'lane detached');
    };
    const handle = rec.meeting.attachLane(a.lane, a.onUtterance, (err) => {
      detached(err?.code ?? 'replaced');
      a.onEnd(err);
    });
    this.deps.log.info({ meetingId: a.meetingId, userId: a.userId, lane: a.lane }, 'lane attached');
    this.armNoStream(rec);
    return {
      audio: (pcm) => handle.audio(pcm),
      close: () => {
        handle.close();
        detached('closed');
        this.armNoStream(rec);
      },
    };
  }

  async ask(a: { meetingId: string; userId: string; text: string; images: ImageIn[] }): Promise<AnswerReader> {
    this.checkRunning();
    const rec = await this.resume(a.meetingId, a.userId);
    const inner = rec.meeting.ask(a.text, a.images);
    // the engine keeps a reader only while it is being read: a finished or closed one leaves the set
    const reader: AnswerReader = {
      async *[Symbol.asyncIterator]() {
        try { yield* inner; } finally { rec.readers.delete(reader); }
      },
      close: () => { rec.readers.delete(reader); inner.close(); },
    };
    rec.readers.add(reader);
    return reader;
  }

  activeMeetings(): { meetingId: string; userId: string; startedAt: number }[] {
    return [...this.meetings.entries()].map(([meetingId, m]) => ({ meetingId, userId: m.userId, startedAt: m.startedAt }));
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    // meetings stay open in the core: after a restart the node resumes them from there
    for (const [id, rec] of [...this.meetings]) {
      this.release(id, rec, new EngineError('restarting', 'Server is restarting'));
      this.deps.log.info({ meetingId: id, userId: rec.userId, reason: 'restarting' }, 'meeting released');
    }
  }

  private checkRunning(): void {
    if (this.stopped) throw new EngineError('restarting', 'Server is restarting');
  }

  /** The meeting in memory, or one restored from the core; concurrent calls for one meeting share one core call. */
  private async resume(meetingId: string, userId: string): Promise<MeetingRec> {
    if (this.meetings.has(meetingId)) return this.get(meetingId, userId);
    this.checkRunning();
    let pending = this.resuming.get(meetingId);
    if (!pending) {
      pending = this.fromCore(meetingId).finally(() => this.resuming.delete(meetingId));
      this.resuming.set(meetingId, pending);
    }
    const { snapshot, events } = await pending;
    this.checkRunning();
    if (snapshot.userId !== userId) throw new EngineError('session_not_active');
    const other = this.byUser.get(userId);
    if (!this.meetings.has(meetingId) && this.meetings.size - (other && other !== meetingId ? 1 : 0) >= this.deps.config.maxMeetings) {
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    while (this.byUser.has(userId) && this.byUser.get(userId) !== meetingId) await this.closeActiveMeeting(userId);
    this.checkRunning();
    // another caller of the same meeting may have registered it while this one waited
    if (this.meetings.has(meetingId)) return this.get(meetingId, userId);
    const rec = this.register(snapshot, autoAnswerFrom(events), events);
    this.service(meetingId, 'lane_reconnect', { reason: 'node_restart' });
    this.deps.log.info({ meetingId, userId }, 'meeting restored');
    return rec;
  }

  private async fromCore(meetingId: string): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }> {
    try {
      return await this.deps.core.resumeMeeting(meetingId);
    } catch (e) {
      if (e instanceof CoreError && e.code === 'not_resumable') throw new EngineError('session_not_active');
      throw e;
    }
  }

  private register(snapshot: Snapshot, autoAnswer: boolean, history?: MeetingEvent[]): MeetingRec {
    const meeting = new Meeting({ snapshot, autoAnswer, deps: this.deps, history });
    const rec: MeetingRec = {
      meeting, snapshot, userId: snapshot.userId, startedAt: meeting.startedAt, readers: new Set(), timers: new Set(), noStream: null,
    };
    const id = snapshot.meetingId;
    this.meetings.set(id, rec);
    this.byUser.set(rec.userId, id);
    const cfg = this.deps.config;
    rec.timers.add(setInterval(() => this.service(id, 'alive', {}), cfg.aliveMs));
    rec.timers.add(setTimeout(() => void this.closeById(id, 'node'), cfg.maxMeetingMs));
    this.armNoStream(rec);
    return rec;
  }

  private get(meetingId: string, userId: string): MeetingRec {
    const rec = this.meetings.get(meetingId);
    if (!rec || rec.userId !== userId) throw new EngineError('session_not_active');
    return rec;
  }

  /** The no-stream timer runs only while the meeting has no lane stream. */
  private armNoStream(rec: MeetingRec): void {
    if (rec.noStream) { clearTimeout(rec.noStream); rec.timers.delete(rec.noStream); rec.noStream = null; }
    if (rec.meeting.streamCount() > 0 || !this.meetings.has(rec.snapshot.meetingId)) return;
    rec.noStream = setTimeout(() => void this.closeById(rec.snapshot.meetingId, 'node'), this.deps.config.noStreamCloseMs);
    rec.timers.add(rec.noStream);
  }

  private async closeById(id: string, reason: CloseReason): Promise<void> {
    const rec = this.meetings.get(id);
    if (!rec) return;
    this.release(id, rec, new EngineError('session_not_active', 'Session is not active'));
    this.service(id, 'meeting_close', { reason });
    this.deps.log.info({ meetingId: id, userId: rec.userId, reason }, 'meeting closed');
    try {
      await this.deps.core.closeMeeting(id, reason);
    } catch (e) {
      this.deps.log.warn({ meetingId: id, err: (e as Error).message }, 'closing meeting in core failed');
    }
  }

  private service(meetingId: string, kind: 'meeting_open' | 'meeting_close' | 'alive' | 'auto_answer' | 'lane_reconnect',
    data: Record<string, string | boolean>): void {
    this.deps.sink.push({ type: 'service', kind, data, meetingId });
  }

  /** Drops the meeting, stops its timers, ends the lanes with `err` and closes the answer readers. */
  private release(id: string, rec: MeetingRec, err: EngineError): void {
    this.meetings.delete(id);
    if (this.byUser.get(rec.userId) === id) this.byUser.delete(rec.userId);
    for (const t of rec.timers) { clearTimeout(t); clearInterval(t); }
    rec.timers.clear();
    rec.meeting.close(err);
    for (const r of [...rec.readers]) { try { r.close(); } catch { /* already closed */ } }
    rec.readers.clear();
  }
}
