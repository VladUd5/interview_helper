import { randomUUID } from 'node:crypto';
import type { AnswerOutcome, Lane, MeetingEvent, MeetingEventInput, RequestKind, Snapshot, Verdict } from '@ia/shared';
import { classify } from './classifier.js';
import { judge, normalizeText } from './detector.js';
import type { EngineDeps } from './deps.js';
import { EngineError, type AnswerReader, type ImageIn, type LaneHandle, type UtteranceOut } from './engine.js';
import { generate } from './generation.js';
import { AudioLane } from './lane.js';
import { CheckGate } from './prep.js';
import { msg } from './messages.js';
import { buildRequest, type QaPair, type TranscriptItem } from './prompt.js';
import { Turn } from './turn.js';

const FEED_LIMIT = 500;
const RECENT_THEM = 3;
const MINUTE_MS = 60_000;

interface FeedItem extends TranscriptItem { verdict: Verdict | null }
interface Stream { onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void }
interface Closed { u: ClosedUtterance; pauseAt: number | null; started: boolean }
interface ClosedUtterance { text: string; confidence: number; startSec: number; endSec: number; speechEndAt: number }
/** `queue`: closed utterances not yet handed out, in order; the first may wait for the model check. */
interface LaneRec { audio: AudioLane; stream: Stream | null; pauseAt: number | null; queue: Closed[] }
interface Run {
  turn: Turn; ac: AbortController; model: string; fallbackIndex: number;
  kind: RequestKind; usage: { in: number; out: number } | null;
  /** False while the hidden turn is only a preparation: no request event yet, new words cancel it silently. */
  confirmed: boolean;
  /** Cancelled preparation: it ends without an answer event. */
  silent: boolean;
  /** A finished hidden turn nobody has taken yet: its answer event and qa entry wait for the announce window. */
  held: { outcome: AnswerOutcome; text: string } | null; holdTimer: NodeJS.Timeout | null;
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
  private hidden: Run | null = null;
  private confirmTimer: NodeJS.Timeout | null = null;
  private readonly gate = new CheckGate();
  private visible: Run | null = null;
  private readonly live = new Set<Run>();
  private asks: number[] = [];
  private closed = false;

  constructor(a: { snapshot: Snapshot; autoAnswer: boolean; deps: EngineDeps; history?: MeetingEvent[] }) {
    this.snapshot = a.snapshot; this.deps = a.deps; this.autoAnswer = a.autoAnswer;
    this.id = a.snapshot.meetingId; this.userId = a.snapshot.userId;
    this.restore(a.history ?? []);
    this.warmProviders();
  }

