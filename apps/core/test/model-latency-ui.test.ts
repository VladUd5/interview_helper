import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { addTransportProbes, addSamples, readModelLatency, readSpeechLatency } from '../src/latency.js';
import { ingestEvents } from '../src/events.js';
import { testDb, insertUser } from './helpers/db.js';

let h: Awaited<ReturnType<typeof testDb>>;
beforeEach(async () => { h = await testDb(); });
afterEach(async () => { await h?.drop(); });

it('exposes bounded per-route real TTFT apart from transport and treats a failed latest probe as missing latency', async () => {
  const { db } = h;
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.nexara.yaml', 'utf8')));
  const key = 'getapi-claude-sonnet-55';
  const at = Date.now() - 1000;
  const user = await insertUser(db, 'verified-metrics');
  const meeting = randomUUID();
  await db.query(`insert into meetings (id, user_id, title, started_at, state, last_event_at)
    values ($1, $2, '', now(), 'active', now())`, [meeting, user]);
  await addSamples(db, 'probe', [{ model: key, at, firstTokenMs: 1 }]);
  await ingestEvents(db, Array.from({ length: 104 }, (_, ix) => ({
    id: randomUUID(), meetingId: meeting, at: at + ix, type: 'answer', turnId: randomUUID(),
    model: key, fallbackIndex: 0, outcome: 'done', text: '', usage: null, marks: { firstTokenMs: 200 + ix },
  })), new Date());
  await ingestEvents(db, [
    { id: randomUUID(), meetingId: meeting, at, type: 'service', kind: 'speech_metric',
      data: { model: 'nexara-realtime', metric: 'firstWord', ms: 420 } },
    { id: randomUUID(), meetingId: meeting, at, type: 'service', kind: 'speech_metric',
      data: { model: 'other', metric: 'firstWord', ms: 1 } },
  ], new Date());
  expect((await readSpeechLatency(db)).firstWord).toMatchObject({ lastMs: 420, sampleCount: 1, mode: 'engine-only' });
  await addTransportProbes(db, [
    { provider: 'getapi', rttMs: 50, at }, { provider: 'getapi', rttMs: null, at: at + 1 },
  ]);
  const result = await readModelLatency(db);
  expect(result[key]?.ttft).toMatchObject({ sampleCount: 100, lastMs: 303, p50Ms: 254,
    source: 'live-traffic', status: 'available' });
  expect(result[key]?.apiRtt).toMatchObject({ sampleCount: 1, lastMs: null, p50Ms: 50,
    source: 'transport-probe', status: 'unavailable' });
  expect(result['getapi-vision-claude-sonnet-55']?.ttft).toBeUndefined();
  expect(result['polza-claude-sonnet-55']).toBeUndefined();
});
