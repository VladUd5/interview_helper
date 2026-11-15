import { randomUUID } from 'node:crypto';
import type { AnswerOutcome, Lane, MeetingEvent, MeetingEventInput, RequestKind, Snapshot, TextModel, Verdict } from '@ia/shared';
import { classify } from './classifier.js';
import { judge, normalizeText } from './detector.js';
import type { EngineDeps } from './deps.js';
import { EngineError, type AnswerReader, type ImageIn, type LaneHandle, type UtteranceOut } from './engine.js';
import { checkImages, Saving } from './files.js';
import { generate, generateDual } from './generation.js';
import { replay, warmProviders } from './history.js';
import { AudioLane } from './lane.js';
import { Prep, type Closed } from './prep.js';
import { msg } from './messages.js';
import { buildRequest, SCREENSHOT_QUESTION, type QaPair, type TranscriptItem } from './prompt.js';
import { Turn } from './turn.js';

const FEED_LIMIT = 500;
const RECENT_THEM = 3;
const MINUTE_MS = 60_000;

interface FeedItem extends TranscriptItem { verdict: Verdict | null }
interface Stream { onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void }
interface LaneRec { audio: AudioLane; stream: Stream | null; pauseAt: number | null }
interface Run {
  turn: Turn; ac: AbortController; model: string; fallbackIndex: number;
  kind: RequestKind; usage: { in: number; out: number } | null;
  /** False while the hidden turn is only a preparation: no request event yet, new words cancel it silently. */
  confirmed: boolean;
  /** Cancelled preparation: it ends without an answer event. */
  silent: boolean;
  /** A finished hidden turn nobody has taken yet: its answer event and qa entry wait for the announce window. */
  held: { outcome: AnswerOutcome; text: string } | null; holdTimer: NodeJS.Timeout | null;
  /** Screenshot turn: the answer event waits for the request event, which waits for the files. */
  saving: Saving | null;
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
  private readonly feed: FeedItem[] = [];
  private readonly qa: QaPair[] = [];
  /** The pause-to-confirmation state of the interviewer lane; `prep.hidden` is the turn nobody has taken yet. */
  private readonly prep: Prep<Run, Closed>;
  private visible: Run | null = null;
  private readonly live = new Set<Run>();
  private readonly savings = new Set<Saving>();
  private asks: number[] = [];
  private closed = false;

  constructor(a: { snapshot: Snapshot; autoAnswer: boolean; deps: EngineDeps; history?: MeetingEvent[] }) {
    this.snapshot = a.snapshot; this.deps = a.deps; this.autoAnswer = a.autoAnswer;
    this.id = a.snapshot.meetingId; this.userId = a.snapshot.userId;
    this.prep = new Prep<Run, Closed>({
      discard: (run, reason) => {
        run.silent = true;
        if (run.held) this.clearHold(run); else this.finish(run, 'cancelled');
        if (reason) this.emit({ type: 'service', kind: 'prep_cancelled', data: { reason } });
      },
      begin: (item) => this.checkOnClose(item),
      deliver: (item) => { const rec = this.lanes.get('them'); if (rec) this.onUtterance('them', rec, item); },
    }, this.deps.log);
    replay(a.history ?? [], {
      utterance: (e) => capped(this.feed, { lane: e.lane, text: e.text, verdict: e.verdict }),
      qa: (pair) => capped(this.qa, pair),
    });
    warmProviders(this.snapshot, this.deps.text, this.deps.log);
  }

  attachLane(lane: Lane, onUtterance: (u: UtteranceOut) => void, onEnd: (err?: EngineError) => void): LaneHandle {
    if (this.closed) {
      this.end({ onUtterance, onEnd }, new EngineError('session_not_active', 'Session is not active'));
      return { audio: () => {}, close: () => {} };
    }
    let rec = this.lanes.get(lane);
    if (!rec) { rec = this.openLane(lane); this.lanes.set(lane, rec); }
    const lr = rec;
    const old = lr.stream;
    const stream: Stream = { onUtterance, onEnd };
    lr.stream = stream;
    if (old) { lr.audio.resetInput(); this.end(old); }
    return {
      audio: (pcm) => lr.audio.write(pcm),
      close: () => { if (lr.stream === stream) { lr.stream = null; } },
    };
  }

  setAutoAnswer(on: boolean): void {
    this.autoAnswer = on;
    if (!on) this.prep.cancel('auto_off'); // nothing is announced for an utterance whose preparation is still unannounced
  }

  streamCount(): number { return [...this.lanes.values()].filter((l) => l.stream).length; }

