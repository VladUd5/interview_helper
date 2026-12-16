import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CoreError, type Lane, type MeetingEvent, type Snapshot, type Verdict, type ActiveSession, type EndSessionInput, type SessionMeetingRef, type StartSessionInput, type ResumeSessionInput } from '@ia/shared';
import type { EngineDeps, RuntimeAccount, SessionMeter } from './deps.js';
import { autoAnswerFrom } from './history.js';
import { Meeting, type DesktopTurn } from './meeting.js';
import { RUNTIME_DRAIN_MS, RUNTIME_LEASE_MS, RUNTIME_RENEW_MS, SessionJournal, type EventReader, type SessionCommand, type SessionScope } from './session.js';

export type EngineErrorCode = 'session_not_active' | 'limit' | 'access_denied' | 'access_unavailable' | 'bad_request' | 'restarting' | 'unsupported' | 'upgrade_required';
export class EngineError extends Error {
  constructor(public code: EngineErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'EngineError';
  }
}

export interface UtteranceOut {
  id: string; meetingId: string; lane: Lane; text: string; confidence: number | null;
  startSec: number; endSec: number; verdict: Verdict | null; questionConfidence: number; autoTriggered: boolean;
}
export interface ImageIn { mime: 'image/jpeg' | 'image/png'; data: Buffer }
export interface AnswerChunkMetadata { section: 'short' | 'detail'; partIndex?: number; sectionOutcome?: 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed' }
export interface AnswerReader extends AsyncIterable<string> { readonly turnId?: string; readonly currentChunk?: AnswerChunkMetadata; close(error?: EngineError): void; checkActive?(): void }
/** Optional delivery bound; `structured: true` enables native sectioned streaming semantics. */
export interface AnswerReaderOptions { maxBufferedBytes: number; onOverflow(): void; onInterrupted?(): void; isCancelled?(): boolean; onClose?(error: EngineError): void; structured?: boolean }
export interface LaneHandle { audio(pcm: Buffer): void; close(): void; checkActive?(): void }

interface MeetingRec {
  meeting: Meeting; snapshot: Snapshot; userId: string; startedAt: number;
  meter?: SessionMeter; sessionEpoch?: number; session?: SessionJournal; autoLeaseTimer?: NodeJS.Timeout;
  runtime?: { until: RuntimeDeadline; activationExpiresAt: number; abort: AbortController; timer?: NodeJS.Timeout };
  accounts: Map<RuntimeAccount, () => void>;
  readers: Set<AnswerReader>; timers: Set<NodeJS.Timeout>; noStream: NodeJS.Timeout | null;
}
interface RuntimeDeadline { mono: number; wall: number }
interface DesktopRegistration { epoch: number; startedAt: number; until: RuntimeDeadline; activationExpiresAt: number }
type CloseReason = 'user' | 'node';

export class MeetingEngine {
  private meetings = new Map<string, MeetingRec>();
  private byUser = new Map<string, string>();
  private resuming = new Map<string, Promise<{ snapshot: Snapshot; events: MeetingEvent[] }>>();
  private stopped = false;
  private readonly runtimeId = crypto.randomUUID();
  private readonly sessionCommands = new Map<string, Promise<unknown>>();
  private readonly retiredEpochs = new Map<string, { epoch: number; expiresAt: number }>();
  private readonly shutdownSignal = new AbortController();

  constructor(private deps: EngineDeps) {}

  private rejectUnscoped(): void {
    if (this.deps.runtimeUsage) throw new EngineError('upgrade_required');
  }

