import { describe, expect, it, vi } from 'vitest';
import type { AuthorizeReviewModelCall, ReviewSynthesisInputV2 } from '../src/client.js';
import { createReviewV2Generator, type ReviewModel } from '../src/model-generator.js';
import { ReviewAccessDenied } from '../src/worker.js';

describe('commercial evidence-review model dispatch', () => {
  it('authorizes every synthesis reduction and never starts the next paid call after denial', async () => {
    const chunks = [0, 1, 2, 3].map(ordinal => ({
      ordinal, eventCount: 1, segmentCount: 1,
      result: {
        items: [{ kind: 'topic' as const, text: `Finding ${ordinal}`, evidence: [{
          eventId: `00000000-0000-4000-8000-00000000000${ordinal}`,
          quote: `Quote ${ordinal} ` + 'a'.repeat(120),
        }] }],
        questionCoverage: [], observedGaps: [], practiceTopics: [],
      },
    }));
    const input: ReviewSynthesisInputV2 = {
      reviewVersion: 2, stage: 'synthesis', chunks,
      coverage: { totalEligibleEvents: 4, excludedEvents: 0, coveredEvents: 4, coveredSegments: 4,
        totalSegments: 4, plannedChunks: 4, completedChunks: 4, budgetChunks: 4,
        partial: false, complete: true, deliveryConfirmed: false },
    };
    const sequence: string[] = [];
    const authorize = vi.fn<AuthorizeReviewModelCall>(async (index, _signal, usage) => {
      if (usage) {
        sequence.push(`actual-${index}-${usage.inputTokens}`);
        return null;
      }
      sequence.push(`authorize-${index}`);
      return index === 0 ? new Date(Date.now() + 10_000).toISOString() : null;
    });
    const model = vi.fn<ReviewModel>(async ({ source, onUsage }) => {
      sequence.push('model');
      onUsage?.({ inputTokens: 100, outputTokens: 10 });
      const { quoteRegistry } = JSON.parse(source) as { quoteRegistry: Array<{ ref: string; quote: string }> };
      return { items: [{ kind: 'topic', text: 'Supported', evidence: [quoteRegistry[0]] }],
        questionCoverage: [], observedGaps: [], practiceTopics: [] };
    });
    const generate = createReviewV2Generator(model, { maxSynthesisSourceChars: 1_400, maxSynthesisGroupChunks: 2 });
    await expect(generate(input, new AbortController().signal, authorize)).rejects.toBeInstanceOf(ReviewAccessDenied);
    expect(model).toHaveBeenCalledTimes(1);
    expect(sequence).toEqual(['authorize-0', 'model', 'actual-0-100', 'authorize-1']);
  });
});
