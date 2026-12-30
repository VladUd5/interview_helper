import { randomUUID } from 'node:crypto';
import type { AnswerOutcome, AnswerSectionName, DesktopDocumentFragment, DesktopMaterialRef, DesktopMaterialsStatus, Lane, MeetingEvent, MeetingEventInput, RequestKind, Snapshot, TextModel, Verdict } from '@ia/shared';
import { searchWithinBudget } from '../core/document-search.js';
import { searchDesktopDocumentsWithinBudget } from '../core/desktop-documents.js';
import { classify } from './classifier.js';
import { judge, normalizeText } from './detector.js';
import { EchoSuppressor } from './echo.js';
import { CoreError } from '@ia/shared';
import type { DesktopEvent } from './session.js';
import type { EngineDeps } from './deps.js';
import { EngineError, type AnswerReader, type AnswerReaderOptions, type ImageIn, type LaneHandle, type UtteranceOut } from './engine.js';
import { checkImages, Saving } from './files.js';
import { DUAL_SEPARATOR, generate, generateDual, splitStreamingDelta } from './generation.js';
import type { SpeechProvider } from '../providers/speech.js';
import type { TextProvider } from '../providers/text.js';
import { replay, warmProviders } from './history.js';
import { AudioLane } from './lane.js';
import { Prep, type Closed } from './prep.js';
import { msg } from './messages.js';
import { buildRequest, SCREENSHOT_QUESTION, type QaPair, type TranscriptItem } from './prompt.js';
import { Turn } from './turn.js';

const FEED_LIMIT = 500;
const RECENT_THEM = 3;
const MINUTE_MS = 60_000;
const DRAFT_EMIT_MIN_MS = 100;
const DRAFT_MAX_CHARS = 1200;
const QUESTION_CUE_RE = /(?:^|[^\p{L}\p{N}])(что|как|почему|зачем|когда|где|какой|какая|какое|какие|каких|какого|какому|каким|какую|какими|расскажите|расскажи|объясните|объясни|опишите|опиши|поясните|отличается|разница|напишите|реализуйте|спроектируйте|what|how|why|when|where|which|explain|describe)(?![\p{L}\p{N}])/iu;

export interface DesktopTurn {
  turnId: string; sourceQuestionId: string;
  attach(options?: AnswerReaderOptions): AnswerReader;
}
export interface AnswerLatencySnapshot {
  turnId: string;
  model: string;
  fallbackIndex: number;
  fallbackReason?: string;
  ttftMs?: number;
  answerAfterQuestionMs?: number;
  boundary: 'node-monotonic-local';
}
interface FeedItem extends TranscriptItem { verdict: Verdict | null; id?: string }
interface Stream { onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void }
interface DesktopMeeting { canServe(): boolean; onEvent(event: DesktopEvent): void }
interface DiarizationLaneState {
  roles: Map<string, Lane>;
  seen: Set<string>;
  confirmedThem: string | null;
}
interface LaneRec {
  audio: AudioLane;
  stream: Stream | null;
  pauseAt: number | null;
  clearDraft?: () => void;
  firstAudioAt: number | null;
  lastAudioAt: number | null;
  utteranceCount: number;
}
interface MeetingClosed extends Closed {
  u: Closed['u'] & { speaker?: string };
  sourceRec?: LaneRec;
  rerouted?: boolean;
}
interface Run {
  turn: Turn; ac: AbortController; model: string; fallbackIndex: number;
  questionEndMono?: number; firstVisibleClock?: number; visibleCharacters?: number;
  answerAfterQuestionMs?: number; fallbackReason?: string;
  kind: RequestKind; usage: { in: number; out: number; cost?: number } | null;
  /** False while the hidden turn is only a preparation: no request event yet, new words cancel it silently. */
  confirmed: boolean;
  /** Cancelled preparation: it ends without an answer event. */
  silent: boolean;
  /** A finished hidden turn nobody has taken yet: its answer event and qa entry wait for the announce window. */
  held: { outcome: AnswerOutcome; text: string } | null; holdTimer: NodeJS.Timeout | null;
  /** Screenshot turn: the answer event waits for the request event, which waits for the files. */
  saving: Saving | null; sourceQuestionId: string; desktopStarted: boolean;
  materials?: DesktopMaterialRef[]; materialsStatus?: DesktopMaterialsStatus;
}

type WithoutMeeting<T> = T extends unknown ? Omit<T, 'meetingId'> : never;
const capped = <T>(list: T[], item: T): void => { list.push(item); if (list.length > FEED_LIMIT) list.shift(); };

/** One active meeting: lanes, utterance feed, auto-answer and the user's requests. */
export class Meeting {
  readonly id: string;
  readonly userId: string;
  readonly startedAt = Date.now();
  private readonly snapshot: Snapshot;
  private readonly deps: EngineDeps;
  private autoAnswer: boolean;
  private readonly lanes = new Map<Lane, LaneRec>();
  private readonly echo: EchoSuppressor;
  private readonly diarizationByLane: Record<Lane, DiarizationLaneState> = {
    me: { roles: new Map(), seen: new Set(), confirmedThem: null },
    them: { roles: new Map(), seen: new Set(), confirmedThem: null },
  };
  private readonly feed: FeedItem[] = [];
  private readonly qa: QaPair[] = [];
  /** The pause-to-confirmation state of the interviewer lane; `prep.hidden` is the turn nobody has taken yet. */
  private readonly prep: Prep<Run, MeetingClosed>;
  private visible: Run | null = null;
  private readonly live = new Set<Run>();
  private readonly savings = new Set<Saving>();
  private asks: number[] = [];
  private closed = false;
  private readonly desktop?: DesktopMeeting;
  private desktopQuestion: { id: string; text: string; endedMono?: number } | null = null;
  private desktopLastAnswer: Run | null = null;
  private suppressAutoOnDrain = false;
  private lastMetrics: AnswerLatencySnapshot | null = null;

