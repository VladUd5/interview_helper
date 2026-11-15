import type { Logger } from 'pino';
import type { MeetingEvent, Snapshot, Lane, Verdict } from '@ia/shared';
import type { TextProviders } from '../providers/text.js';
import { SCREENSHOT_QUESTION } from './prompt.js';

/** Opens connections of the providers of the meeting's text, vision and fast models ahead of the first request; never awaited, never throws. */
export function warmProviders(snapshot: Snapshot, providers: TextProviders, log: Logger): void {
  const { text, vision, fast } = snapshot.models;
  const names = new Set([text.primary, ...text.fallbacks, vision.primary, ...vision.fallbacks, fast].map((m) => m.provider));
  for (const name of names) {
    try { providers(name).warm?.()?.catch(() => {}); } catch (e) {
      // registry messages name the missing variable and never hold a key value; this is the only place the operator sees them
      log.warn({ meetingId: snapshot.meetingId, provider: name, error: e instanceof Error ? e.message : typeof e }, 'text provider is not configured');
    }
  }
}

/** Feeds the stored events of a resumed meeting to the feed and the question-answer pairs. */
export function replay(history: MeetingEvent[], on: {
  utterance(e: { lane: Lane; text: string; verdict: Verdict | null }): void;
  qa(pair: { question: string; answer: string }): void;
}): void {
  const questions = new Map<string, string>();
  for (const e of history) {
    if (e.type === 'utterance') on.utterance(e);
    else if (e.type === 'request') questions.set(e.turnId, e.text || SCREENSHOT_QUESTION);
    else if (e.type === 'answer' && (e.outcome === 'done' || e.outcome === 'cut') && questions.has(e.turnId)) {
      on.qa({ question: questions.get(e.turnId)!, answer: e.text });
    }
  }
}