  ask(text: string, images: ImageIn[]): AnswerReader {
    if (this.closed) throw new EngineError('session_not_active', 'Session is not active');
    const now = Date.now();
    this.asks = this.asks.filter((t) => now - t < MINUTE_MS);
    if (this.asks.length >= this.deps.config.asksPerMinute) throw new EngineError('limit', 'Слишком много запросов (limit)');
    checkImages(images, this.deps.config);
    this.asks.push(now);
    this.prep.cancel('ask');
    if (images.length > 0) return this.start('screenshot', text, now, images);

    const n = normalizeText(text);
    const same = (run: Run): boolean => n === '' || n === normalizeText(run.turn.question);
    const taken = this.prep.hidden && same(this.prep.hidden) ? this.prep.hidden : null;
    if (taken) { this.prep.hidden = null; return this.makeVisible(taken); }
    if (this.visible?.kind === 'auto' && this.visible.turn.canAttach(now) && same(this.visible)) return this.visible.turn.attach();
    if (n !== '') return this.start('text', text, now);
    const question = this.pickQuestion();
    if (question === '') return this.noQuestion();
    return this.start('ask', question, now);
  }

  close(err?: EngineError): void {
    if (this.closed) return;
    this.closed = true;
    this.flushWaiting(this.prep.close());
    for (const s of this.savings) s.flush(); // the request events go out with the files stored so far
    if (this.prep.hidden?.held) { const h = this.prep.hidden; this.prep.hidden = null; this.settleHeld(h, 'cancelled'); }
    for (const rec of this.lanes.values()) { rec.audio.close(); if (rec.stream) { const s = rec.stream; rec.stream = null; this.end(s, err); } }
    for (const run of [...this.live]) this.finish(run, 'cancelled');
  }

  private end(s: Stream, err?: EngineError): void {
    try { s.onEnd(err); } catch { /* a broken client stream must not stop the close */ }
  }

  private openLane(lane: Lane): LaneRec {
    const rec: LaneRec = { audio: undefined as unknown as AudioLane, stream: null, pauseAt: null };
    rec.audio = new AudioLane({
      lane, provider: this.deps.speech, model: this.snapshot.models.speech, language: this.snapshot.language,
      terms: this.snapshot.context.terms, config: this.deps.config,
      events: {
        draft: () => { if (lane === 'them') this.prep.newWords(); },
        pause: (p) => { rec.pauseAt = Date.now(); if (lane === 'them') this.onPause(rec, p); },
        utterance: (u) => {
          const item = { u, pauseAt: rec.pauseAt, started: false };
          rec.pauseAt = null;
          if (lane === 'them') this.prep.enqueue(item); else this.onUtterance(lane, rec, item); // the interviewer's queue up behind a model check
        },
        reconnect: (attempt) => this.emit({ type: 'service', kind: 'lane_reconnect', data: { lane, attempt } }),
      },
    });
    return rec;
  }

  /** On close the utterances still waiting for a check reach the feed with the verdict of the rules, no auto-answer. */
  private flushWaiting(waiting: Closed[]): void {
    for (const { u } of waiting) {
      const verdict = judge(u.text, this.recentThem()).verdict;
      this.emit({ type: 'utterance', lane: 'them', text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict });
      capped(this.feed, { lane: 'them', text: u.text, verdict });
    }
  }

  /**
   * The check of an uncertain utterance that closes. Without an early start it begins here, with its preparation. With
   * one, the pause already started both, unless the closed text differs from the pause text: then that preparation and
   * its check are stale and the check starts over for the closed text.
   */
  private checkOnClose(item: Closed): void {
    if (!this.canCheck(item.u.text)) return;
    if (this.deps.config.earlyStart) {
      if (!this.prep.pending || this.prep.isPendingText(item.u.text)) return;
      this.prep.cancel('speech');
    }
    this.beginCheck(item.u.text, { speechEnd: item.u.speechEndAt, pause: item.pauseAt ?? undefined, decision: Date.now() });
  }

  private canCheck(text: string): boolean {
    return this.autoAnswer && this.deps.config.classifierEnabled && judge(text, this.recentThem()).verdict === 'unsure' && this.prep.gate.answer(text) === null;
  }

  /** An uncertain utterance: the answer preparation and the model check start together. */
  private beginCheck(text: string, marks: { speechEnd: number; pause?: number; decision: number }): void {
    this.startAuto(text, marks, true);
    const run = this.prep.hidden!;
    const { classifierTimeoutMs: timeoutMs } = this.deps.config;
    this.prep.check(run, text, (signal) => classify({ text, fast: this.snapshot.models.fast, providers: this.deps.text, prompts: this.deps.prompts, timeoutMs, signal, log: this.deps.log, meetingId: this.id }));
  }