  constructor(a: { snapshot: Snapshot; autoAnswer: boolean; deps: EngineDeps; history?: MeetingEvent[]; desktop?: DesktopMeeting }) {
    this.desktop = a.desktop;
    this.snapshot = a.snapshot; this.deps = a.deps; this.autoAnswer = a.autoAnswer;
    this.id = a.snapshot.meetingId; this.userId = a.snapshot.userId;
    this.echo = new EchoSuppressor({
      windowMs: this.deps.config.echoWindowMs,
      singleWordWindowMs: this.deps.config.singleWordEchoWindowMs,
      tokenOverlap: this.deps.config.echoTokenOverlap,
      reverseEnabled: this.deps.config.reverseEchoEnabled,
      reverseWindowMs: this.deps.config.reverseEchoWindowMs,
      reverseTokenOverlap: this.deps.config.reverseEchoTokenOverlap,
    });
    this.prep = new Prep<Run, MeetingClosed>({
      discard: (run, reason) => {
        run.silent = true;
        if (run.held) this.clearHold(run); else this.finish(run, 'cancelled');
        if (reason) this.emit({ type: 'service', kind: 'prep_cancelled', data: { reason } });
      },
      begin: (item) => this.checkOnClose(item),
      deliver: (item) => {
        const rec = this.lanes.get('them')?.stream
          ? this.lanes.get('them')
          : (item.sourceRec ?? this.lanes.get('them') ?? this.lanes.get('me'));
        this.onUtterance('them', rec, item);
      },
    }, this.deps.log);
    replay(a.history ?? [], {
      utterance: (e) => capped(this.feed, { lane: e.lane, text: e.text, verdict: e.verdict }),
      qa: (pair) => capped(this.qa, pair),
    });
    if (this.desktop) {
      const question = a.history?.findLast((event) => event.type === 'utterance' && event.lane === 'them' && event.verdict === 'question');
      if (question?.type === 'utterance') this.desktopQuestion = { id: question.questionId ?? question.id, text: question.text };
    }
    if (!this.deps.meter) warmProviders(this.snapshot, this.deps.text, this.deps.log);

  }

  warmSpeech(): void {
    if (this.deps.meter || !this.deps.speech.authoritativeTurns || this.closed) return;
    const capacityAware = this.deps.speech as SpeechProvider & { canOpenLanes?(count: number): boolean };
    if (this.deps.config.singleChannelDiarize) {
      if (this.lanes.size === 0 && capacityAware.canOpenLanes && !capacityAware.canOpenLanes(1)) {
        throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи');
      }
      return;
    }
    const missing = (['me', 'them'] as const).filter((lane) => !this.lanes.has(lane));
    if (missing.length === 0) return;
    if (capacityAware.canOpenLanes && !capacityAware.canOpenLanes(missing.length)) {
      throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи: требуется два независимых канала (me и them)');
    }
    const opened: Lane[] = [];
    let openError: unknown;
    for (const lane of missing) {
      const rec = this.openLane(lane, (error) => { openError ??= error; });
      if (openError !== undefined) {
        rec.clearDraft?.();
        rec.audio.close();
        for (const prev of opened) {
          const prevRec = this.lanes.get(prev);
          prevRec?.clearDraft?.();
          prevRec?.audio.close();
          this.lanes.delete(prev);
        }
        throw new EngineError('limit', 'Недостаточно свободных каналов распознавания речи: требуется два независимых канала (me и them)');
      }
      this.lanes.set(lane, rec);
      opened.push(lane);
    }
  }

  attachLane(lane: Lane, onUtterance: (u: UtteranceOut) => void, onEnd: (err?: EngineError) => void): LaneHandle {
    if (this.closed) {
      this.end({ onUtterance, onEnd }, new EngineError('session_not_active', 'Session is not active'));
      return { audio: () => {}, close: () => {} };
    }
    let rec = this.lanes.get(lane);
    if (!rec) { rec = this.openLane(lane); this.lanes.set(lane, rec); }
    else if (!rec.stream) rec.audio.retry();
    const lr = rec;
    const old = lr.stream;
    const stream: Stream = { onUtterance, onEnd };
    lr.stream = stream;
    if (old) { lr.audio.resetInput(); this.end(old); }
    return {
      audio: (pcm) => {
        if (lr.stream === stream) {
          if (pcm.length > 0) {
            const now = Date.now();
            lr.firstAudioAt ??= now;
            lr.lastAudioAt = now;
          }
          lr.audio.write(pcm);
        }
      },
      close: () => {
        if (lr.stream !== stream) return;
        lr.stream = null;
        if (this.deps.meter) { lr.clearDraft?.(); lr.audio.close(); this.lanes.delete(lane); }
      },
    };
  }

  setAutoAnswer(on: boolean): void {
    this.autoAnswer = on;
    if (!on) this.prep.cancel('auto_off'); // nothing is announced for an utterance whose preparation is still unannounced
  }

  get desktopAutoAnswer(): boolean { return this.autoAnswer; }
  get lastDesktopQuestion(): Readonly<{ id: string; text: string }> | null {
    return this.desktopQuestion ? { id: this.desktopQuestion.id, text: this.desktopQuestion.text } : null;
  }
  get lastAnswerMetrics(): Readonly<AnswerLatencySnapshot> | null { return this.lastMetrics; }

  setDesktopAutoAnswer(on: boolean): void {
    if (!this.desktop || this.closed) throw new EngineError('session_not_active');
    this.setAutoAnswer(on);
    if (!on) for (const run of [...this.live]) if (run.kind === 'auto') this.finish(run, 'cancelled');
    this.desktop.onEvent({ kind: 'autoChanged', enabled: on });
  }

  /** No fallback to arbitrary phrases or open speech; expected target must still be the last question. */
  askDesktopLast(expectedQuestionId: string): DesktopTurn {
    if (!this.desktop || this.closed) throw new EngineError('session_not_active');
    const question = this.desktopQuestion;
    if (!question || question.id !== expectedQuestionId) throw new CoreError('not_resumable');
    const previous = this.desktopLastAnswer;
    if (previous?.sourceQuestionId === question.id) return this.desktopHandle(previous);
    const run = this.startDesktop('ask', question.text, [], question.id, question.endedMono);
    this.desktopLastAnswer = run;
    return this.desktopHandle(run);
  }

