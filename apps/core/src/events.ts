import type { MeetingEvent } from '@ia/shared';
import type { Db } from './db.js';
import { addSamples, addSpeechSamples } from './latency.js';
import { isUuid } from './ids.js';
import { stripNul } from './nul.js';

const MAX_AT = 8.64e15;
const MAX_INT = 2_147_483_647;


/** One bad event must not fail the batch: events with a bad id or time are skipped, NUL characters are removed. */
export async function ingestEvents(db: Db, rawEvents: MeetingEvent[], now: Date): Promise<{ accepted: number }> {
  const valid = rawEvents.map((e) => stripNul(e)).filter((e) =>
    isUuid(e.id) && isUuid(e.meetingId) && Number.isFinite(e.at) && e.at >= 0 && e.at <= MAX_AT);
  if (valid.length === 0) return { accepted: 0 };
  const payload = (e: MeetingEvent): string => {
    const { id: _i, meetingId: _m, at: _a, type: _t, ...rest } = e;
    return JSON.stringify(rest);
  };
  const client = await db.connect();
  let added: Set<string>;
  try {
    await client.query('begin');
    // Serialize ingest with epoch CAS. Lock order is stable across multi-meeting batches.
    // Legacy records have no epoch and retain their original acceptance policy.
    const { rows } = await client.query<{ id: string; session_epoch: string | null }>(
      'select id, session_epoch from meetings where id = any($1::uuid[]) order by id for update',
      [[...new Set(valid.map((e) => e.meetingId))]]);
    const epochs = new Map(rows.map((row) => [row.id, row.session_epoch === null ? null : Number(row.session_epoch)]));
    const fresh = valid.filter((event) => {
      const id = event.meetingId.toLowerCase();
      return epochs.has(id) && (epochs.get(id) === null || event.epoch === epochs.get(id));
    });
    if (fresh.length === 0) { await client.query('commit'); return { accepted: 0 }; }
    const inserted = await client.query(
      `insert into meeting_events (id, meeting_id, at, type, payload)
       select id, meeting_id, to_timestamp(at / 1000.0), type, payload::jsonb
       from unnest($1::uuid[], $2::uuid[], $3::float8[], $4::text[], $5::text[]) as t(id, meeting_id, at, type, payload)
       on conflict (id) do nothing returning id`,
      [fresh.map((e) => e.id), fresh.map((e) => e.meetingId), fresh.map((e) => e.at), fresh.map((e) => e.type), fresh.map(payload)]);
    added = new Set<string>(inserted.rows.map((r) => r.id));

    await client.query('update meetings set last_event_at = greatest(last_event_at, $2) where id = any($1::uuid[])',
      [[...new Set(fresh.map((e) => e.meetingId))], now]);

    const samples = fresh.flatMap((e) => {
      if (e.type !== 'answer' || !added.has(e.id.toLowerCase()) || e.outcome !== 'done') return [];
      const { request, modelFirst } = e.marks;
      const measured = e.marks.firstTokenMs;
      if (measured === undefined && (request === undefined || modelFirst === undefined)) return [];
      const ms = Math.round(measured ?? (modelFirst! - request!));
      return ms >= 0 && ms <= MAX_INT ? [{ model: e.model, firstTokenMs: ms, at: e.at, measured: measured !== undefined }] : [];
    });
    await addSamples(client, 'answer', samples.filter((s) => !s.measured));
    await addSamples(client, 'live-traffic', samples.filter((s) => s.measured));
    const speech = fresh.flatMap((e) => {
      if (e.type !== 'service' || e.kind !== 'speech_metric' || !added.has(e.id.toLowerCase())) return [];
      const { model, metric, ms } = e.data;
      if (model !== 'nexara-realtime' || (metric !== 'firstWord' && metric !== 'silenceToFinal')
        || typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 180_000) return [];
      return [{ metric, ms, at: e.at }];
    });
    await addSpeechSamples(client, speech);
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
  return { accepted: added.size };
}

/** Events in ascending `at`; with `last`, only the last N utterance/request/answer events. */
export async function feed(db: Pick<Db, 'query'>, meetingId: string, last?: number): Promise<MeetingEvent[]> {
  const { rows } = last === undefined
    ? await db.query(
      `select id, meeting_id, round(extract(epoch from at) * 1000) as at, type, payload
       from meeting_events where meeting_id = $1 order by at, id`, [meetingId])
    : await db.query(
      `select * from (select id, meeting_id, round(extract(epoch from at) * 1000) as at, type, payload
       from meeting_events where meeting_id = $1 and type in ('utterance','request','answer')
       order by at desc, id desc limit $2) x order by at, id`, [meetingId, last]);
  return rows.map((r) => ({ ...r.payload, id: r.id, meetingId: r.meeting_id, at: Number(r.at), type: r.type }) as MeetingEvent);
}

export const meetingFeed = (db: Db, meetingId: string): Promise<MeetingEvent[]> => feed(db, meetingId);
