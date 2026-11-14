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