  askDesktopImage(text: string, image: ImageIn): DesktopTurn {
    if (!this.desktop || this.closed) throw new EngineError('session_not_active');
    checkImages([image], this.deps.config);
    return this.desktopHandle(this.startDesktop('screenshot', text, [image], ''));
  }

  askDesktopText(text: string): DesktopTurn {
    if (!this.desktop || this.closed) throw new EngineError('session_not_active');
    return this.desktopHandle(this.startDesktop('text', text, [], ''));
  }

  private desktopHandle(run: Run): DesktopTurn {
    return { turnId: run.turn.id, sourceQuestionId: run.sourceQuestionId, attach: (options) => run.turn.attach(options) };
  }

  private checkAskLimit(now: number): void {
    this.asks = this.asks.filter((t) => now - t < MINUTE_MS);
    if (this.asks.length >= this.deps.config.asksPerMinute) throw new EngineError('limit', 'Слишком много запросов (limit)');
  }

  private startDesktop(kind: 'ask' | 'text' | 'screenshot', question: string, images: ImageIn[], sourceQuestionId: string,
    questionEndMono?: number): Run {
    const now = Date.now();
    this.checkAskLimit(now); this.asks.push(now);
    this.suppressAutoOnDrain = true;
    try { this.prep.cancel('ask'); } finally { this.suppressAutoOnDrain = false; }
    if (this.prep.hidden) this.displaceHidden('superseded');
    const run = this.newRun(kind, question, 'streaming');
    run.sourceQuestionId = sourceQuestionId; run.questionEndMono = questionEndMono; run.turn.marks.decision = now;
    const previous = this.visible; this.visible = run;
    if (previous) this.finish(previous, 'superseded');
    // Deliberately bypass Saving: native screenshots never reach files, disk, or event payloads.
    this.requestEvent(run); this.generation(run, images);
    return run;
  }

  streamCount(): number { return [...this.lanes.values()].filter((l) => l.stream).length; }

  ask(text: string, images: ImageIn[], reader?: AnswerReaderOptions): AnswerReader {
    if (this.closed) throw new EngineError('session_not_active', 'Session is not active');
    const now = Date.now();
    this.checkAskLimit(now);
    checkImages(images, this.deps.config);
    this.asks.push(now);
    this.prep.cancel('ask');
    if (images.length > 0) return this.start('screenshot', text, now, images, reader);

    const n = normalizeText(text);
    const same = (run: Run): boolean => n === '' || n === normalizeText(run.turn.question);
    const taken = this.prep.hidden && same(this.prep.hidden) ? this.prep.hidden : null;
    if (taken) { this.prep.hidden = null; return this.makeVisible(taken, reader); }
    if (this.visible?.kind === 'auto' && this.visible.turn.canAttach(now) && same(this.visible)) return this.visible.turn.attach(reader);
    if (n !== '') return this.start('text', text, now, [], reader);
    const question = this.pickQuestion();
    if (question === '') return this.noQuestion();
    return this.start('ask', question, now, [], reader);
  }

  close(err?: EngineError): void {
    if (this.closed) return;
    this.closed = true;
    const waiting = this.prep.close();
    // Desktop callbacks outside a valid runtime lease must not create new utterances during teardown.
    if (!this.desktop || this.desktop.canServe()) this.flushWaiting(waiting);
    for (const s of this.savings) s.flush(); // the request events go out with the files stored so far
    if (this.prep.hidden?.held) { const h = this.prep.hidden; this.prep.hidden = null; this.settleHeld(h, 'cancelled'); }
    const abortAudio = err?.code === 'access_denied' || err?.code === 'access_unavailable';
    for (const rec of this.lanes.values()) { rec.clearDraft?.(); rec.audio.close(abortAudio); if (rec.stream) { const s = rec.stream; rec.stream = null; this.end(s, err); } }
    for (const run of [...this.live]) this.finish(run, 'cancelled');
  }

  private end(s: Stream, err?: EngineError): void {
    try { s.onEnd(err); } catch { /* a broken client stream must not stop the close */ }
  }

