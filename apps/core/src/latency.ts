import type { TransportProbeSample } from '@ia/shared';
import type { Db } from './db.js';
import { loadCoreConfig } from './config.js';

export async function addSamples(
  db: Pick<Db, 'query'>, source: 'probe' | 'answer' | 'live-traffic', samples: { model: string; firstTokenMs: number; at: number }[],
): Promise<void> {
  if (samples.length === 0) return;
  const models = [...new Set(samples.map((s) => s.model))].sort();
  if (source === 'live-traffic') {
    for (const model of models) {
      await db.query('select pg_advisory_xact_lock(hashtext($1), $2)', [model, 20102]);
    }
  }
  await db.query(
    `insert into latency_samples (model, source, first_token_ms, at)
     select model, $1, ms, to_timestamp(at / 1000.0)
     from unnest($2::text[], $3::int[], $4::float8[]) as t(model, ms, at)`,
    [source, samples.map((s) => s.model), samples.map((s) => Math.round(s.firstTokenMs)), samples.map((s) => s.at)]);
  if (source === 'live-traffic') {
    await db.query(`delete from latency_samples where id in (
      select tail.id from unnest($1::text[]) routes(model)
      cross join lateral (select id from latency_samples where model = routes.model and source = 'live-traffic'
        order by at desc, id desc offset 100) tail
    )`, [models]);
  }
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

export async function addTransportProbes(db: Db, values: TransportProbeSample[]): Promise<void> {
  const now = Date.now();
  const samples = values.filter((value) => Math.abs(value.at - now) < 5 * 60_000);
  if (!samples.length) return;
  const c = await db.connect();
  try {
    await c.query('begin');
    for (const s of [...samples].sort((a, b) => a.provider.localeCompare(b.provider))) {
      await c.query('select pg_advisory_xact_lock(hashtext($1), $2)', [s.provider, 20103]);
      await c.query(`insert into provider_transport_samples (provider, at, rtt_ms) values ($1, $2, $3)
        on conflict do nothing`, [s.provider, new Date(s.at), s.rttMs]);
      await c.query(`delete from provider_transport_samples where provider = $1 and at in
        (select at from provider_transport_samples where provider = $1 order by at desc offset 100)`, [s.provider]);
    }
    await c.query('commit');
  } catch (error) {
    await c.query('rollback');
    throw error;
  } finally { c.release(); }
}

export interface ProviderTransportStatus {
  provider: string;
  rttMs: number | null;
  measuredAt: string | null;
  stale: boolean;
  ok: boolean;
}

export async function readProviderTransportStatus(db: Pick<Db, 'query'>): Promise<ProviderTransportStatus[]> {
  const { rows } = await db.query<{ provider: string; rtt_ms: number | null; measured_at: Date | null }>(
    `select p.provider, s.rtt_ms, s.at as measured_at
     from (
       select distinct provider
       from catalog_models
       where enabled = true and provider not in ('fake', 'codex-local', 'test', 'mock', 'vosk')
     ) p
     left join lateral (
       select rtt_ms, at
       from provider_transport_samples t
       where t.provider = p.provider
       order by t.at desc
       limit 1
     ) s on true
     order by p.provider`,
  );
  const now = Date.now();
  const maxAge = Math.max(loadCoreConfig().transportMeasurementMs, 90_000);
  return rows.map((r) => {
    const stale = !r.measured_at || now - r.measured_at.getTime() > maxAge;
    return {
      provider: r.provider,
      rttMs: r.rtt_ms,
      measuredAt: r.measured_at ? r.measured_at.toISOString() : null,
      stale,
      ok: !stale && r.rtt_ms !== null,
    };
  });
}

export interface RouteLatency {
  lastMs: number | null; p50Ms: number | null; p95Ms: number | null; sampleCount: number; measuredAt: string;
  source: 'live-traffic' | 'transport-probe'; boundary: string; mode: string;
  stale: boolean; status: 'available' | 'stale' | 'unavailable';
}

/** Authenticated model settings show comparable, trusted production traffic only. */
export async function readModelLatency(db: Pick<Db, 'query'>): Promise<Record<string, { ttft?: RouteLatency; apiRtt?: RouteLatency }>> {
  type Row = { key: string; last: number | null; p50: number | null; p95: number | null; n: number; measured_at: Date };
  const [ttft, transport] = await Promise.all([
    db.query<Row>(`select m.key, (array_agg(s.first_token_ms order by s.at desc, s.id desc))[1] as last,
      round(percentile_cont(0.5) within group (order by s.first_token_ms))::int as p50,
      round(percentile_cont(0.95) within group (order by s.first_token_ms))::int as p95,
      count(*)::int as n, max(s.at) as measured_at
      from catalog_models m join latency_samples s on s.model = m.key and s.source = 'live-traffic'
      where m.enabled and m.kind in ('text', 'vision') and m.provider not in ('fake', 'codex-local') group by m.key`),
    db.query<Row>(`select m.key, stats.* from catalog_models m join (
      select provider, (array_agg(rtt_ms order by at desc))[1] as last,
        round(percentile_cont(0.5) within group (order by rtt_ms))::int as p50,
        round(percentile_cont(0.95) within group (order by rtt_ms))::int as p95,
        count(rtt_ms)::int as n, max(at) as measured_at
      from provider_transport_samples group by provider
    ) stats on stats.provider = m.provider where m.enabled and m.kind in ('text', 'vision')`),
  ]);
  const now = Date.now();
  const ttl = loadCoreConfig().medianWindowMs;
  const transportTtl = loadCoreConfig().transportMeasurementMs;
  const result: Record<string, { ttft?: RouteLatency; apiRtt?: RouteLatency }> = Object.create(null);
  function metric(r: Row, source: RouteLatency['source'], boundary: string, mode: string, maxAge: number): RouteLatency {
    const stale = now - r.measured_at.getTime() > maxAge;
    return { lastMs: r.last, p50Ms: r.p50, p95Ms: r.p95, sampleCount: r.n, measuredAt: r.measured_at.toISOString(),
      source, boundary, mode, stale, status: stale ? 'stale' : r.last === null ? 'unavailable' : 'available' };
  }
  for (const r of ttft.rows) (result[r.key] ??= {}).ttft =
    metric(r, 'live-traffic', 'node-provider-dispatch-to-visible-content', 'unknown', ttl);
  for (const r of transport.rows) (result[r.key] ??= {}).apiRtt =
    metric(r, 'transport-probe', 'node-https-models-list', 'pool', transportTtl);
  return result;
}

interface SpeechLatencySample { metric: string; ms: number; at: number }

export async function addSpeechSamples(client: Pick<Db, 'query'>, samples: SpeechLatencySample[]): Promise<void> {
  if (!samples.length) return;
  await client.query('select pg_advisory_xact_lock($1)', [20104]);
  await client.query(`insert into speech_latency_samples (metric, at, value_ms)
    select metric, to_timestamp(at / 1000.0), ms from unnest($1::text[], $2::float8[], $3::int[]) as s(metric, at, ms)`,
  [samples.map((s) => s.metric), samples.map((s) => s.at), samples.map((s) => s.ms)]);
  await client.query(`delete from speech_latency_samples where id in (
    select sample.id from (values ('firstWord'), ('silenceToFinal')) metric(name)
    cross join lateral (select id from speech_latency_samples where speech_latency_samples.metric = metric.name
      order by at desc, id desc offset 100) sample
  )`);
}

export async function readSpeechLatency(db: Pick<Db, 'query'>): Promise<Partial<Record<'firstWord' | 'silenceToFinal', RouteLatency>>> {
  const { rows } = await db.query<{
    metric: 'firstWord' | 'silenceToFinal'; last: number; p50: number; p95: number; n: number; measured_at: Date;
  }>(`select metric, (array_agg(value_ms order by at desc, id desc))[1] as last,
    round(percentile_cont(0.5) within group (order by value_ms))::int as p50,
    round(percentile_cont(0.95) within group (order by value_ms))::int as p95,
    count(*)::int as n, max(at) as measured_at
    from speech_latency_samples group by metric`);
  const now = Date.now();
  const ttl = loadCoreConfig().medianWindowMs;
  return Object.fromEntries(rows.map((r) => {
    const stale = now - r.measured_at.getTime() > ttl;
    return [r.metric, { lastMs: r.last, p50Ms: r.p50, p95Ms: r.p95, sampleCount: r.n,
      measuredAt: r.measured_at.toISOString(), stale, status: stale ? 'stale' : 'available',
      source: 'live-traffic', mode: 'engine-only',
      boundary: r.metric === 'firstWord' ? 'matched-audio-frame-dispatch-to-word' : 'provider-silence-event-to-turn-end' }];
  }));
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