  private onUtterance(lane: Lane, rec: LaneRec, { u, pauseAt }: Closed): void {
    const decision = Date.now();
    const prep = lane === 'them' ? this.prep.take(u.text, this.autoAnswer) : null;
    let verdict: Verdict | null = null;
    let questionConfidence = 0;
    if (lane === 'them') {
      const j = judge(u.text, this.recentThem());
      verdict = j.verdict === 'unsure' && this.prep.gate.answer(u.text) === true ? 'question' : j.verdict; questionConfidence = j.confidence;
      this.prep.gate.forget();
    }
    this.emit({ type: 'utterance', lane, text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict });
    capped(this.feed, { lane, text: u.text, verdict });
    const auto = prep !== null || (lane === 'them' && this.autoAnswer && verdict === 'question');
    if (prep) this.confirm(prep);
    else if (auto) this.startAuto(u.text, { speechEnd: u.speechEndAt, pause: pauseAt ?? undefined, decision });
    rec.stream?.onUtterance({
      id: randomUUID(), meetingId: this.id, lane, text: u.text, confidence: u.confidence, startSec: u.startSec,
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

  private startAuto(question: string, marks: { speechEnd: number; pause?: number; decision: number }, early = false): void {
    if (this.prep.hidden) this.displaceHidden('cancelled');
    const run = this.newRun('auto', question, 'preparing');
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
  private start(kind: 'ask' | 'text' | 'screenshot', question: string, now: number, images: ImageIn[] = []): AnswerReader {
    const run = this.newRun(kind, question, 'streaming');
    run.turn.marks.decision = now;
    if (this.prep.hidden) this.displaceHidden('superseded');
    const reader = this.makeVisible(run);
    if (kind === 'screenshot') this.saveImages(run, images); else this.requestEvent(run);
    this.generation(run, images);
    return reader;
  }

  private makeVisible(run: Run): AnswerReader {
    const prev = this.visible;
    this.visible = run;
    if (prev && prev !== run) this.finish(prev, 'superseded');
    const reader = run.turn.attach();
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
      kind, ac: new AbortController(), model: (kind === 'screenshot' ? this.snapshot.models.vision : this.snapshot.models.text).primary.key, fallbackIndex: 0, usage: null, confirmed: false, silent: false, held: null, holdTimer: null, saving: null,
      turn: new Turn({ kind, question, state, config: this.deps.config, onAbandoned: () => this.finish(run, 'cancelled') }),
    };
    this.live.add(run);
    return run;
  }

  private requestEvent(run: Run, fileKeys: string[] = []): void {
    this.emit({ type: 'request', turnId: run.turn.id, kind: run.kind, text: run.turn.question, fileKeys });
  }

  private generation(run: Run, images: ImageIn[] = []): void {
    const { turn } = run;
    const req = {
      snapshot: this.snapshot, transcript: this.feed.map(({ lane, text }) => ({ lane, text })), qa: [...this.qa],
      question: turn.question, images, prompts: this.deps.prompts, config: this.deps.config,
    };
    const body = buildRequest({ ...req, kind: run.kind === 'screenshot' ? 'screenshot' : run.kind === 'text' ? 'manual' : 'auto' });
    const starts: number[] = [];
    const hooks = {
      onRequest: (m: TextModel, i: number): void => { starts[i] = Date.now(); run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i]; },
      onFirst: (m: TextModel, i: number): void => {
        // index -1 is the short answer of a dual turn: it is not the detailed model's latency, so it marks nothing
        if (i < 0) return;
        run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i];
        turn.marks.modelFirst ??= Date.now();
      },
      onDelta: (t: string): void => turn.push(t),
      onFailure: (m: TextModel, i: number, err: unknown): void => {
        const error = err instanceof Error ? err.constructor.name : typeof err;
        this.deps.log.warn({ meetingId: this.id, model: m.key, fallbackIndex: i, error }, 'text model failed');
        this.emit({ type: 'service', kind: 'provider_error', data: { model: m.key, fallbackIndex: i, error } });
      },
    };
    const choice = run.kind === 'screenshot' ? this.snapshot.models.vision : this.snapshot.models.text;
    const common = { providers: this.deps.text, signal: run.ac.signal, raceOnDeadline: this.deps.config.raceOnDeadline, hooks };
    const dual = this.snapshot.settings.dualAnswer && (run.kind === 'auto' || run.kind === 'ask');
    void (dual
      ? generateDual({
        ...common, main: { choice, body },
        short: {
          model: this.snapshot.models.fast,
          body: { ...buildRequest({ ...req, kind: 'short' }), maxTokens: this.deps.config.shortMaxTokens },
        },
      })
      : generate({ ...common, choice, body })
    ).then((r) => {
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

  /** The announce window of a finished hidden turn counts from the announce. */
  private armHold(run: Run): void {
    const left = (run.turn.marks.confirm ?? Date.now()) + this.deps.config.announceTtlMs - Date.now();
    run.holdTimer = setTimeout(() => { run.holdTimer = null; this.settleHeld(run, 'cancelled'); }, Math.max(0, left));
  }

  private pushAnswer(run: Run, outcome: AnswerOutcome, text: string): void {
    const event = { type: 'answer' as const, turnId: run.turn.id, model: run.model, fallbackIndex: run.fallbackIndex, text, outcome, marks: { ...run.turn.marks }, usage: run.usage };
    if (run.saving) run.saving.onDone(() => this.emit(event)); else this.emit(event); // after the request event
  }

  private emit(e: WithoutMeeting<MeetingEventInput>): void {
    this.deps.sink.push({ ...e, meetingId: this.id } as MeetingEventInput);
  }
}
