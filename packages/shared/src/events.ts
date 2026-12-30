import { z } from 'zod';
import type { AnswerMarks, AnswerOutcome, Lane, RequestKind, Verdict } from './types.js';

/** Attribution records only prompt inclusion, never evidence that the answer used it. */
export interface DesktopMaterialRef {
  documentId: string;
  documentName: string;
  documentVersion: string;
  fragmentId: string;
  label: 'Передано модели';
}
export interface DesktopDocumentFragment extends DesktopMaterialRef { text: string }
export type DesktopMaterialsStatus = 'included' | 'no_match' | 'unavailable' | 'not_requested';
export type AnswerSectionName = 'short' | 'detail';
export interface AnswerSection { section: AnswerSectionName; text: string; outcome: AnswerOutcome }

export const desktopMaterialRefSchema = z.object({
  documentId: z.string(), documentName: z.string().max(200), documentVersion: z.string(),
  fragmentId: z.string(), label: z.literal('Передано модели'),
});

interface Base { id: string; meetingId: string; at: number; epoch?: number }
export type MeetingEvent = Base & (
  | { type: 'utterance'; lane: Lane; text: string; confidence: number | null; startSec: number; endSec: number; verdict: Verdict | null; questionId?: string }
  | { type: 'request'; turnId: string; kind: RequestKind; text: string; fileKeys: string[]; sourceQuestionId?: string }
  | { type: 'answer'; turnId: string; model: string; fallbackIndex: number; text: string;
      outcome: AnswerOutcome; marks: AnswerMarks; usage: { in: number; out: number; cost?: number } | null;
      materials?: DesktopMaterialRef[]; materialsStatus?: DesktopMaterialsStatus; sections?: AnswerSection[] }
  | { type: 'service'; kind: 'meeting_open' | 'meeting_close' | 'alive' | 'auto_answer' | 'lane_reconnect'
        | 'provider_error' | 'prep_cancelled' | 'speech_metric'; data: Record<string, string | number | boolean> }
);
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** id and at are added by the node queue. */
export type MeetingEventInput = DistributiveOmit<MeetingEvent, 'id' | 'at'>;

const base = { id: z.string(), meetingId: z.string(), at: z.number(), epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() };
const laneSchema = z.enum(['me', 'them']);
const verdictSchema = z.enum(['question', 'not_question', 'unsure']);
const requestKindSchema = z.enum(['auto', 'ask', 'text', 'screenshot']);
const outcomeSchema = z.enum(['done', 'cut', 'cancelled', 'superseded', 'failed']);
const marksSchema = z.object({
  speechEnd: z.number().optional(), pause: z.number().optional(), decision: z.number().optional(),
  request: z.number().optional(), modelFirst: z.number().optional(), firstTokenMs: z.number().min(0).max(180_000).optional(), confirm: z.number().optional(),
  clientFirst: z.number().optional(), end: z.number().optional(),
});

export const meetingEventSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('utterance'), lane: laneSchema, text: z.string(),
    confidence: z.number().nullable(), startSec: z.number(), endSec: z.number(), verdict: verdictSchema.nullable(), questionId: z.string().optional() }),
  z.object({ ...base, type: z.literal('request'), turnId: z.string(), kind: requestKindSchema,
    text: z.string(), fileKeys: z.array(z.string()), sourceQuestionId: z.string().optional() }),
  z.object({ ...base, type: z.literal('answer'), turnId: z.string(), model: z.string(),
    fallbackIndex: z.number(), text: z.string(), outcome: outcomeSchema, marks: marksSchema,
    usage: z.object({ in: z.number(), out: z.number(), cost: z.number().nonnegative().optional() }).nullable(),
    materials: z.array(desktopMaterialRefSchema).max(4).optional(),
    sections: z.array(z.object({ section: z.enum(['short', 'detail']), text: z.string(), outcome: outcomeSchema })).max(2).optional(),
    materialsStatus: z.enum(['included', 'no_match', 'unavailable', 'not_requested']).optional() }),
  z.object({ ...base, type: z.literal('service'),
    kind: z.enum(['meeting_open', 'meeting_close', 'alive', 'auto_answer', 'lane_reconnect',
      'provider_error', 'prep_cancelled', 'speech_metric']),
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
]) satisfies z.ZodType<MeetingEvent>;
