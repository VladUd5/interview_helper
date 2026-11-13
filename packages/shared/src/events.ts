import { z } from 'zod';
import type { AnswerMarks, AnswerOutcome, Lane, RequestKind, Verdict } from './types.js';

interface Base { id: string; meetingId: string; at: number }
export type MeetingEvent = Base & (
  | { type: 'utterance'; lane: Lane; text: string; confidence: number; startSec: number; endSec: number; verdict: Verdict | null }
  | { type: 'request'; turnId: string; kind: RequestKind; text: string; fileKeys: string[] }
  | { type: 'answer'; turnId: string; model: string; fallbackIndex: number; text: string;
      outcome: AnswerOutcome; marks: AnswerMarks; usage: { in: number; out: number } | null }
  | { type: 'service'; kind: 'meeting_open' | 'meeting_close' | 'alive' | 'auto_answer' | 'lane_reconnect'
        | 'provider_error' | 'prep_cancelled'; data: Record<string, string | number | boolean> }
);
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** id and at are added by the node queue. */
export type MeetingEventInput = DistributiveOmit<MeetingEvent, 'id' | 'at'>;

const base = { id: z.string(), meetingId: z.string(), at: z.number() };
const laneSchema = z.enum(['me', 'them']);
const verdictSchema = z.enum(['question', 'not_question', 'unsure']);
const requestKindSchema = z.enum(['auto', 'ask', 'text', 'screenshot']);
const outcomeSchema = z.enum(['done', 'cut', 'cancelled', 'superseded', 'failed']);
const marksSchema = z.object({
  speechEnd: z.number().optional(), pause: z.number().optional(), decision: z.number().optional(),
  request: z.number().optional(), modelFirst: z.number().optional(), confirm: z.number().optional(),
  clientFirst: z.number().optional(), end: z.number().optional(),
});

export const meetingEventSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('utterance'), lane: laneSchema, text: z.string(),
    confidence: z.number(), startSec: z.number(), endSec: z.number(), verdict: verdictSchema.nullable() }),
  z.object({ ...base, type: z.literal('request'), turnId: z.string(), kind: requestKindSchema,
    text: z.string(), fileKeys: z.array(z.string()) }),
  z.object({ ...base, type: z.literal('answer'), turnId: z.string(), model: z.string(),
    fallbackIndex: z.number(), text: z.string(), outcome: outcomeSchema, marks: marksSchema,
    usage: z.object({ in: z.number(), out: z.number() }).nullable() }),
  z.object({ ...base, type: z.literal('service'),
    kind: z.enum(['meeting_open', 'meeting_close', 'alive', 'auto_answer', 'lane_reconnect',
      'provider_error', 'prep_cancelled']),
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
]) satisfies z.ZodType<MeetingEvent>;
