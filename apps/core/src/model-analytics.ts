import type { Db } from './db.js';

export interface ModelUsageEntry {
  model: string;
  requests: number;
  requests24h: number;
  inputTokens: number;
  outputTokens: number;
  inputTokens24h: number;
  outputTokens24h: number;
  totalCostUsd: number;
  totalCostUsd24h: number;
}

function toInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function toUsd(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) / 1_000_000 : 0;
}

/**
 * Aggregates LLM answer usage (requests, tokens, USD cost) per model across all time
 * and the last 24 hours from `meeting_events` (`type = 'answer'`).
 */
export async function readModelAnalytics(db: Pick<Db, 'query'>, limit = 20): Promise<ModelUsageEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const { rows } = await db.query<{
    model: string;
    requests: string | number;
    requests_24h: string | number;
    input_tokens: string | number;
    output_tokens: string | number;
    input_tokens_24h: string | number;
    output_tokens_24h: string | number;
    total_cost_usd: string | number;
    total_cost_usd_24h: string | number;
  }>(
    `select
       coalesce(nullif(payload->>'model', ''), 'unknown') as model,
       count(*)::bigint as requests,
       count(*) filter (where at >= now() - interval '24 hours')::bigint as requests_24h,
       coalesce(sum(case when (payload->'usage'->>'in') ~ '^[0-9]+$' then (payload->'usage'->>'in')::bigint else 0 end), 0)::bigint as input_tokens,
       coalesce(sum(case when (payload->'usage'->>'out') ~ '^[0-9]+$' then (payload->'usage'->>'out')::bigint else 0 end), 0)::bigint as output_tokens,
       coalesce(sum(case when at >= now() - interval '24 hours' and (payload->'usage'->>'in') ~ '^[0-9]+$' then (payload->'usage'->>'in')::bigint else 0 end), 0)::bigint as input_tokens_24h,
       coalesce(sum(case when at >= now() - interval '24 hours' and (payload->'usage'->>'out') ~ '^[0-9]+$' then (payload->'usage'->>'out')::bigint else 0 end), 0)::bigint as output_tokens_24h,
       coalesce(sum(case when (payload->'usage'->>'cost') ~ '^[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$' then (payload->'usage'->>'cost')::double precision else 0 end), 0) as total_cost_usd,
       coalesce(sum(case when at >= now() - interval '24 hours' and (payload->'usage'->>'cost') ~ '^[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$' then (payload->'usage'->>'cost')::double precision else 0 end), 0) as total_cost_usd_24h
     from meeting_events
     where type = 'answer'
     group by 1
     order by requests desc, model asc
     limit $1`,
    [safeLimit],
  );

  return rows.map((row) => ({
    model: row.model,
    requests: toInt(row.requests),
    requests24h: toInt(row.requests_24h),
    inputTokens: toInt(row.input_tokens),
    outputTokens: toInt(row.output_tokens),
    inputTokens24h: toInt(row.input_tokens_24h),
    outputTokens24h: toInt(row.output_tokens_24h),
    totalCostUsd: toUsd(row.total_cost_usd),
    totalCostUsd24h: toUsd(row.total_cost_usd_24h),
  }));
}