  private openLane(lane: Lane, onOpenError?: (error: unknown) => void): LaneRec {
    const rec: LaneRec = {
      audio: undefined as unknown as AudioLane,
      stream: null,
      pauseAt: null,
      firstAudioAt: null,
      lastAudioAt: null,
      utteranceCount: 0,
    };
    const provider: SpeechProvider = onOpenError
      ? {
          ...(this.deps.speech.authoritativeTurns ? { authoritativeTurns: true as const } : {}),
          open: (o) => {
            try { return this.deps.speech.open(o); }
            catch (error) { onOpenError(error); throw error; }
          },
        }
      : this.deps.speech;
    let lastDraft = '';
    let lastDraftAt = 0;
    let pendingDraft: string | null = null;
    let draftTimer: NodeJS.Timeout | null = null;
    const clearDraftTimer = (): void => {
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      pendingDraft = null;
    };
    rec.clearDraft = clearDraftTimer;
    rec.audio = new AudioLane({
      lane, provider, model: this.snapshot.models.speech, language: this.snapshot.language,
      terms: this.snapshot.context.terms, config: this.deps.config, onBytesDropped: (n) => this.deps.metrics?.bytesDropped(n),
      canServe: this.desktop?.canServe,
      events: {
        draft: (text) => {
          if (lane === 'them' && text.trim()) this.prep.newWords();
          if (!this.desktop) return;
          const trimmed = text.trim().slice(-DRAFT_MAX_CHARS);
          const now = Date.now();
          const suppressedEchoDraft = lane === 'me' && Boolean(trimmed)
            && this.echo.isEcho(trimmed, this.lanes.get('them')?.audio.openText() ?? '', now);
          if (!trimmed || suppressedEchoDraft) {
            clearDraftTimer();
            if (lastDraft) {
              lastDraft = '';
              lastDraftAt = 0;
              this.desktop.onEvent({ kind: 'transcriptDraft', lane, questionText: '' });
            }
            return;
          }
          if (trimmed === lastDraft) {
            clearDraftTimer();
            return;
          }
          const elapsed = now - lastDraftAt;
          if (!lastDraft || elapsed >= DRAFT_EMIT_MIN_MS) {
            clearDraftTimer();
            lastDraft = trimmed;
            lastDraftAt = now;
            this.desktop.onEvent({ kind: 'transcriptDraft', lane, questionText: trimmed });
            return;
          }
          pendingDraft = trimmed;
          if (!draftTimer) {
            draftTimer = setTimeout(() => {
              draftTimer = null;
              if (this.closed || !this.desktop || !this.desktop.canServe()) {
                pendingDraft = null;
                return;
              }
              const next = pendingDraft;
              pendingDraft = null;
              if (!next) return;
              if (lane === 'me' && this.echo.isEcho(next, this.lanes.get('them')?.audio.openText() ?? '', Date.now())) {
                if (lastDraft) {
                  lastDraft = '';
                  lastDraftAt = 0;
                  this.desktop.onEvent({ kind: 'transcriptDraft', lane, questionText: '' });
                }
                return;
              }
              if (next !== lastDraft) {
                lastDraft = next;
                lastDraftAt = Date.now();
                this.desktop.onEvent({ kind: 'transcriptDraft', lane, questionText: next });
              }
            }, Math.min(DRAFT_EMIT_MIN_MS, DRAFT_EMIT_MIN_MS - elapsed));
            draftTimer.unref?.();
          }
        },
        pause: (p) => { rec.pauseAt = Date.now(); if (lane === 'them') this.onPause(rec, p); },
        utterance: (u) => {
          clearDraftTimer();
          const hadDraft = Boolean(lastDraft);
          lastDraft = '';
          lastDraftAt = 0;
          const pauseAt = rec.pauseAt;
          rec.pauseAt = null;
          rec.utteranceCount++;
          const now = Date.now();

          if (this.isSingleChannel(lane, now, u.speaker !== undefined)) {
            const targetLane = this.resolveSingleChannelLane(lane, u.text, u.speaker);
            const item: MeetingClosed = { u, pauseAt, started: false, sourceRec: rec, rerouted: targetLane !== lane };
            if (hadDraft && targetLane !== lane) {
              this.desktop?.onEvent({ kind: 'transcriptDraft', lane, questionText: '' });
            }
            if (targetLane === 'them') this.prep.enqueue(item);
            else this.onUtterance('me', rec, item);
            return;
          }

          const item: MeetingClosed = { u, pauseAt, started: false, sourceRec: rec };
          if (lane === 'them') {
            if (this.areBothLanesActive(now) && this.echo.isReverseEcho(u.text, this.lanes.get('me')?.audio.openText() ?? '', now)) {
              this.prep.newWords();
              if (hadDraft) this.desktop?.onEvent({ kind: 'transcriptDraft', lane: 'them', questionText: '' });
              this.deps.log.debug({ meetingId: this.id }, 'suppressed reverse cross-bleed on them lane');
              return;
            }
            this.echo.recordThem(u.text, now);
            this.prep.enqueue(item);
          } else {
            if (hadDraft && this.echo.isEcho(u.text, this.lanes.get('them')?.audio.openText() ?? '', now)) {
              this.desktop?.onEvent({ kind: 'transcriptDraft', lane: 'me', questionText: '' });
            }
            this.onUtterance(lane, rec, item);
          }
        },
        status: (speechStatus, apiRttMs, lostAudioBytes) => {
          if (speechStatus === 'reconnecting' || speechStatus === 'unavailable') {
            clearDraftTimer();
            if (lastDraft) {
              lastDraft = '';
              lastDraftAt = 0;
              this.desktop?.onEvent({ kind: 'transcriptDraft', lane, questionText: '' });
            }
          }
          this.desktop?.onEvent({ kind: 'speechStatus', lane, speechStatus, apiRttMs, lostAudioBytes });
        },
        recognition: (recognitionMetric, recognitionMs) => {
          this.desktop?.onEvent({ kind: 'speechRecognition', lane, recognitionMetric, recognitionMs });
          this.emit({ type: 'service', kind: 'speech_metric',
            data: { model: this.snapshot.models.speech.key, metric: recognitionMetric, ms: recognitionMs } });
        },
        reconnect: (attempt) => this.emit({ type: 'service', kind: 'lane_reconnect', data: { lane, attempt } }),
      },
    });
    return rec;
  }

  /** On close the utterances still waiting for a check reach the feed with the verdict of the rules, no auto-answer. */
  private flushWaiting(waiting: MeetingClosed[]): void {
    for (const { u } of waiting) {
      const verdict = judge(u.text, this.recentThem()).verdict;
      this.emit({ type: 'utterance', lane: 'them', text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict });
      capped(this.feed, { lane: 'them', text: u.text, verdict });
    }
  }

  private areBothLanesActive(now: number): boolean {
    const me = this.lanes.get('me');
    const them = this.lanes.get('them');
    if (!me || !them) return false;
    const windowMs = this.deps.config.singleChannelWindowMs;
    const meActive = Boolean(me.stream) || (me.lastAudioAt !== null && now - me.lastAudioAt <= windowMs);
    const themActive = Boolean(them.stream) || (them.lastAudioAt !== null && now - them.lastAudioAt <= windowMs);
    return meActive && themActive;
  }