  /** Opens connections of the providers of this meeting's text, vision and fast models ahead of the first request; never awaited, never throws. */
  private warmProviders(): void {
    const { text, vision, fast } = this.snapshot.models;
    const providers = new Set([text.primary, ...text.fallbacks, vision.primary, ...vision.fallbacks, fast].map((m) => m.provider));
    for (const name of providers) {
      try { this.deps.text(name).warm?.()?.catch(() => {}); } catch (e) {
        // registry messages name the missing variable and never hold a key value; this is the only place the operator sees them
        this.deps.log.warn({ meetingId: this.id, provider: name, error: e instanceof Error ? e.message : typeof e }, 'text provider is not configured');
      }
    }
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

  setAutoAnswer(on: boolean): void { this.autoAnswer = on; }

  streamCount(): number { return [...this.lanes.values()].filter((l) => l.stream).length; }

  ask(text: string, images: ImageIn[]): AnswerReader {
    if (this.closed) throw new EngineError('session_not_active', 'Session is not active');
    const now = Date.now();
    this.asks = this.asks.filter((t) => now - t < MINUTE_MS);
    if (this.asks.length >= this.deps.config.asksPerMinute) throw new EngineError('limit', 'Слишком много запросов (limit)');
    if (images.length > 0) throw new EngineError('bad_request', 'images are not supported yet');
    this.asks.push(now);

    const n = normalizeText(text);
    const same = (run: Run): boolean => n === '' || n === normalizeText(run.turn.question);
    if (this.hidden && !this.hidden.confirmed) this.dropPrep('replaced');
    this.gate.abort();
    if (this.hidden && same(this.hidden)) {
      const run = this.hidden;
      this.hidden = null;
      return this.makeVisible(run);
    }
    if (this.visible?.kind === 'auto' && this.visible.turn.canAttach(now) && same(this.visible)) return this.visible.turn.attach();
    if (n !== '') return this.start('text', text, now);
    const question = this.pickQuestion();
    if (question === '') return this.noQuestion();
    return this.start('ask', question, now);
  }

  close(err?: EngineError): void {
    if (this.closed) return;
    this.closed = true;
    this.clearConfirmTimer();
    if (this.hidden && !this.hidden.confirmed) this.dropPrep(null);
    this.gate.abort();
    this.flushWaiting();
    if (this.hidden?.held) { const h = this.hidden; this.hidden = null; this.settleHeld(h, 'cancelled'); }
    for (const rec of this.lanes.values()) { rec.audio.close(); if (rec.stream) { const s = rec.stream; rec.stream = null; this.end(s, err); } }
    for (const run of [...this.live]) this.finish(run, 'cancelled');
  }

  private end(s: Stream, err?: EngineError): void {
    try { s.onEnd(err); } catch { /* a broken client stream must not stop the close */ }
  }

  private openLane(lane: Lane): LaneRec {
    const rec: LaneRec = { audio: undefined as unknown as AudioLane, stream: null, pauseAt: null, queue: [] };
    rec.audio = new AudioLane({
      lane, provider: this.deps.speech, model: this.snapshot.models.speech, language: this.snapshot.language,
      terms: this.snapshot.context.terms, config: this.deps.config,
      events: {
        draft: () => { if (lane === 'them') this.onNewWords(); },
        pause: (p) => { rec.pauseAt = Date.now(); if (lane === 'them') this.onPause(rec, p); },
        utterance: (u) => { rec.queue.push({ u, pauseAt: rec.pauseAt, started: false }); rec.pauseAt = null; this.drain(lane, rec); },
        reconnect: (attempt) => this.emit({ type: 'service', kind: 'lane_reconnect', data: { lane, attempt } }),
      },
    });
    return rec;
  }

  /** Hands out the closed utterances in order; one waits while the model check of its text runs. */
  private drain(lane: Lane, rec: LaneRec): void {
    for (let item = rec.queue[0]; item && !this.closed; item = rec.queue[0]) {
      if (!item.started) { item.started = true; if (lane === 'them') this.checkOnClose(item); }
      if (lane === 'them' && this.gate.pendingFor(item.u.text)) return;
      rec.queue.shift();
      this.onUtterance(lane, rec, item);
    }
  }

  /** On close the utterances still waiting for a check reach the feed with the verdict of the rules, no auto-answer. */
  private flushWaiting(): void {
    for (const [lane, rec] of this.lanes) {
      for (const { u } of rec.queue.splice(0)) {
        const verdict = lane === 'them' ? judge(u.text, this.recentThem()).verdict : null;
        this.emit({ type: 'utterance', lane, text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict });
        capped(this.feed, { lane, text: u.text, verdict });
      }
    }
  }

  /** Without an early start the check of an uncertain utterance begins when it closes, with its preparation. */
  private checkOnClose(item: Closed): void {
    if (this.deps.config.earlyStart || !this.canCheck(item.u.text)) return;
    this.beginCheck(item.u.text, { speechEnd: item.u.speechEndAt, pause: item.pauseAt ?? undefined, decision: Date.now() });
  }

  /** A closed utterance of the interviewer is waiting for the answer of its check. */
  private closedWaiting(): boolean {
    const head = this.lanes.get('them')?.queue[0];
    return head !== undefined && this.gate.pendingFor(head.u.text);
  }

  private canCheck(text: string): boolean {
    return this.autoAnswer && this.deps.config.classifierEnabled && judge(text, this.recentThem()).verdict === 'unsure' && this.gate.answer(text) === null;
  }

  /** An uncertain utterance: the answer preparation and the model check start together. */
  private beginCheck(text: string, marks: { speechEnd: number; pause?: number; decision: number }): void {
    this.startAuto(text, marks, true);
    const run = this.hidden!;
    const { classifierTimeoutMs: timeoutMs } = this.deps.config;
    this.gate.start(text, (signal) => classify({ text, fast: this.snapshot.models.fast, providers: this.deps.text, prompts: this.deps.prompts, timeoutMs, signal }),
      (yes) => {
        if (this.hidden !== run || run.confirmed) return;
        if (yes) run.turn.marks.decision = Date.now(); else this.dropPrep('classifier');
      },
      () => { const rec = this.lanes.get('them'); if (rec) this.drain('them', rec); });
  }

  private onUtterance(lane: Lane, rec: LaneRec, { u, pauseAt }: Closed): void {
    const decision = Date.now();
    const prep = lane === 'them' ? this.takePrep(u.text) : null;
    let verdict: Verdict | null = null;
    let questionConfidence = 0;
    if (lane === 'them') {
      const j = judge(u.text, this.recentThem());
      verdict = j.verdict === 'unsure' && this.gate.answer(u.text) === true ? 'question' : j.verdict; questionConfidence = j.confidence;
      this.gate.forget();
    }
    this.emit({ type: 'utterance', lane, text: u.text, confidence: u.confidence, startSec: u.startSec, endSec: u.endSec, verdict });
    capped(this.feed, { lane, text: u.text, verdict });
    const auto = prep !== null || (lane === 'them' && this.autoAnswer && verdict === 'question');
    if (prep) this.confirm(prep);
    else if (auto) this.startAuto(u.text, { speechEnd: u.speechEndAt, pause: pauseAt ?? undefined, decision });
    rec.stream?.onUtterance({
      id: randomUUID(), meetingId: this.id, lane, text: u.text, confidence: u.confidence, startSec: u.startSec,
      endSec: u.endSec, verdict, questionConfidence, autoTriggered: auto,
    });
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
    const text = msg(this.snapshot.language, 'no_question');
    let closed = false;
    return { async *[Symbol.asyncIterator]() { if (!closed) yield text; }, close() { closed = true; } };
  }

  private startAuto(question: string, marks: { speechEnd: number; pause?: number; decision: number }, early = false): void {
    if (this.hidden) this.displaceHidden('cancelled');
    const run = this.newRun('auto', question, 'preparing');
    Object.assign(run.turn.marks, marks);
    this.hidden = run;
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
    if (!this.deps.config.earlyStart) return;
    const prep = this.hidden && !this.hidden.confirmed ? this.hidden : null;
    if (prep && normalizeText(p.text) === normalizeText(prep.turn.question)) return;
    this.clearConfirmTimer();
    if (prep) this.dropPrep('replaced');
    this.gate.abort();
    this.confirmTimer = setTimeout(() => { this.confirmTimer = null; rec.audio.commit(); }, this.deps.config.confirmTimerMs);
    if (!this.autoAnswer) return;
    const now = Date.now();
    const marks = { speechEnd: p.speechEndAt, pause: now, decision: now };
    const verdict = judge(p.text, this.recentThem()).verdict;
    if (verdict === 'question') this.startAuto(p.text, marks, true);
    else if (this.canCheck(p.text)) this.beginCheck(p.text, marks);
  }

  /** New words of the interviewer: the preparation is void. */
  private onNewWords(): void {
    this.clearConfirmTimer();
    if (this.closedWaiting()) return; // the new words belong to the next utterance; the closed one keeps waiting for its check
    if (this.hidden && !this.hidden.confirmed) this.dropPrep('speech');
    this.gate.abort(); this.gate.forget();
  }

  /** The utterance closed: the preparation of the same text is taken for announce, a different one is dropped. */
  private takePrep(text: string): Run | null {
    this.clearConfirmTimer();
    const prep = this.hidden && !this.hidden.confirmed ? this.hidden : null;
    if (!prep) return null;
    if (this.autoAnswer && normalizeText(text) === normalizeText(prep.turn.question)) return prep;
    this.dropPrep('speech');
    return null;
  }

  private clearConfirmTimer(): void {
    if (this.confirmTimer) { clearTimeout(this.confirmTimer); this.confirmTimer = null; }
  }

  /** Ends the hidden preparation before the announce: no answer event; `reason` goes to the feed (null on close). */
  private dropPrep(reason: string | null): void {
    const run = this.hidden!;
    this.hidden = null;
    run.silent = true;
    if (run.held) this.clearHold(run); else this.finish(run, 'cancelled');
    if (reason) this.emit({ type: 'service', kind: 'prep_cancelled', data: { reason } });
  }

  /** A new request of the client: becomes the visible turn, displacing the visible and the hidden one. */
  private start(kind: 'ask' | 'text', question: string, now: number): AnswerReader {
    const run = this.newRun(kind, question, 'streaming');
    run.turn.marks.decision = now;
    if (this.hidden) this.displaceHidden('superseded');
    const reader = this.makeVisible(run);
    this.requestEvent(run);
    this.generation(run);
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
    const h = this.hidden!;
    this.hidden = null;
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
    if (this.hidden === run) this.hidden = null;
    this.pushAnswer(run, outcome, h.text);
  }

  private clearHold(run: Run): void {
    run.held = null;
    if (run.holdTimer) { clearTimeout(run.holdTimer); run.holdTimer = null; }
  }

  private newRun(kind: RequestKind, question: string, state: 'preparing' | 'streaming'): Run {
    const run: Run = {
      kind, ac: new AbortController(), model: this.snapshot.models.text.primary.key, fallbackIndex: 0, usage: null, confirmed: false, silent: false, held: null, holdTimer: null,
      turn: new Turn({ kind, question, state, config: this.deps.config, onAbandoned: () => this.finish(run, 'cancelled') }),
    };
    this.live.add(run);
    return run;
  }

  private requestEvent(run: Run): void {
    this.emit({ type: 'request', turnId: run.turn.id, kind: run.kind, text: run.turn.question, fileKeys: [] });
  }

  private generation(run: Run): void {
    const { turn } = run;
    const body = buildRequest({
      kind: run.kind === 'text' ? 'manual' : 'auto', snapshot: this.snapshot,
      transcript: this.feed.map(({ lane, text }) => ({ lane, text })), qa: [...this.qa],
      question: turn.question, images: [], prompts: this.deps.prompts, config: this.deps.config,
    });
    const starts: number[] = [];
    void generate({
      choice: this.snapshot.models.text, body, providers: this.deps.text, signal: run.ac.signal, raceOnDeadline: this.deps.config.raceOnDeadline,
      hooks: {
        onRequest: (m, i) => { starts[i] = Date.now(); run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i]; },
        onFirst: (m, i) => { run.model = m.key; run.fallbackIndex = i; turn.marks.request = starts[i]; turn.marks.modelFirst = Date.now(); },
        onDelta: (t) => turn.push(t),
        onFailure: (m, i, err) => {
          const error = err instanceof Error ? err.constructor.name : typeof err;
          this.deps.log.warn({ meetingId: this.id, model: m.key, fallbackIndex: i, error }, 'text model failed');
          this.emit({ type: 'service', kind: 'provider_error', data: { model: m.key, fallbackIndex: i, error } });
        },
      },
    }).then((r) => {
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
    if (this.hidden === run && outcome !== 'cancelled' && outcome !== 'superseded') {
      // nobody has taken the announced turn: hold the answer back until a reader attaches or the window passes
      run.held = { outcome, text: answer };
      if (run.confirmed) this.armHold(run);
      return;
    }
    if (this.hidden === run) this.hidden = null;
    if (run.silent) return;
    if (outcome === 'done' || outcome === 'cut') capped(this.qa, { question: run.turn.question, answer });
    this.pushAnswer(run, outcome, answer);
  }

  /** The announce window of a finished hidden turn counts from the announce. */
  private armHold(run: Run): void {
    const left = (run.turn.marks.confirm ?? Date.now()) + this.deps.config.announceTtlMs - Date.now();
    run.holdTimer = setTimeout(() => { run.holdTimer = null; this.settleHeld(run, 'cancelled'); }, Math.max(0, left));
  }

  private pushAnswer(run: Run, outcome: AnswerOutcome, text: string): void {
    this.emit({
      type: 'answer', turnId: run.turn.id, model: run.model, fallbackIndex: run.fallbackIndex, text,
      outcome, marks: { ...run.turn.marks }, usage: run.usage,
    });
  }

  private emit(e: WithoutMeeting<MeetingEventInput>): void {
    this.deps.sink.push({ ...e, meetingId: this.id } as MeetingEventInput);
  }

  private restore(history: MeetingEvent[]): void {
    const questions = new Map<string, string>();
    for (const e of history) {
      if (e.type === 'utterance') capped(this.feed, { lane: e.lane, text: e.text, verdict: e.verdict });
      else if (e.type === 'request') questions.set(e.turnId, e.text);
      else if (e.type === 'answer' && (e.outcome === 'done' || e.outcome === 'cut') && questions.has(e.turnId)) {
        capped(this.qa, { question: questions.get(e.turnId)!, answer: e.text });
      }
    }
  }
}
