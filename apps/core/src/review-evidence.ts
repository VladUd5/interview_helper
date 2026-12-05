import { z } from 'zod';
import { isUuid } from './ids.js';

const MAX_ITEMS = 20;
const MAX_ITEM_TEXT = 1000;
const MAX_REFERENCES = 4;
const MAX_QUOTE = 500;

const nonblankText = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.trim().length > 0 && !/\p{Surrogate}/u.test(value) && !value.includes('\0'));

const evidenceSchema = z.strictObject({
  eventId: z.string().length(36).refine((value) => isUuid(value) && value === value.toLowerCase()),
  quote: nonblankText(MAX_QUOTE),
});

const reviewItemSchema = z.strictObject({
  kind: z.enum(['topic', 'observation', 'recommendation']),
  text: nonblankText(MAX_ITEM_TEXT),
  evidence: z.array(evidenceSchema).min(1).max(MAX_REFERENCES),
});

export const reviewItemsSchema = z.array(reviewItemSchema).max(MAX_ITEMS);

export interface ReviewEvidenceEvent {
  eventId: string;
  text: string;
  turnId: string | null;
  offsetMs: number | null;
  type: 'utterance' | 'request' | 'answer';
}

type ValidatedEvidence = z.infer<typeof evidenceSchema> & Pick<ReviewEvidenceEvent, 'turnId' | 'offsetMs'>;
type ValidatedItem = Omit<z.infer<typeof reviewItemSchema>, 'evidence'> & { evidence: ValidatedEvidence[] };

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