  private isSingleChannel(physicalLane: Lane, now: number, hasSpeakerLabel: boolean): boolean {
    if (!this.deps.config.singleChannelEnabled) return false;
    const otherLane: Lane = physicalLane === 'me' ? 'them' : 'me';
    const other = this.lanes.get(otherLane);
    if (other?.stream) return false;

    const windowMs = this.deps.config.singleChannelWindowMs;
    const otherHasRecentAudio = other?.lastAudioAt !== null && other?.lastAudioAt !== undefined
      && (now - other.lastAudioAt <= windowMs);
    const otherHasOpenSpeech = Boolean(other?.audio.openText());
    if (otherHasRecentAudio || otherHasOpenSpeech) return false;

    return Boolean(this.desktop) || this.deps.config.singleChannelDiarize || hasSpeakerLabel;
  }

  private resolveSingleChannelLane(physicalLane: Lane, text: string, speaker?: string): Lane {
    const j = judge(text, this.recentThem());
    if (speaker !== undefined) {
      const state = this.diarizationByLane[physicalLane];
      state.seen.add(speaker);
      const hasQuestionSignal = j.verdict === 'question' || (j.verdict === 'unsure' && QUESTION_CUE_RE.test(text));
      if (state.confirmedThem === null && hasQuestionSignal) {
        state.confirmedThem = speaker;
        state.roles.set(speaker, 'them');
        for (const seen of state.seen) {
          if (seen !== speaker) state.roles.set(seen, 'me');
        }
        return 'them';
      }
      if (state.confirmedThem !== null) {
        if (speaker === state.confirmedThem) {
          state.roles.set(speaker, 'them');
          return 'them';
        }
        if (!state.roles.has(speaker)) {
          state.roles.set(speaker, 'me');
        }
        return state.roles.get(speaker)!;
      }
      return state.roles.get(speaker) ?? physicalLane;
    }

    if (physicalLane === 'me' && j.verdict === 'question') {
      return 'them';
    }
    return physicalLane;
  }

  /**
   * The check of an uncertain utterance that closes. Without an early start it begins here, with its preparation. With
   * one, the pause already started both, unless the closed text differs from the pause text: then that preparation and
   * its check are stale and the check starts over for the closed text.
   */
  private checkOnClose(item: MeetingClosed): void {
    if (!this.canCheck(item.u.text)) return;
    if (this.deps.config.earlyStart) {
      if (!this.prep.pending || this.prep.isPendingText(item.u.text)) return;
      this.prep.cancel('speech');
    }
    this.beginCheck(item.u.text, { speechEnd: item.u.speechEndAt, pause: item.pauseAt ?? undefined, decision: Date.now() });
  }

  private canCheck(text: string): boolean {
    if (this.suppressAutoOnDrain) return false;
    if (this.desktop && !this.desktop.canServe()) return false;
    return this.autoAnswer && this.deps.config.classifierEnabled && judge(text, this.recentThem()).verdict === 'unsure' && this.prep.gate.answer(text) === null;
  }

  /** An uncertain utterance: the answer preparation and the model check start together (desktop runs check only). */
  private beginCheck(text: string, marks: { speechEnd: number; pause?: number; decision: number }): void {
    const { classifierTimeoutMs: timeoutMs } = this.deps.config;
    const runCheck = (signal: AbortSignal) => classify({
      text, fast: this.snapshot.models.fast, providers: this.deps.text, prompts: this.deps.prompts,
      timeoutMs, signal, meter: this.deps.meter?.text, log: this.deps.log, meetingId: this.id,
    });
    if (this.desktop) {
      this.prep.gate.start(text, runCheck, () => {}, () => this.prep.drain());
      return;
    }
    this.startAuto(text, marks, true);
    const run = this.prep.hidden!;
    this.prep.check(run, text, runCheck);
  }

  private onUtterance(lane: Lane, rec: LaneRec | undefined, { u, pauseAt, rerouted }: MeetingClosed): void {
    if (this.desktop && !this.desktop.canServe()) return;
    const decision = Date.now();
    if (!rerouted) {
      if (lane === 'them') {
        this.echo.recordThem(u.text, decision);
      } else if (this.echo.isEcho(u.text, this.lanes.get('them')?.audio.openText() ?? '', decision)) {
        this.deps.log.debug({ meetingId: this.id }, 'suppressed acoustic echo on me lane');
        return;
      } else {
        this.echo.recordMe(u.text, decision);
      }
    }
    const questionEndMono = performance.now();
    const prep = lane === 'them' ? this.prep.take(u.text, this.autoAnswer) : null;
    let verdict: Verdict | null = null;
    let questionConfidence = 0;
    if (lane === 'them') {
      const j = judge(u.text, this.recentThem());
      verdict = j.verdict === 'unsure' && this.prep.gate.answer(u.text) === true ? 'question' : j.verdict; questionConfidence = j.confidence;
      this.prep.gate.forget();
    }
    const sourceId = randomUUID();
    this.emit({ type: 'utterance', lane, text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict,
      ...(this.desktop && lane === 'them' && verdict === 'question' ? { questionId: sourceId } : {}) });
    capped(this.feed, { id: sourceId, lane, text: u.text, verdict });
    if (lane === 'them' && verdict === 'question') this.desktopQuestion = { id: sourceId, text: u.text, endedMono: questionEndMono };
    this.desktop?.onEvent({ kind: 'utterance', questionId: lane === 'them' && verdict === 'question' ? sourceId : '',
      questionText: u.text, lane, verdict: verdict ?? '' });
    const auto = !this.suppressAutoOnDrain && (prep !== null || (lane === 'them' && this.autoAnswer && verdict === 'question'));
    if (prep) this.confirm(prep);
    else if (auto) this.startAuto(u.text, { speechEnd: u.speechEndAt, pause: pauseAt ?? undefined, decision }, false, questionEndMono);
    const targetStream = this.lanes.get(lane)?.stream ?? rec?.stream;
    targetStream?.onUtterance({
      id: sourceId, meetingId: this.id, lane, text: u.text, confidence: u.confidence, startSec: u.startSec,
      endSec: u.endSec, verdict, questionConfidence, autoTriggered: auto });
  }

  private recentThem(): string[] {
    return this.feed.filter((f) => f.lane === 'them').slice(-RECENT_THEM).map((f) => f.text);
  }

