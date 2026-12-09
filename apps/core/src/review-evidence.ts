import { z } from 'zod';
import { isUuid } from './ids.js';

export const MAX_REVIEW_ITEMS = 20;
export const MAX_REVIEW_ITEM_TEXT = 1000;
export const MAX_REVIEW_TOPIC_TEXT = 200;
export const MAX_REVIEW_REFERENCES = 4;
export const MAX_REVIEW_QUOTE = 500;
export const MAX_SEGMENT_CODE_POINTS = 1_500;

const nonblankText = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.trim().length > 0 && !/\p{Surrogate}/u.test(value) && !value.includes('\0'));

const evidenceSchema = z.strictObject({
  eventId: z.string().length(36).refine((value) => isUuid(value) && value === value.toLowerCase()),
  quote: nonblankText(MAX_REVIEW_QUOTE),
});

const reviewItemSchema = z.strictObject({
  kind: z.enum(['topic', 'observation', 'recommendation']),
  text: nonblankText(MAX_REVIEW_ITEM_TEXT),
  evidence: z.array(evidenceSchema).min(1).max(MAX_REVIEW_REFERENCES),
});

export const reviewItemsSchema = z.array(reviewItemSchema).max(MAX_REVIEW_ITEMS);

export const questionCoverageStatusSchema = z.enum([
  'answered',
  'partial',
  'interrupted',
  'unanswered_in_recording',
  'unclear_attribution',
]);

const questionCoverageSchema = z.strictObject({
  question: nonblankText(MAX_REVIEW_ITEM_TEXT),
  status: questionCoverageStatusSchema,
  summary: nonblankText(MAX_REVIEW_ITEM_TEXT),
  evidence: z.array(evidenceSchema).min(1).max(MAX_REVIEW_REFERENCES),
});

const observedGapSchema = z.strictObject({
  topic: nonblankText(MAX_REVIEW_TOPIC_TEXT),
  gap: nonblankText(MAX_REVIEW_ITEM_TEXT),
  evidence: z.array(evidenceSchema).min(1).max(MAX_REVIEW_REFERENCES),
});

const practiceTopicSchema = z.strictObject({
  topic: nonblankText(MAX_REVIEW_TOPIC_TEXT),
  priority: z.enum(['high', 'medium', 'low']),
  recommendation: nonblankText(MAX_REVIEW_ITEM_TEXT),
  evidence: z.array(evidenceSchema).min(1).max(MAX_REVIEW_REFERENCES),
});

export const reviewV2OutputSchema = z.strictObject({
  items: reviewItemsSchema,
  questionCoverage: z.array(questionCoverageSchema).max(MAX_REVIEW_ITEMS),
  observedGaps: z.array(observedGapSchema).max(MAX_REVIEW_ITEMS),
  practiceTopics: z.array(practiceTopicSchema).max(MAX_REVIEW_ITEMS),
});

export interface ReviewEvidenceEvent {
  eventId: string;
  text: string;
  turnId: string | null;
  offsetMs: number | null;
  type: 'utterance' | 'request' | 'answer';
}

export interface ReviewEvidenceSegment extends ReviewEvidenceEvent {
  lane: 'me' | 'them' | null;
  outcome: 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed' | null;
  segmentOffset: number;
  segmentEndOffset: number;
  totalCodePoints: number;
  segmentIndex: number;
  segmentCount: number;
}

export interface TextSegment {
  segmentOffset: number;
  segmentEndOffset: number;
  text: string;
  segmentIndex: number;
  segmentCount: number;
  totalCodePoints: number;
}

export type ValidatedEvidence = z.infer<typeof evidenceSchema> & Pick<ReviewEvidenceEvent, 'turnId' | 'offsetMs'>;
export type ValidatedItem = Omit<z.infer<typeof reviewItemSchema>, 'evidence'> & { evidence: ValidatedEvidence[] };

export type ValidatedEvidenceV2 = ValidatedEvidence & {
  segmentOffset: number;
};

export type ValidatedItemV2 = Omit<z.infer<typeof reviewItemSchema>, 'evidence'> & {
  evidence: ValidatedEvidenceV2[];
};

export type ValidatedQuestionCoverage = Omit<z.infer<typeof questionCoverageSchema>, 'evidence'> & {
  evidence: ValidatedEvidenceV2[];
};

export type ValidatedObservedGap = Omit<z.infer<typeof observedGapSchema>, 'evidence'> & {
  evidence: ValidatedEvidenceV2[];
};

export type ValidatedPracticeTopic = Omit<z.infer<typeof practiceTopicSchema>, 'evidence'> & {
  evidence: ValidatedEvidenceV2[];
};

export interface ValidatedReviewV2Output {
  items: ValidatedItemV2[];
  questionCoverage: ValidatedQuestionCoverage[];
  observedGaps: ValidatedObservedGap[];
  practiceTopics: ValidatedPracticeTopic[];
}

