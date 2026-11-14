import type { Db } from './db.js';
import { loadCoreConfig } from './config.js';

export async function addSamples(
  db: Pick<Db, 'query'>, source: 'probe' | 'answer', samples: { model: string; firstTokenMs: number; at: number }[],
): Promise<void> {
  if (samples.length === 0) return;
  await db.query(
    `insert into latency_samples (model, source, first_token_ms, at)
     select model, $1, ms, to_timestamp(at / 1000.0)
     from unnest($2::text[], $3::int[], $4::float8[]) as t(model, ms, at)`,
    [source, samples.map((s) => s.model), samples.map((s) => Math.round(s.firstTokenMs)), samples.map((s) => s.at)]);
}

/** Median first-token time per model over the window; models without samples get null. */
export async function recomputeMedians(db: Db, now: Date): Promise<void> {
  const from = new Date(now.getTime() - loadCoreConfig().medianWindowMs);
  await db.query(
    `update catalog_models c set median_first_token_ms = (
       select round(percentile_cont(0.5) within group (order by s.first_token_ms))::int
       from latency_samples s where s.model = c.key and s.at >= $1 and s.at <= $2)`,
    [from, now]);
}

type Step = 'pause' | 'decision' | 'request' | 'modelFirst' | 'confirm' | 'clientFirst';
const STEPS: Step[] = ['pause', 'decision', 'request', 'modelFirst', 'confirm', 'clientFirst'];

export interface LatencyRow {
  model: string; answers: number; totalP50: number | null; totalP90: number | null;
  steps: Record<Step, { p50: number; p90: number } | null>; overheadP95: number | null;
}

/** Nearest-rank percentile of a non-empty list. */
const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((x, y) => x - y);
  return Math.round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!);
};
const spread = (values: number[]): { p50: number; p90: number } | null =>
  values.length === 0 ? null : { p50: percentile(values, 0.5), p90: percentile(values, 0.9) };

/** Auto-answer timing per model (answers that finished or were cut and carry `speechEnd`) and the share of cancelled preparations (only the interviewer continuing: reasons `speech` and `replaced`). */
export async function latencyReport(db: Db, a: { from: Date; to: Date }): Promise<{ rows: LatencyRow[]; announced: number; prepCancelled: number }> {
  const answers = await db.query(
    `select payload->>'model' as model, payload->'marks' as marks, (payload->>'fallbackIndex')::int as fallback_index from meeting_events
     where type = 'answer' and at >= $1 and at <= $2 and payload->>'outcome' in ('done', 'cut')
       and payload->'marks' ? 'speechEnd' order by at, id`, [a.from, a.to]);
  const counts = await db.query(
    `select count(*) filter (where type = 'request' and payload->>'kind' = 'auto')::int as announced,
            count(*) filter (where type = 'service' and payload->>'kind' = 'prep_cancelled'
                           and payload->'data'->>'reason' in ('speech', 'replaced'))::int as prep_cancelled
     from meeting_events where at >= $1 and at <= $2`, [a.from, a.to]);

  const byModel = new Map<string, { marks: Record<string, number>; primary: boolean }[]>();
  for (const r of answers.rows) byModel.set(r.model, [...(byModel.get(r.model) ?? []), { marks: r.marks, primary: r.fallback_index === 0 }]);
  const rows = [...byModel.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([model, list]): LatencyRow => {
    const since = (step: Step | 'clientFirst') => list.flatMap(({ marks: m }) => (m[step] === undefined ? [] : [m[step]! - m.speechEnd!]));
    const totals = since('clientFirst');
    // a hedged answer's request starts late by the deadline of the models before it: that is not the node's overhead
    const overheads = list.flatMap(({ marks: m, primary }) => {
      if (!primary || m.request === undefined) return [];
      const t = [m.pause, m.confirm].filter((x): x is number => x !== undefined && x <= m.request!);
      return t.length === 0 ? [] : [m.request - Math.max(...t)];
    });
    return {
      model, answers: list.length,
      totalP50: totals.length ? percentile(totals, 0.5) : null, totalP90: totals.length ? percentile(totals, 0.9) : null,
      steps: Object.fromEntries(STEPS.map((s) => [s, spread(since(s))])) as LatencyRow['steps'],
      overheadP95: overheads.length ? percentile(overheads, 0.95) : null,
    };
  });
  return { rows, announced: counts.rows[0].announced, prepCancelled: counts.rows[0].prep_cancelled };
}