  /** The question of an empty "Ask": the last one the interviewer asked, else their last few phrases. */
  private pickQuestion(): string {
    const items = this.feed.filter((f) => f.lane === 'them');
    const open = this.lanes.get('them')?.audio.openText() ?? '';
    const all = [...items, ...(open ? [{ lane: 'them' as Lane, text: open, verdict: judge(open, this.recentThem()).verdict }] : [])];
    const asked = all.filter((f) => f.verdict === 'question').at(-1);
    return asked ? asked.text : all.slice(-RECENT_THEM).map((f) => f.text).join(' ');
  }

  private noQuestion(): AnswerReader {
    const text = msg(this.snapshot.language, 'no_question'); let closed = false;
    return { async *[Symbol.asyncIterator]() { if (!closed) yield text; }, close() { closed = true; } };
  }

  private startAuto(question: string, marks: { speechEnd: number; pause?: number; decision: number }, early = false,
    questionEndMono?: number): void {
    if (this.desktop) {
      const source = this.desktopQuestion;
      if (early || !source || source.text !== question) return;
      if (this.desktopLastAnswer?.sourceQuestionId === source.id) return;
      const run = this.newRun('auto', question, 'streaming');
      run.sourceQuestionId = source.id; run.questionEndMono = questionEndMono ?? source.endedMono; run.confirmed = true;
      Object.assign(run.turn.marks, marks);
      const previous = this.visible; this.visible = run; this.desktopLastAnswer = run;
      if (previous) this.finish(previous, 'superseded');
      this.requestEvent(run); this.generation(run);
      return;
    }
    if (this.prep.hidden) this.displaceHidden('cancelled');
    const run = this.newRun('auto', question, 'preparing');
    run.questionEndMono = questionEndMono;
    Object.assign(run.turn.marks, marks);
    this.prep.hidden = run;
    if (!early) this.confirm(run);
    this.generation(run);
  }

  /** The announce: the hidden turn becomes the answer to the closed utterance; its request event goes out now. */
  private confirm(run: Run): void {
    run.confirmed = true;
    run.turn.announce();
    if (run.turn.state === 'finished') {
      // the model was faster than the confirmation: the held answer waits for a reader from now on
      run.turn.marks.confirm = Date.now();
      if (run.held) this.armHold(run);
    }
    this.requestEvent(run);
  }

  /** A pause of the interviewer: a preparation starts, the confirm timer runs. */
  private onPause(rec: LaneRec, p: { text: string; speechEndAt: number }): void {
    if (!this.deps.config.earlyStart || this.prep.isPendingText(p.text)) return;
    this.prep.cancel('replaced');
    this.prep.armTimer(this.deps.config.confirmTimerMs, () => rec.audio.commit());
    if (!this.autoAnswer) return;
    const now = Date.now();
    const marks = { speechEnd: p.speechEndAt, pause: now, decision: now };
    const verdict = judge(p.text, this.recentThem()).verdict;
    if (verdict === 'question') this.startAuto(p.text, marks, true);
    else if (this.canCheck(p.text)) this.beginCheck(p.text, marks);
  }

  /** A new request of the client: becomes the visible turn, displacing the visible and the hidden one. */
  private start(kind: 'ask' | 'text' | 'screenshot', question: string, now: number, images: ImageIn[] = [], options?: AnswerReaderOptions): AnswerReader {
    const run = this.newRun(kind, question, 'streaming');
    run.turn.marks.decision = now;
    if (this.prep.hidden) this.displaceHidden('superseded');
    const reader = this.makeVisible(run, options);
    if (kind === 'screenshot' && !this.desktop) this.saveImages(run, images); else this.requestEvent(run);
    this.generation(run, images);
    return reader;
  }

  private makeVisible(run: Run, options?: AnswerReaderOptions): AnswerReader {
    const prev = this.visible;
    this.visible = run;
    if (prev && prev !== run) this.finish(prev, 'superseded');
    const reader = run.turn.attach(options);
    if (run.held) this.releaseHeld(run);
    return reader;
  }

  /** The hidden turn is replaced by another one before anyone took it. */
  private displaceHidden(outcome: 'cancelled' | 'superseded'): void {
    const h = this.prep.hidden!;
    this.prep.hidden = null;
    if (h.held) this.settleHeld(h, outcome);
    else this.finish(h, outcome);
  }

  /** A reader took a held turn: its answer goes out with the real outcome, after the attach set the client mark. */
  private releaseHeld(run: Run): void {
    const h = run.held!;
    this.clearHold(run);
    if (h.outcome === 'done' || h.outcome === 'cut') capped(this.qa, { question: run.turn.question, answer: h.text });
    this.pushAnswer(run, h.outcome, h.text);
  }

  /** A held turn ends without a reader: the answer event goes out with `outcome`, no qa entry. */
  private settleHeld(run: Run, outcome: AnswerOutcome): void {
    const h = run.held!;
    this.clearHold(run);
    if (this.prep.hidden === run) this.prep.hidden = null;
    this.pushAnswer(run, outcome, h.text);
  }

  private clearHold(run: Run): void {
    run.held = null;
    if (run.holdTimer) { clearTimeout(run.holdTimer); run.holdTimer = null; }
  }

  private saveImages(run: Run, images: ImageIn[]): void {
    const saving = run.saving = new Saving({ core: this.deps.core, meetingId: this.id, images, log: this.deps.log });
    this.savings.add(saving);
    saving.onDone((keys) => { this.savings.delete(saving); this.requestEvent(run, keys); });
  }

  private newRun(kind: RequestKind, question: string, state: 'preparing' | 'streaming'): Run {
    const run: Run = {
      kind, ac: new AbortController(), model: (kind === 'screenshot' ? this.snapshot.models.vision : this.snapshot.models.text).primary.key, fallbackIndex: 0, usage: null, confirmed: false, silent: false, held: null, holdTimer: null, saving: null, sourceQuestionId: '', desktopStarted: false,
      turn: new Turn({ kind, question, state, config: this.deps.config, onAbandoned: () => this.finish(run, 'cancelled') }),
    };
    this.live.add(run);
    return run;
  }

