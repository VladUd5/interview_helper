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

/** The auto-answer state kept in the stored service events: the later event wins; at equal times auto_answer takes priority. On by default. */
export function autoAnswerFrom(history: MeetingEvent[]): boolean {
  let on = true;
  let at = -Infinity;
  let explicit = false;
  for (const e of history) {
    if (e.type !== 'service' || e.at < at) continue;
    if (e.kind === 'meeting_open' && typeof e.data.autoAnswer === 'boolean' && !(e.at === at && explicit)) {
      on = e.data.autoAnswer; at = e.at; explicit = false;
    } else if (e.kind === 'auto_answer' && typeof e.data.on === 'boolean') {
      on = e.data.on; at = e.at; explicit = true;
    }
  }
  return on;
}
