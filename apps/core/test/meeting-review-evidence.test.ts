import { describe, expect, it } from 'vitest';
import { reviewItemsSchema, validateReviewItems, type ReviewEvidenceEvent } from '../src/review-evidence.js';

const eventId = 'c1ef0617-f1d8-4e23-ae99-40fa5d338560';
const legacyEventId = '1ac69566-9ca6-4fea-a4e5-07a699d79da7';
const turnId = 'cdf54b6b-10c7-4896-a304-1fd9ff52472f';
const evidence = { eventId, quote: 'обсудили резервную копию' };
const item = { kind: 'topic', text: 'Резервное копирование', evidence: [evidence] };
const events: ReviewEvidenceEvent[] = [
  { eventId, type: 'utterance', text: 'Затем обсудили резервную копию базы.', turnId, offsetMs: 0 },
  { eventId: legacyEventId, type: 'request', text: 'Когда сделать копию?', turnId: null, offsetMs: null },
];

describe('meeting review evidence', () => {
  it('matches exact substrings and derives event metadata, including null for legacy events', () => {
    const legacyEvidence = { eventId: legacyEventId, quote: 'сделать копию?' };
    expect(validateReviewItems([{ ...item, evidence: [evidence, legacyEvidence] }], events)).toEqual([{
      kind: 'topic',
      text: 'Резервное копирование',
      evidence: [
        { ...evidence, turnId, offsetMs: 0 },
        { ...legacyEvidence, turnId: null, offsetMs: null },
      ],
    }]);
  });

  it('accepts a result without assertions', () => {
    expect(validateReviewItems([], [])).toEqual([]);
  });

  it('rejects the entire result if any reference is absent from the snapshot', () => {
    const missingEvidence = { eventId: '8c80ea56-e2c9-4d49-8db5-d2ca6261763b', quote: evidence.quote };
    expect(validateReviewItems([item, { ...item, evidence: [missingEvidence] }], events)).toBeNull();
  });

  it.each(['Обсудили резервную копию', 'обсудили  резервную копию', 'когда сделать копию?'])(
    'rejects a non-verbatim quote: %s',
    (quote) => {
      expect(validateReviewItems([{ ...item, evidence: [{ eventId, quote }] }], events)).toBeNull();
    },
  );

  it('allows the specified limits and item kinds', () => {
    const maxItem = { kind: 'observation', text: 'а'.repeat(1000),
      evidence: Array(4).fill({ eventId, quote: 'б'.repeat(500) }) };
    expect(reviewItemsSchema.safeParse([...Array(19).fill(maxItem), { ...item, kind: 'recommendation' }]).success)
      .toBe(true);
  });

  it.each([
    ['too many items', Array(21).fill(item)],
    ['unknown kind', [{ ...item, kind: 'score' }]],
    ['score field', [{ ...item, score: 90 }]],
    ['blank text', [{ ...item, text: ' \n ' }]],
    ['oversized text', [{ ...item, text: 'а'.repeat(1001) }]],
    ['NUL in text', [{ ...item, text: 'тема\0' }]],
    ['no evidence', [{ ...item, evidence: [] }]],
    ['too many references', [{ ...item, evidence: Array(5).fill(evidence) }]],
    ['worker-supplied metadata', [{ ...item, evidence: [{ ...evidence, turnId, offsetMs: 100 }] }]],
    ['invalid UUID', [{ ...item, evidence: [{ ...evidence, eventId: 'not-a-uuid' }] }]],
    ['uppercase UUID', [{ ...item, evidence: [{ ...evidence, eventId: eventId.toUpperCase() }] }]],
    ['UUID with a newline', [{ ...item, evidence: [{ ...evidence, eventId: `${eventId}\n` }] }]],
    ['blank quote', [{ ...item, evidence: [{ ...evidence, quote: ' \t ' }] }]],
    ['oversized quote', [{ ...item, evidence: [{ ...evidence, quote: 'б'.repeat(501) }] }]],
    ['NUL in quote', [{ ...item, evidence: [{ ...evidence, quote: '\0' }] }]],
  ])('rejects %s', (_name, items) => {
    expect(validateReviewItems(items, events)).toBeNull();
  });
});