  private requestEvent(run: Run, fileKeys: string[] = []): void {
    if (this.desktop && !run.desktopStarted) {
      run.desktopStarted = true;
      this.desktop.onEvent({ kind: 'turnStarted', turnId: run.turn.id, sourceQuestionId: run.sourceQuestionId,
        questionText: run.turn.question, requestKind: run.kind });
    }
    this.emit({ type: 'request', turnId: run.turn.id, kind: run.kind, text: run.turn.question, fileKeys,
      ...(this.desktop ? { sourceQuestionId: run.sourceQuestionId } : {}) });
  }

  private generation(run: Run, images: ImageIn[] = []): void {
    if (this.desktop) {
      if (!this.desktop.canServe()) { this.finish(run, 'cancelled'); return; }
      const lookup = this.deps.desktopSearchDocuments;
      const meter = this.deps.meter;
      const search: typeof lookup = lookup && meter ? (...args) => meter.run(() => lookup(...args)) : lookup;
      const query = run.turn.question.trim();
      if (!query || !search) {
        this.generateAnswer(run, images, undefined, [], query ? 'unavailable' : 'not_requested');
        return;
      }
      void searchDesktopDocumentsWithinBudget(search, this.userId, this.id, query, run.ac.signal, this.deps.config.documentSearchMs)
        .then(({ fragments, available }) => {
          if (!this.closed && !run.ac.signal.aborted) {
            this.generateAnswer(run, images, undefined, fragments, available ? 'no_match' : 'unavailable');
          }
        });
      return;
    }
    const search = this.deps.searchDocuments;
    const query = run.turn.question.trim();
    if (!search || !query || run.kind === 'screenshot') {
      this.generateAnswer(run, images);
      return;
    }
    void searchWithinBudget(search, this.id, query, run.ac.signal, this.deps.config.documentSearchMs)
      .then((documents) => {
        if (!run.ac.signal.aborted) this.generateAnswer(run, images, documents);
      });
  }

