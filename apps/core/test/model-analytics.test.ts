import { describe, expect, it, vi } from 'vitest';
import { readModelAnalytics } from '../src/model-analytics.js';

describe('readModelAnalytics', () => {
  it('maps SQL aggregate rows into typed ModelUsageEntry records', async () => {
    const query = vi.fn(async () => ({
      rows: [
        {
          model: 'claude-sonnet',
          requests: '25',
          requests_24h: '10',
          input_tokens: '50000',
          output_tokens: '8500',
          input_tokens_24h: '15000',
          output_tokens_24h: '2500',
          total_cost_usd: '0.4512345',
          total_cost_usd_24h: '0.12',
        },
      ],
    }));

    const rows = await readModelAnalytics({ query } as never, 15);
    expect(query).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([
      {
        model: 'claude-sonnet',
        requests: 25,
        requests24h: 10,
        inputTokens: 50000,
        outputTokens: 8500,
        inputTokens24h: 15000,
        outputTokens24h: 2500,
        totalCostUsd: 0.451235,
        totalCostUsd24h: 0.12,
      },
    ]);
  });

  it('handles empty result sets, null/invalid numeric values, and scientific notation regex in SQL', async () => {
    let capturedSql = '';
    const query = vi.fn(async (sql: string) => {
      capturedSql = sql;
      return { rows: [] };
    });

    const empty = await readModelAnalytics({ query } as never);
    expect(empty).toEqual([]);
    expect(capturedSql).toContain('([eE][+-]?[0-9]+)?');

    const nullQuery = vi.fn(async () => ({
      rows: [
        {
          model: 'unknown',
          requests: null,
          requests_24h: undefined,
          input_tokens: 'NaN',
          output_tokens: '-5',
          input_tokens_24h: null,
          output_tokens_24h: null,
          total_cost_usd: '5e-6',
          total_cost_usd_24h: null,
        },
      ],
    }));

    const rows = await readModelAnalytics({ query: nullQuery } as never);
    expect(rows).toEqual([
      {
        model: 'unknown',
        requests: 0,
        requests24h: 0,
        inputTokens: 0,
        outputTokens: 0,
        inputTokens24h: 0,
        outputTokens24h: 0,
        totalCostUsd: 0.000005,
        totalCostUsd24h: 0,
      },
    ]);
  });
});