  async openMeeting(a: { userId: string; title: string; autoAnswer: boolean; resumeId?: string }):
    Promise<{ meetingId: string; startedAt: number }> {
    this.rejectUnscoped();
    this.checkRunning();
    if (a.resumeId) {
      const rec = await this.resume(a.resumeId, a.userId);
      return { meetingId: rec.snapshot.meetingId, startedAt: rec.startedAt };
    }
    await this.closeActiveMeeting(a.userId);
    if (this.meetings.size >= this.deps.config.maxMeetings) {
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    if (!this.hasSpeechCapacityFor()) {
      throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи: требуется два независимых канала (me и them)');
    }
    let snapshot: Snapshot;
    try {
      snapshot = await this.deps.core.openMeeting({ userId: a.userId, title: a.title });
    } catch (e) {
      if (e instanceof CoreError && e.code === 'access_denied') throw new EngineError('access_denied');
      throw e;
    }
    if (!this.acceptsSpeech(snapshot)) {
      await this.deps.core.closeMeeting(snapshot.meetingId, 'node').catch(() => {});
      throw new EngineError('restarting', 'Распознавание речи недоступно для выбранного профиля');
    }
    // a concurrent open of the same user may have registered a meeting while the core was answering
    while (this.byUser.has(a.userId)) await this.closeActiveMeeting(a.userId);
    if (this.meetings.size >= this.deps.config.maxMeetings || !this.hasSpeechCapacityFor()) {
      try { await this.deps.core.closeMeeting(snapshot.meetingId, 'node'); } catch { /* nothing registered yet */ }
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    let rec: MeetingRec;
    try {
      rec = await this.register(snapshot, a.autoAnswer);
    } catch (error) {
      await this.deps.core.closeMeeting(snapshot.meetingId, 'node').catch(() => {});
      throw error;
    }
    this.service(snapshot.meetingId, 'meeting_open', { autoAnswer: a.autoAnswer });
    this.deps.log.info({ meetingId: snapshot.meetingId, userId: a.userId }, 'meeting opened');
    return { meetingId: snapshot.meetingId, startedAt: rec.startedAt };
  }

  /** New lifecycle is intentionally separate from legacy open/resume semantics. */
  async getActiveSession(userId: string): Promise<ActiveSession> {
    const { current } = await this.readSessionAuthority(userId, this.shutdownSignal.signal);
    if (current.meeting) current.meeting = this.sessionAvailability(current.meeting, userId);
    return current;
  }

  private async readSessionAuthority(userId: string, signal: AbortSignal): Promise<{ current: ActiveSession; until: RuntimeDeadline }> {
    this.checkRunning();
    if (!this.deps.core.getActiveSession) throw new EngineError('unsupported');
    // Anchor to request start, not receipt: a delayed pre-CAS read cannot grant extra time.
    const until = { mono: performance.now() + RUNTIME_LEASE_MS, wall: Date.now() + RUNTIME_LEASE_MS };
    const current = await this.deps.core.getActiveSession(userId, signal);
    this.checkRunning();
    return { current, until };
  }

  async startSession(a: Omit<StartSessionInput, 'runtimeId'>): Promise<SessionMeetingRef> {
    return this.sessionCommand(a.userId, async () => {
      this.checkRunning();
      if (!this.deps.core.startSession || !this.deps.core.getActiveSession) throw new EngineError('unsupported');
      const local = this.byUser.get(a.userId);
      const replacingLocal = local && local === a.replaceExpectedId ? local : undefined;
      if (this.meetings.size - (replacingLocal ? 1 : 0) >= this.deps.config.maxMeetings) {
        // A replay may already be registered even at capacity; core's durable op record resolves it safely.
        if (!local || !this.meetings.get(local)?.sessionEpoch) throw new EngineError('limit');
      }
      if (!this.hasSpeechCapacityFor(replacingLocal) && (!local || !this.meetings.get(local)?.sessionEpoch)) {
        throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи: требуется два независимых канала (me и them)');
      }
      const result = await this.deps.core.startSession({ ...a, runtimeId: this.runtimeId });
      this.checkRunning();
      if (a.replaceExpectedId && result.runtimeId === this.runtimeId && !this.meetings.has(result.meeting.meetingId)) await this.drainRuntime();
      const { current, until } = await this.readSessionAuthority(a.userId, this.shutdownSignal.signal);
      if (current.meeting?.state !== 'active' || current.meeting.meetingId !== result.meeting.meetingId
        || current.meeting.epoch !== result.meeting.epoch) {
        return { ...result.meeting, state: 'closed', canContinue: false, canResume: false };
      }
      // A committed start is not a lease to resume on another node/restart with the old epoch.
      if (result.runtimeId !== this.runtimeId) return { ...current.meeting, canContinue: false };
      const existing = this.meetings.get(result.meeting.meetingId);
      if (existing) return this.sessionAvailability(current.meeting, a.userId);
      if (!this.acceptsSpeech(result.snapshot)) return { ...current.meeting, canContinue: false };
      const desktop = await this.desktopRegistration(result.meeting, a.userId, until);
      if (!desktop) return { ...current.meeting, canContinue: false };
      const previousId = this.byUser.get(a.userId);
      if (previousId) {
        if (previousId !== a.replaceExpectedId) return { ...current.meeting, canContinue: false };
        const previous = this.meetings.get(previousId);
        if (previous) {
          this.release(previousId, previous, new EngineError('session_not_active'));
          this.service(previousId, 'meeting_close', { reason: 'user' }, previous.sessionEpoch);
        }
      }
      if (this.meetings.size >= this.deps.config.maxMeetings) return { ...current.meeting, canContinue: false };
      await this.register(result.snapshot, false, undefined, desktop);
      this.service(result.meeting.meetingId, 'meeting_open', { autoAnswer: false });
      return this.sessionAvailability(current.meeting, a.userId);
    });
  }

  async endSession(a: EndSessionInput): Promise<SessionMeetingRef> {
    return this.sessionCommand(a.userId, async () => {
      this.checkRunning();
      if (!this.deps.core.endSession) throw new EngineError('unsupported');
      // Commit first: if the core is unavailable, do not pretend the session was durably closed.
      const result = await this.deps.core.endSession(a);
      const rec = this.meetings.get(a.meetingId);
      if (rec?.userId === a.userId && rec.sessionEpoch === a.expectedEpoch) {
        this.release(a.meetingId, rec, new EngineError('session_not_active'));
        this.service(a.meetingId, 'meeting_close', { reason: 'user' }, rec.sessionEpoch);
      }
      return { ...result, canContinue: false, canResume: false };
    });
  }

  /** Explicit ownership transfer, separate from legacy resume and from transport reconnection. */
  async resumeSession(a: Omit<ResumeSessionInput, 'runtimeId'>): Promise<SessionMeetingRef> {
    return this.sessionCommand(a.userId, async () => {
      this.checkRunning();
      if (!this.deps.core.resumeSession || !this.deps.core.getActiveSession) throw new EngineError('unsupported');
      const localId = this.byUser.get(a.userId);
      // Do not claim an epoch we cannot host. The core still decides whether the requested ID is active.
      if (this.meetings.size - (localId === a.meetingId ? 1 : 0) >= this.deps.config.maxMeetings) throw new EngineError('limit');
      if (!this.hasSpeechCapacityFor(localId === a.meetingId ? localId : undefined)) {
        throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи: требуется два независимых канала (me и them)');
      }
      const result = await this.deps.core.resumeSession({ ...a, runtimeId: this.runtimeId });
      this.checkRunning();
      const existing = this.meetings.get(a.meetingId);
      if (result.runtimeId === this.runtimeId && existing?.sessionEpoch !== result.meeting.epoch) {
        if (existing?.userId === a.userId && existing.sessionEpoch === a.expectedEpoch) {
          this.release(a.meetingId, existing, new EngineError('session_not_active'));
        }
        // Core has fenced durable writes. Do not serve the successor while a pre-CAS lease could still be valid.
        await this.drainRuntime();
      }
      const { current, until } = await this.readSessionAuthority(a.userId, this.shutdownSignal.signal);
      if (current.meeting?.state !== 'active' || current.meeting.meetingId !== result.meeting.meetingId
        || current.meeting.epoch !== result.meeting.epoch) {
        return { ...result.meeting, canContinue: false, canResume: false,
          state: current.meeting?.meetingId === result.meeting.meetingId ? current.meeting.state : 'closed' };
      }
      // A durable receipt can come from a previous process; it never grants this process that old epoch.
      if (result.runtimeId !== this.runtimeId) return this.sessionAvailability(current.meeting, a.userId);
      const registered = this.meetings.get(result.meeting.meetingId);
      if (registered?.userId === a.userId && registered.sessionEpoch === result.meeting.epoch) {
        return this.sessionAvailability(current.meeting, a.userId);
      }
      if (!this.acceptsSpeech(result.snapshot)) return { ...current.meeting, canContinue: false };
      const desktop = await this.desktopRegistration(result.meeting, a.userId, until);
      if (!desktop) return { ...current.meeting, canContinue: false };
      const previousId = this.byUser.get(a.userId);
      if (previousId) {
        // A concurrent legacy start may have registered another ID after the core status read.
        // This operation has no authority to tear down that other meeting's live channels.
        if (previousId !== a.meetingId) return { ...current.meeting, canContinue: false };
        const previous = this.meetings.get(previousId);
        // Release locally only: closing the stale runtime must never close the claimed epoch in core.
        if (previous) this.release(previousId, previous, new EngineError('session_not_active'));
      }
      if (this.meetings.size >= this.deps.config.maxMeetings) return { ...current.meeting, canContinue: false };
      const rec = await this.register(result.snapshot, false, result.events, desktop);
      rec.session!.publish({ kind: 'gap' });
      this.service(result.meeting.meetingId, 'lane_reconnect', { reason: 'session_resume' });
      return this.sessionAvailability(current.meeting, a.userId);
    });
  }

  private async drainRuntime(): Promise<void> {
    await delay(RUNTIME_DRAIN_MS, undefined, { signal: this.shutdownSignal.signal }).catch((error: unknown) => {
      this.checkRunning();
      throw error;
    });
    this.checkRunning();
  }

  private async desktopRegistration(ref: SessionMeetingRef, userId: string, until: RuntimeDeadline): Promise<DesktopRegistration | undefined> {
    this.pruneRetiredEpochs();
    if ((this.retiredEpochs.get(ref.meetingId)?.epoch ?? 0) >= ref.epoch) return undefined;
    if (!this.deps.core.verifySessionCommandLease) throw new EngineError('unsupported');
    const activationExpiresAt = await this.deps.core.verifySessionCommandLease({
      userId, meetingId: ref.meetingId, epoch: ref.epoch, commandLease: ref.commandLease,
    }).catch((error: unknown) => {
      if (error instanceof CoreError && error.code === 'not_resumable') return 0;
      throw error;
    });
    this.checkRunning();
    if (activationExpiresAt <= Date.now() || !this.runtimeValid({ until })) return undefined;
    return { epoch: ref.epoch, startedAt: ref.startedAtUnixMs, until, activationExpiresAt };
  }

  private pruneRetiredEpochs(): void {
    const now = Date.now();
    for (const [id, retired] of this.retiredEpochs) {
      if (retired.expiresAt <= now) this.retiredEpochs.delete(id);
    }
  }

  private sessionAvailability(ref: SessionMeetingRef, userId: string): SessionMeetingRef {
    const rec = this.meetings.get(ref.meetingId);
    const canContinue = ref.state === 'active' && rec?.userId === userId && rec.sessionEpoch === ref.epoch && this.runtimeValid(rec.runtime);
    const pinned = canContinue ? rec.snapshot.models : undefined;
    return { ...ref, canContinue,
      ...(pinned ? { speechModel: pinned.speech.key, textModel: pinned.text.primary.key, visionModel: pinned.vision.primary.key } : {}),
      canResume: ref.state === 'active' && ref.canResume && Boolean(this.deps.core.resumeSession) && !canContinue };
  }

  private sessionCommand<T>(userId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.sessionCommands.get(userId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(run);
    this.sessionCommands.set(userId, pending);
    void pending.finally(() => { if (this.sessionCommands.get(userId) === pending) this.sessionCommands.delete(userId); }).catch(() => undefined);
    return pending;
  }

  /** A legacy client may replace/close this record in the core. Never generate against stale metadata. */
  private async validateSession(rec: MeetingRec): Promise<void> {
    const runtime = rec.runtime;
    if (!runtime) return;
    this.checkRuntime(rec);
    let current: ActiveSession;
    let until: RuntimeDeadline;
    try {
      const authority = () => this.readSessionAuthority(rec.userId, runtime.abort.signal);
      ({ current, until } = await (rec.meter ? rec.meter.run(authority) : authority()));
    } catch (error) {
      if (error instanceof CoreError && (error.code === 'access_denied' || error.code === 'not_allowed')) {
        this.release(rec.snapshot.meetingId, rec, new EngineError('access_denied'));
      }
      throw error;
    }
    if (current.meeting?.state !== 'active' || current.meeting.meetingId !== rec.snapshot.meetingId
      || current.meeting.epoch !== rec.sessionEpoch) {
      this.release(rec.snapshot.meetingId, rec, new EngineError('session_not_active'));
      throw new EngineError('session_not_active');
    }
    this.checkRuntime(rec);
    if (until.mono > runtime.until.mono && this.runtimeValid({ until })) {
      runtime.until = until;
      this.armRuntimeExpiry(rec);
    }
  }

  private runtimeValid(runtime?: { until: RuntimeDeadline }): boolean {
    return Boolean(runtime && performance.now() < runtime.until.mono && Date.now() < runtime.until.wall);
  }

  private checkRuntime(rec: MeetingRec): void {
    this.checkAccounts(rec);
    const id = rec.snapshot.meetingId;
    if (this.meetings.get(id) !== rec || !this.runtimeValid(rec.runtime)) {
      const error = new EngineError('session_not_active');
      this.release(id, rec, error);
      throw error;
    }
  }

  private accountError(error: CoreError): EngineError {
    return new EngineError(error.code === 'unavailable' ? 'access_unavailable' : 'access_denied');
  }

  private checkAccounts(rec: MeetingRec): void {
    for (const account of rec.accounts.keys()) {
      const failure = account.failure;
      if (!failure) continue;
      const error = this.accountError(failure);
      this.release(rec.snapshot.meetingId, rec, error);
      throw error;
    }
  }

  private bindAccount(rec: MeetingRec, account = this.deps.currentAccount?.()): void {
    this.checkAccounts(rec);
    if (!account || rec.accounts.has(account)) return;
    if (account.userId !== rec.userId) throw new EngineError('access_denied');
    rec.accounts.set(account, account.watch(failure => this.release(rec.snapshot.meetingId, rec, this.accountError(failure))));
  }

  private armRuntimeExpiry(rec: MeetingRec): void {
    const runtime = rec.runtime!;
    clearTimeout(runtime.timer);
    const ms = Math.min(runtime.until.mono - performance.now(), runtime.until.wall - Date.now());
    runtime.timer = setTimeout(() => {
      if (this.runtimeValid(runtime)) this.armRuntimeExpiry(rec);
      else this.release(rec.snapshot.meetingId, rec, new EngineError('session_not_active'));
    }, Math.max(1, Math.ceil(ms)));
  }

  async askSessionLast(a: SessionCommand & { expectedQuestionId: string; reader: AnswerReaderOptions }): Promise<{
    turnId: string; sourceQuestionId: string; reader: AnswerReader;
  }> {
    this.requireSessionRuntime(a);
    return this.sessionCommand(a.userId, async () => {
      const { rec } = await this.authorizeSession(a);
      if (a.reader.isCancelled?.()) throw new EngineError('bad_request');
      const digest = this.sessionDigest('last', a, a.expectedQuestionId);
      const turn = rec.session!.command<DesktopTurn>(a.opId, digest, () => rec.meeting.askDesktopLast(a.expectedQuestionId));
      return { turnId: turn.turnId, sourceQuestionId: turn.sourceQuestionId, reader: this.sessionReader(rec, turn.attach(a.reader), a.reader) };
    });
  }

  async askSessionText(a: SessionCommand & { text: string; reader: AnswerReaderOptions }): Promise<{
    turnId: string; sourceQuestionId: string; reader: AnswerReader;
  }> {
    this.requireSessionRuntime(a);
    return this.sessionCommand(a.userId, async () => {
      const { rec } = await this.authorizeSession(a);
      if (a.reader.isCancelled?.()) throw new EngineError('bad_request');
      const turn = rec.session!.command<DesktopTurn>(a.opId, this.sessionDigest('text', a, a.text),
        () => rec.meeting.askDesktopText(a.text));
      return { turnId: turn.turnId, sourceQuestionId: turn.sourceQuestionId, reader: this.sessionReader(rec, turn.attach(a.reader), a.reader) };
    });
  }

  async askSessionImage(a: SessionCommand & { text: string; image: ImageIn; previewExpiresAtUnixMs: number; reader: AnswerReaderOptions }): Promise<{
    turnId: string; sourceQuestionId: string; reader: AnswerReader;
  }> {
    this.requireSessionRuntime(a);
    return this.sessionCommand(a.userId, async () => {
      const { rec } = await this.authorizeSession(a);
      if (a.reader.isCancelled?.() || a.previewExpiresAtUnixMs <= Date.now()
        || a.previewExpiresAtUnixMs > Date.now() + 120_000) throw new EngineError('bad_request');
      const digest = this.sessionDigest('image', a, [a.previewExpiresAtUnixMs, a.text, a.image.mime, createHash('sha256').update(a.image.data).digest('hex')]);
      const turn = rec.session!.command<DesktopTurn>(a.opId, digest, () => rec.meeting.askDesktopImage(a.text, a.image));
      return { turnId: turn.turnId, sourceQuestionId: turn.sourceQuestionId, reader: this.sessionReader(rec, turn.attach(a.reader), a.reader) };
    });
  }

  async setSessionAutoAnswer(a: SessionCommand & { enabled: boolean }): Promise<{ enabled: boolean }> {
    this.requireSessionRuntime(a);
    return this.sessionCommand(a.userId, async () => {
      const { rec, expiresAt } = await this.authorizeSession(a);
      return rec.session!.command(a.opId, this.sessionDigest('auto', a, a.enabled), () => {
        if (a.enabled && !rec.session!.watching) throw new CoreError('not_resumable');
        if (rec.autoLeaseTimer) { clearTimeout(rec.autoLeaseTimer); rec.timers.delete(rec.autoLeaseTimer); rec.autoLeaseTimer = undefined; }
        rec.meeting.setDesktopAutoAnswer(a.enabled);
        this.service(a.meetingId, 'auto_answer', { on: a.enabled });
        if (a.enabled) {
          rec.autoLeaseTimer = setTimeout(() => {
            if (rec.autoLeaseTimer) rec.timers.delete(rec.autoLeaseTimer);
            rec.autoLeaseTimer = undefined;
            if (this.meetings.get(a.meetingId) === rec) {
              rec.meeting.setDesktopAutoAnswer(false);
              this.service(a.meetingId, 'auto_answer', { on: false });
            }
          }, Math.max(1, expiresAt - Date.now()));
          rec.timers.add(rec.autoLeaseTimer);
        }
        return { enabled: a.enabled };
      });
    });
  }

  async watchSession(a: SessionScope & { afterSeq: number; onClose?(error: EngineError): void }): Promise<EventReader> {
    const { rec, expiresAt } = await this.authorizeSession(a);
    const reader = rec.session!.watch(a.afterSeq, expiresAt - Date.now(), a.onClose);
    const question = rec.meeting.lastDesktopQuestion;
    if (question) rec.session!.publish({ kind: 'questionState', questionId: question.id, questionText: question.text });
    // An initial sequenced event proves that the watcher is registered before auto may be enabled.
    rec.session!.publish({ kind: 'autoChanged', enabled: rec.meeting.desktopAutoAnswer });
    const checkActive = () => this.checkRuntime(rec);
    return {
      close: reader.close,
      checkActive,
      async *[Symbol.asyncIterator]() {
        for await (const event of reader) { checkActive(); yield event; }
      },
    };
  }

  // Do not queue media commands for a successor that has not finished its handoff.
  private requireSessionRuntime(a: SessionScope): MeetingRec {
    this.checkRunning();
    const rec = this.get(a.meetingId, a.userId);
    if (!rec.session || rec.sessionEpoch !== a.expectedEpoch) throw new EngineError('session_not_active');
    this.checkRuntime(rec);
    return rec;
  }

  private async authorizeSession(a: SessionScope): Promise<{ rec: MeetingRec; expiresAt: number }> {
    const rec = this.requireSessionRuntime(a);
    if (!this.deps.core.verifySessionCommandLease) throw new EngineError('unsupported');
    try {
      await this.deps.core.verifySessionCommandLease({ userId: a.userId, meetingId: a.meetingId,
        epoch: a.expectedEpoch, commandLease: a.commandLease });
      await this.validateSession(rec);
      const expiresAt = await this.deps.core.verifySessionCommandLease({ userId: a.userId, meetingId: a.meetingId,
        epoch: a.expectedEpoch, commandLease: a.commandLease });
      this.checkRunning();
      this.checkRuntime(rec);
      this.bindAccount(rec);
      return { rec, expiresAt };
    } catch (error) {
      if (error instanceof CoreError && (error.code === 'access_denied' || error.code === 'not_allowed')) {
        this.release(rec.snapshot.meetingId, rec, new EngineError('access_denied'));
      }
      throw error;
    }
  }

  private sessionDigest(kind: string, a: SessionCommand, input: unknown): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(a.opId)) throw new EngineError('bad_request');
    return createHash('sha256').update(JSON.stringify([kind, a.commandLease, input])).digest('hex');
  }

  private sessionReader(rec: MeetingRec, inner: AnswerReader, options: AnswerReaderOptions): AnswerReader {
    const check = () => this.checkRuntime(rec);
    const reader: AnswerReader = {
      ...(inner.turnId === undefined ? {} : { turnId: inner.turnId }),
      get currentChunk() { return inner.currentChunk; },
      checkActive: check,
      async *[Symbol.asyncIterator]() {
        try { for await (const delta of inner) { check(); yield delta; } }
        finally { rec.readers.delete(reader); }
      },
      close: (error) => { rec.readers.delete(reader); inner.close(); if (error) options.onClose?.(error); },
    };
    rec.readers.add(reader);
    return reader;
  }

  async closeLegacyActiveMeeting(userId: string): Promise<void> {
    this.rejectUnscoped();
    await this.closeActiveMeeting(userId);
  }

  async closeActiveMeeting(userId: string): Promise<void> {
    const id = this.byUser.get(userId);
    if (id) await this.closeById(id, 'user');
  }

  /** Close only the owned active in-memory ID; never restore or select another meeting. */
  async closeMeeting(a: { meetingId: string; userId: string }): Promise<void> {
    this.rejectUnscoped();
    this.checkRunning();
    if (this.get(a.meetingId, a.userId).session) throw new CoreError('not_resumable');
    // No await between ownership validation and removal: a concurrent open cannot change the target.
    await this.closeById(a.meetingId, 'user');
  }

  async setAutoAnswer(a: { meetingId: string; userId: string; on: boolean }): Promise<void> {
    this.rejectUnscoped();
    this.checkRunning();
    const rec = await this.resume(a.meetingId, a.userId);
    if (rec.session) throw new CoreError('not_resumable');
    this.bindAccount(rec);
    rec.meeting.setAutoAnswer(a.on);
    this.service(a.meetingId, 'auto_answer', { on: a.on });
  }

  async attachLane(a: {
    meetingId: string; userId: string; lane: Lane; activeOnly?: boolean;
    sessionScope?: { expectedEpoch: number; commandLease: string }; isCancelled?(): boolean;
    onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void;
  }): Promise<LaneHandle> {
    this.checkRunning();
    if (!a.sessionScope) this.rejectUnscoped();
    const rec = a.sessionScope
      ? (await this.authorizeSession({ userId: a.userId, meetingId: a.meetingId, ...a.sessionScope })).rec
      : a.activeOnly ? this.get(a.meetingId, a.userId) : await this.resume(a.meetingId, a.userId);
    if (rec.session && !a.sessionScope) throw new CoreError('not_resumable');
    if (!a.sessionScope && rec.sessionEpoch !== undefined) await this.validateSession(rec);
    if (a.isCancelled?.()) throw new EngineError('session_not_active');
    this.bindAccount(rec);
    if (rec.meter) {
      await rec.meter.prepareAudio();
      this.checkRuntime(rec);
      if (a.isCancelled?.()) throw new EngineError('session_not_active');
    }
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
    const checkActive = rec.runtime ? () => this.checkRuntime(rec) : () => this.checkAccounts(rec);
    return {
      checkActive,
      audio: (pcm) => { checkActive?.(); this.deps.metrics?.chunkIn(); handle.audio(pcm); },
      close: () => {
        handle.close();
        detached('closed');
        this.armNoStream(rec);
      },
    };
  }

  async ask(a: { meetingId: string; userId: string; text: string; images: ImageIn[]; activeOnly?: boolean; reader?: AnswerReaderOptions }): Promise<AnswerReader> {
    this.rejectUnscoped();
    this.checkRunning();
    const rec = a.activeOnly ? this.get(a.meetingId, a.userId) : await this.resume(a.meetingId, a.userId);
    if (rec.session) throw new CoreError('not_resumable');
    if (rec.sessionEpoch !== undefined) await this.validateSession(rec);
    this.bindAccount(rec);
    const inner = rec.meeting.ask(a.text, a.images, a.reader);
    // the engine keeps a reader only while it is being read: a finished or closed one leaves the set
    const reader: AnswerReader = {
      ...(inner.turnId === undefined ? {} : { turnId: inner.turnId }),
      get currentChunk() { return inner.currentChunk; },
      checkActive: () => this.checkAccounts(rec),
      async *[Symbol.asyncIterator]() {
        try { yield* inner; } finally { rec.readers.delete(reader); }
      },
      close: (error) => { rec.readers.delete(reader); inner.close(); if (error) a.reader?.onClose?.(error); },
    };
    rec.readers.add(reader);
    return reader;
  }

  activeMeetings(): { meetingId: string; userId: string; startedAt: number }[] {
    return [...this.meetings.entries()].map(([meetingId, m]) => ({ meetingId, userId: m.userId, startedAt: m.startedAt }));
  }

  activeLanes(): number {
    return [...this.meetings.values()].reduce((total, rec) => total + rec.meeting.streamCount(), 0);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.shutdownSignal.abort();
    // meetings stay open in the core: after a restart the node resumes them from there
    for (const [id, rec] of [...this.meetings]) {
      this.release(id, rec, new EngineError('restarting', 'Server is restarting'));
      this.deps.log.info({ meetingId: id, userId: rec.userId, reason: 'restarting' }, 'meeting released');
    }
    this.retiredEpochs.clear();
  }

  private checkRunning(): void {
    if (this.stopped) throw new EngineError('restarting', 'Server is restarting');
  }

  /** The meeting in memory, or one restored from the core; concurrent calls for one meeting share one core call. */
  private async resume(meetingId: string, userId: string): Promise<MeetingRec> {
    if (this.meetings.has(meetingId)) {
      const existing = this.get(meetingId, userId);
      if (existing.session) throw new CoreError('not_resumable');
      return existing;
    }
    this.checkRunning();
    let pending = this.resuming.get(meetingId);
    if (!pending) {
      pending = this.fromCore(meetingId).finally(() => this.resuming.delete(meetingId));
      this.resuming.set(meetingId, pending);
    }
    const { snapshot, events } = await pending;
    this.checkRunning();
    if (snapshot.userId !== userId) throw new EngineError('session_not_active');
    if (!this.acceptsSpeech(snapshot)) throw new EngineError('restarting', 'Распознавание речи недоступно для выбранного профиля');
    const other = this.byUser.get(userId);
    if (!this.meetings.has(meetingId)) {
      if (this.meetings.size - (other && other !== meetingId ? 1 : 0) >= this.deps.config.maxMeetings) {
        throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
      }
      if (!this.hasSpeechCapacityFor(other && other !== meetingId ? other : undefined)) {
        throw new EngineError('limit', 'Достигнут предел подключений распознавания речи на сервере (limit)');
      }
    }
    while (this.byUser.has(userId) && this.byUser.get(userId) !== meetingId) await this.closeActiveMeeting(userId);
    this.checkRunning();
    // another caller of the same meeting may have registered it while this one waited
    if (this.meetings.has(meetingId)) {
      const existing = this.get(meetingId, userId);
      if (existing.session) throw new CoreError('not_resumable');
      return existing;
    }
    if (this.meetings.size >= this.deps.config.maxMeetings) {
      throw new EngineError('limit', 'Достигнут предел встреч на сервере (limit)');
    }
    if (!this.hasSpeechCapacityFor()) {
      throw new EngineError('limit', 'Достигнут предел подключений распознавания речи на сервере (limit)');
    }
    const rec = await this.register(snapshot, autoAnswerFrom(events), events);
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

  private hasSpeechCapacityFor(replacingMeetingId?: string): boolean {
    if (!this.deps.speech.authoritativeTurns) return true;
    const capacityAware = this.deps.speech as EngineDeps['speech'] & { canOpenLanes?(count: number): boolean };
    if (!capacityAware.canOpenLanes) return true;
    if (replacingMeetingId && this.meetings.has(replacingMeetingId)) return true;
    return capacityAware.canOpenLanes(2);
  }

  private acceptsSpeech(snapshot: Snapshot): boolean {
    const speech = snapshot.models.speech;
    if (this.deps.speech.authoritativeTurns) {
      return speech.provider === 'nexara' && speech.key === 'nexara-realtime' && speech.model === 'nexara-realtime';
    }
    return speech.provider !== 'nexara';
  }

  private async register(snapshot: Snapshot, autoAnswer: boolean, history?: MeetingEvent[], desktop?: DesktopRegistration): Promise<MeetingRec> {
    // Desktop may use pinned document lookup, never the mutable legacy document search.
    const { searchDocuments: _search, ...withoutSearch } = this.deps;
    const id = snapshot.meetingId;
    const sessionEpoch = desktop?.epoch;
    const account = this.deps.currentAccount?.();
    let rec: MeetingRec;
    const meter = desktop && await this.deps.runtimeUsage?.session({
      snapshot, epoch: desktop.epoch, runtimeId: this.runtimeId, speech: this.deps.speech,
      onFailure: (error) => {
        const code = error instanceof CoreError && error.code === 'access_denied' ? 'access_denied' : 'restarting';
        if (rec) this.release(id, rec, new EngineError(code));
      },
    });
    try {
      this.checkRunning();
      if (account && account.userId !== snapshot.userId) throw new EngineError('access_denied');
      if (account?.failure) throw this.accountError(account.failure);
    } catch (error) { meter?.close(); throw error; }
    const accountActive = () => ![...rec.accounts.keys()].some(authorization => authorization.failure);
    const canServe = () => this.runtimeValid(rec?.runtime) && this.meetings.get(id) === rec && accountActive();
    const session = sessionEpoch === undefined ? undefined : new SessionJournal(sessionEpoch, () => {
      if (rec.autoLeaseTimer) { clearTimeout(rec.autoLeaseTimer); rec.timers.delete(rec.autoLeaseTimer); rec.autoLeaseTimer = undefined; }
      if (rec.meeting.desktopAutoAnswer) {
        rec.meeting.setDesktopAutoAnswer(false);
        this.service(snapshot.meetingId, 'auto_answer', { on: false });
      }
    });
    const safeDeps = { ...withoutSearch, ...(meter ? { meter, speech: meter.speech } : {}), sink: { push: (event: Parameters<EngineDeps['sink']['push']>[0]) =>
      this.deps.sink.push({ ...event, epoch: sessionEpoch }) }, config: { ...withoutSearch.config, earlyStart: false, classifierEnabled: false } };
    const meeting = new Meeting({ snapshot, autoAnswer, deps: sessionEpoch === undefined ? this.deps : safeDeps, history,
      ...(account ? { canServe: accountActive } : {}),
      ...(session ? { desktop: { canServe, onEvent: (event) => { if (canServe()) session.publish(event); } } } : {}) });
    rec = {
      ...(desktop ? { sessionEpoch: desktop.epoch, session,
        runtime: { until: desktop.until, activationExpiresAt: desktop.activationExpiresAt, abort: new AbortController() } } : {}),
      meter, meeting, snapshot, userId: snapshot.userId, startedAt: desktop?.startedAt ?? meeting.startedAt,
      accounts: new Map(), readers: new Set(), timers: new Set(), noStream: null,
    };
    this.meetings.set(id, rec);
    this.byUser.set(rec.userId, id);
    try {
      this.bindAccount(rec, account);
      meeting.warmSpeech();
    } catch (error) {
      const err = error instanceof EngineError ? error : new EngineError('limit', 'Недостаточно свободных каналов распознавания речи');
      this.release(id, rec, err);
      throw err;
    }
    const cfg = this.deps.config;
    rec.timers.add(setInterval(() => {
      if (this.meetings.get(id) === rec && (!session || canServe())) this.service(id, 'alive', {}, sessionEpoch);
    }, cfg.aliveMs));
    if (session) {
      this.armRuntimeExpiry(rec);
      let checking = false;
      rec.timers.add(setInterval(() => {
        if (checking || this.meetings.get(id) !== rec || this.stopped) return;
        checking = true;
        void this.validateSession(rec).catch((error: unknown) => {
          // An outage does not extend the lease; the local timer is independent of this request.
          if (error instanceof CoreError && (error.code === 'access_denied' || error.code === 'not_allowed')) {
            this.release(id, rec, new EngineError('access_denied'));
          }
        }).finally(() => { checking = false; });
      }, RUNTIME_RENEW_MS));
    }
    rec.timers.add(setTimeout(() => {
      if (this.meetings.get(id) === rec) void this.closeById(id, 'node');
    }, Math.max(0, rec.startedAt + cfg.maxMeetingMs - Date.now())));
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
    if (rec.meeting.streamCount() > 0 || this.meetings.get(rec.snapshot.meetingId) !== rec) return;
    rec.noStream = setTimeout(() => {
      if (this.meetings.get(rec.snapshot.meetingId) === rec) void this.closeById(rec.snapshot.meetingId, 'node');
    }, this.deps.config.noStreamCloseMs);
    rec.timers.add(rec.noStream);
  }

  private async closeById(id: string, reason: CloseReason): Promise<void> {
    const rec = this.meetings.get(id);
    if (!rec) return;
    if (rec.runtime && !this.runtimeValid(rec.runtime)) {
      this.release(id, rec, new EngineError('session_not_active'));
      return;
    }
    this.release(id, rec, new EngineError('session_not_active', 'Session is not active'));
    this.service(id, 'meeting_close', { reason }, rec.sessionEpoch);
    this.deps.log.info({ meetingId: id, userId: rec.userId, reason }, 'meeting closed');
    try {
      if (rec.sessionEpoch === undefined) await this.deps.core.closeMeeting(id, reason);
      else {
        if (!this.deps.core.closeSessionRuntime) throw new CoreError('unavailable');
        await this.deps.core.closeSessionRuntime({ userId: rec.userId, meetingId: id,
          expectedEpoch: rec.sessionEpoch, runtimeId: this.runtimeId, reason });
      }
    } catch (e) {
      this.deps.log.warn({ meetingId: id, err: (e as Error).message }, 'closing meeting in core failed');
    }
  }

  private service(meetingId: string, kind: 'meeting_open' | 'meeting_close' | 'alive' | 'auto_answer' | 'lane_reconnect',
    data: Record<string, string | boolean>, epoch = this.meetings.get(meetingId)?.sessionEpoch): void {
    this.deps.sink.push({ type: 'service', kind, data, meetingId, ...(epoch === undefined ? {} : { epoch }) });
  }

  /** Drops the meeting, stops its timers, ends the lanes with `err` and closes the answer readers. */
  private release(id: string, rec: MeetingRec, err: EngineError): void {
    if (this.meetings.get(id) !== rec) return;
    this.meetings.delete(id);
    if (this.byUser.get(rec.userId) === id) this.byUser.delete(rec.userId);
    for (const unwatch of rec.accounts.values()) unwatch();
    rec.accounts.clear();
    if (rec.runtime) {
      clearTimeout(rec.runtime.timer);
      rec.runtime.abort.abort();
      // A durable receipt can be retried, but it must never reset this epoch's live journal.
      this.pruneRetiredEpochs();
      this.retiredEpochs.set(id, { epoch: rec.sessionEpoch!, expiresAt: rec.runtime.activationExpiresAt });
    }
    for (const t of rec.timers) { clearTimeout(t); clearInterval(t); }
    rec.timers.clear();
    rec.meter?.close();
    rec.session?.close(err);
    rec.meeting.close(err);
    for (const r of [...rec.readers]) { try { r.close(err); } catch { /* already closed */ } }
    rec.readers.clear();
  }
}