  private generateAnswer(run: Run, images: ImageIn[], documents?: string[], desktopDocuments?: DesktopDocumentFragment[],
    materialsStatus?: DesktopMaterialsStatus): void {
    const { turn } = run;
    const desktop = this.desktop;
    if (desktop && !desktop.canServe()) { this.finish(run, 'cancelled'); return; }
    const req = {
      snapshot: this.snapshot, transcript: this.feed.map(({ lane, text }) => ({ lane, text })), qa: [...this.qa],
      question: turn.question, images, prompts: this.deps.prompts, config: this.deps.config, documents, desktopDocuments,
    };
    const body = buildRequest({ ...req, kind: run.kind === 'screenshot' ? 'screenshot' : run.kind === 'text' ? 'manual' : 'auto' });
    if (this.desktop) {
      run.materials = body.materials;
      run.materialsStatus = body.materials.length ? 'included' : materialsStatus;
    }
    const starts: number[] = [];
    const dispatch: number[] = [];
    const hooks = {
      onRequest: (m: TextModel, i: number): void => {
        // Publish inclusion only when the budgeted request is actually being sent to a model.
        if (this.desktop && turn.marks.request === undefined) this.desktop.onEvent({ kind: 'turnMaterials', turnId: turn.id,
          sourceQuestionId: run.sourceQuestionId, materials: run.materials, materialsStatus: run.materialsStatus });
        dispatch[i] = performance.now();
        starts[i] = Date.now(); run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i];
      },
      onFirst: (m: TextModel, i: number): void => {
        // index -1 is the short answer of a dual turn: it is not the detailed model's latency, so it marks nothing
        if (i < 0) return;
        run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i];
        turn.marks.modelFirst ??= Date.now();
        run.firstVisibleClock = performance.now();
        run.visibleCharacters = 0;
        if (dispatch[i] !== undefined && m.provider !== 'fake' && m.provider !== 'codex-local') {
          turn.marks.firstTokenMs = Math.max(0, Math.round(run.firstVisibleClock - dispatch[i]!));
        }
        if (run.questionEndMono !== undefined && m.provider !== 'fake' && m.provider !== 'codex-local') {
          run.answerAfterQuestionMs = Math.max(0, Math.round(run.firstVisibleClock - run.questionEndMono));
        }
        const fallbackReason = i > 0 ? run.fallbackReason ?? 'deadline' : undefined;
        this.lastMetrics = {
          turnId: turn.id,
          model: m.key,
          fallbackIndex: i,
          ...(fallbackReason !== undefined ? { fallbackReason } : {}),
          ...(turn.marks.firstTokenMs !== undefined ? { ttftMs: turn.marks.firstTokenMs } : {}),
          ...(run.answerAfterQuestionMs !== undefined ? { answerAfterQuestionMs: run.answerAfterQuestionMs } : {}),
          boundary: 'node-monotonic-local',
        };
        if (run.desktopStarted) this.desktop?.onEvent({ kind: 'answerRoute', turnId: turn.id,
          sourceQuestionId: run.sourceQuestionId, model: m.key, fallbackIndex: i, ttftMs: turn.marks.firstTokenMs,
          fallbackReason });
      },
      onDelta: (t: string, section?: AnswerSectionName): void => {
        if (turn.state === 'finished' || (desktop && !desktop.canServe())) return;
        const parts = t === DUAL_SEPARATOR ? [t] : splitStreamingDelta(t);
        for (const part of parts) {
          if (desktop && !desktop.canServe()) return;
          if (section === 'detail' && run.visibleCharacters !== undefined) run.visibleCharacters += Array.from(part).length;
          const partIndex = turn.push(part, section);
          if (run.desktopStarted && section && part) this.desktop?.onEvent({ kind: 'answerDelta', turnId: turn.id,
            sourceQuestionId: run.sourceQuestionId, textDelta: part, section, partIndex });
        }
      },
      onSectionEnd: (section: AnswerSectionName, outcome: 'done' | 'cut'): void => { this.endSection(run, section, outcome); },
      onFailure: (m: TextModel, i: number, err: unknown): void => {
        const error = err instanceof Error ? err.constructor.name : typeof err;
        if (i >= 0) run.fallbackReason = error === 'FirstTokenTimeout' ? 'deadline'
          : error === 'ProviderCooldown' ? 'cooldown' : error === 'EmptyStreamError' ? 'empty' : 'provider';
        this.deps.log.warn({ meetingId: this.id, model: m.key, fallbackIndex: i, error }, 'text model failed');
        this.emit({ type: 'service', kind: 'provider_error', data: { model: m.key, fallbackIndex: i, error } });
      },
    };
    const choice = run.kind === 'screenshot' ? this.snapshot.models.vision : this.snapshot.models.text;
    let answerSections: TextProvider['answerSections'];
    if (desktop && !this.deps.meter) {
      try {
        const provider = this.deps.text(choice.primary.provider);
        answerSections = provider.answerSections?.bind(provider);
      } catch { /* The regular generation path still handles unavailable providers and fallbacks. */ }
    }
    const common = { providers: this.deps.text, canServe: desktop?.canServe,
      signal: run.ac.signal, raceOnDeadline: this.deps.config.raceOnDeadline, hooks, meter: this.deps.meter?.text };
    const dualRequested = !answerSections && this.snapshot.settings.dualAnswer && (run.kind === 'auto' || run.kind === 'ask');
    const budget = this.deps.config.llmBudget;
    const dual = dualRequested;
    void (dual
      ? generateDual({
        ...common, main: { choice, body, budget }, boundShortWait: Boolean(desktop),
        short: {
          model: this.snapshot.models.fast,
          body: { ...buildRequest({ ...req, kind: 'short' }), maxTokens: this.deps.config.shortMaxTokens },
        },
      })
      : generate({ ...common, choice, body, answerSections, budget, modelKind: run.kind === 'screenshot' ? 'vision' : 'text' })
    ).then((r) => {
      if (desktop && !desktop.canServe()) { this.finish(run, 'cancelled'); return; }
      run.model = r.model; run.fallbackIndex = r.fallbackIndex; run.usage = r.usage;
      if (r.outcome === 'done') this.finish(run, 'done');
      else if (r.outcome === 'cut') this.finish(run, 'cut', msg(this.snapshot.language, 'cut'));
      else if (r.outcome === 'failed') this.finish(run, 'failed', msg(this.snapshot.language, 'exhausted'));
      else this.finish(run, 'cancelled');
    }, () => this.finish(run, 'failed', msg(this.snapshot.language, 'exhausted')));
  }

  private finish(run: Run, outcome: AnswerOutcome, tail?: string): void {
    if (run.turn.state === 'finished') return;
    const answer = run.turn.text;
    for (const section of run.turn.answerSections(outcome)) this.endSection(run, section.section, section.outcome);
    const visibleMs = run.firstVisibleClock === undefined ? 0 : performance.now() - run.firstVisibleClock;
    const charactersPerSecond = outcome === 'done' && run.turn.marks.firstTokenMs !== undefined
      && visibleMs >= 1 && run.visibleCharacters ? Math.round(run.visibleCharacters * 1000 / visibleMs) : undefined;
    if (run.desktopStarted) this.desktop?.onEvent({ kind: 'turnEnded', turnId: run.turn.id,
      sourceQuestionId: run.sourceQuestionId, outcome, model: run.model, fallbackIndex: run.fallbackIndex,
      ttftMs: run.turn.marks.firstTokenMs, charactersPerSecond,
      fallbackReason: run.fallbackIndex > 0 ? run.fallbackReason ?? 'deadline' : undefined });
    run.turn.finish(outcome, tail);
    run.ac.abort();
    this.live.delete(run);
    if (this.prep.hidden === run && outcome !== 'cancelled' && outcome !== 'superseded') {
      // nobody has taken the announced turn: hold the answer back until a reader attaches or the window passes
      run.held = { outcome, text: answer };
      if (run.confirmed) this.armHold(run);
      return;
    }
    if (this.prep.hidden === run) this.prep.hidden = null;
    if (run.silent) return;
    if (outcome === 'done' || outcome === 'cut') capped(this.qa, { question: run.turn.question || SCREENSHOT_QUESTION, answer });
    this.pushAnswer(run, outcome, answer);
  }

  private endSection(run: Run, section: AnswerSectionName, outcome: AnswerOutcome): void {
    if (run.turn.state === 'finished' || !run.turn.endSection(section, outcome)) return;
    if (run.desktopStarted) this.desktop?.onEvent({ kind: 'sectionEnded', turnId: run.turn.id,
      sourceQuestionId: run.sourceQuestionId, section, outcome });
  }

  /** The announce window of a finished hidden turn counts from the announce. */
  private armHold(run: Run): void {
    const left = (run.turn.marks.confirm ?? Date.now()) + this.deps.config.announceTtlMs - Date.now();
    run.holdTimer = setTimeout(() => { run.holdTimer = null; this.settleHeld(run, 'cancelled'); }, Math.max(0, left));
  }

  private pushAnswer(run: Run, outcome: AnswerOutcome, text: string): void {
    const event = { type: 'answer' as const, turnId: run.turn.id, model: run.model, fallbackIndex: run.fallbackIndex, text, outcome, marks: { ...run.turn.marks }, usage: run.usage,
      ...(this.desktop ? { materials: run.turn.marks.request !== undefined ? run.materials ?? [] : [],
        sections: run.turn.answerSections(outcome),
        materialsStatus: run.turn.marks.request !== undefined ? run.materialsStatus ?? 'unavailable' : 'not_requested' as const } : {}) };
    if (run.saving) run.saving.onDone(() => this.emit(event)); else this.emit(event); // after the request event
  }

  private emit(e: WithoutMeeting<MeetingEventInput>): void {
    this.deps.sink.push({ ...e, meetingId: this.id } as MeetingEventInput);
  }
}