/** Split text into non-overlapping Unicode code-point segments without splitting surrogate pairs or discarding the tail. */
export function splitTextIntoSegments(text: string, maxCodePoints = MAX_SEGMENT_CODE_POINTS): TextSegment[] {
  if (!Number.isInteger(maxCodePoints) || maxCodePoints <= 0) {
    throw new Error('maxCodePoints must be a positive integer');
  }
  const codePoints = Array.from(text);
  const totalCodePoints = codePoints.length;
  if (totalCodePoints === 0) return [];
  const segmentCount = Math.ceil(totalCodePoints / maxCodePoints);
  const segments: TextSegment[] = [];
  for (let i = 0; i < segmentCount; i++) {
    const segmentOffset = i * maxCodePoints;
    const segmentEndOffset = Math.min(totalCodePoints, segmentOffset + maxCodePoints);
    segments.push({
      segmentOffset,
      segmentEndOffset,
      text: codePoints.slice(segmentOffset, segmentEndOffset).join(''),
      segmentIndex: i,
      segmentCount,
      totalCodePoints,
    });
  }
  return segments;
}

/** Events must be the bounded snapshot for the exact meeting revision given to the worker. */
export function validateReviewItems(items: unknown, events: readonly ReviewEvidenceEvent[]): ValidatedItem[] | null {
  const parsed = reviewItemsSchema.safeParse(items);
  if (!parsed.success) return null;

  const eventsById = new Map(events.map((event) => [event.eventId, event]));
  const validated: ValidatedItem[] = [];
  for (const item of parsed.data) {
    const evidence: ValidatedEvidence[] = [];
    for (const reference of item.evidence) {
      const event = eventsById.get(reference.eventId);
      if (!event || !event.text.includes(reference.quote)) return null;
      evidence.push({ ...reference, turnId: event.turnId, offsetMs: event.offsetMs });
    }
    validated.push({ ...item, evidence });
  }
  return validated;
}

function validateEvidenceListV2(
  references: readonly z.infer<typeof evidenceSchema>[],
  segmentsByEventId: ReadonlyMap<string, readonly ReviewEvidenceSegment[]>,
): ValidatedEvidenceV2[] | null {
  const validated: ValidatedEvidenceV2[] = [];
  for (const reference of references) {
    const eventSegments = segmentsByEventId.get(reference.eventId);
    if (!eventSegments) return null;
    const matched = eventSegments.find((segment) => segment.text.includes(reference.quote));
    if (!matched) return null;
    validated.push({
      eventId: reference.eventId,
      quote: reference.quote,
      turnId: matched.turnId,
      offsetMs: matched.offsetMs,
      segmentOffset: matched.segmentOffset,
    });
  }
  return validated;
}

/** Validate a v2 chunk or synthesis output strictly against exact reconstructed segments of the current meeting revision. */
export function validateReviewV2Output(
  rawOutput: unknown,
  segments: readonly ReviewEvidenceSegment[],
): ValidatedReviewV2Output | null {
  const parsed = reviewV2OutputSchema.safeParse(rawOutput);
  if (!parsed.success) return null;

  const segmentsByEventId = new Map<string, ReviewEvidenceSegment[]>();
  for (const segment of segments) {
    const list = segmentsByEventId.get(segment.eventId);
    if (list) list.push(segment);
    else segmentsByEventId.set(segment.eventId, [segment]);
  }

  const items: ValidatedItemV2[] = [];
  for (const item of parsed.data.items) {
    const evidence = validateEvidenceListV2(item.evidence, segmentsByEventId);
    if (!evidence) return null;
    items.push({ kind: item.kind, text: item.text, evidence });
  }

  const questionCoverage: ValidatedQuestionCoverage[] = [];
  for (const entry of parsed.data.questionCoverage) {
    const evidence = validateEvidenceListV2(entry.evidence, segmentsByEventId);
    if (!evidence) return null;
    questionCoverage.push({
      question: entry.question,
      status: entry.status,
      summary: entry.summary,
      evidence,
    });
  }

  const observedGaps: ValidatedObservedGap[] = [];
  for (const entry of parsed.data.observedGaps) {
    const evidence = validateEvidenceListV2(entry.evidence, segmentsByEventId);
    if (!evidence) return null;
    observedGaps.push({ topic: entry.topic, gap: entry.gap, evidence });
  }

  const practiceTopics: ValidatedPracticeTopic[] = [];
  for (const entry of parsed.data.practiceTopics) {
    const evidence = validateEvidenceListV2(entry.evidence, segmentsByEventId);
    if (!evidence) return null;
    practiceTopics.push({
      topic: entry.topic,
      priority: entry.priority,
      recommendation: entry.recommendation,
      evidence,
    });
  }

  return { items, questionCoverage, observedGaps, practiceTopics };
}

/** Extract unique lowercase eventIds referenced in a schema-valid v2 output. */
export function collectReferencedEventIds(rawOutput: unknown): string[] | null {
  const parsed = reviewV2OutputSchema.safeParse(rawOutput);
  if (!parsed.success) return null;
  const ids = new Set<string>();
  for (const item of parsed.data.items) {
    for (const ref of item.evidence) ids.add(ref.eventId);
  }
  for (const entry of parsed.data.questionCoverage) {
    for (const ref of entry.evidence) ids.add(ref.eventId);
  }
  for (const entry of parsed.data.observedGaps) {
    for (const ref of entry.evidence) ids.add(ref.eventId);
  }
  for (const entry of parsed.data.practiceTopics) {
    for (const ref of entry.evidence) ids.add(ref.eventId);
  }
  return [...ids];
}
