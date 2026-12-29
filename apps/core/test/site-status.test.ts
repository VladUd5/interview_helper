import { afterAll, beforeAll, expect, it } from 'vitest';
import { addSamples, addSpeechSamples } from '../src/latency.js';
import { publicModelStatus, sanitizeModelTitle } from '../src/site-page.js';
import { testDb } from './helpers/db.js';

let test: Awaited<ReturnType<typeof testDb>>;
const now = new Date('2026-12-15T12:00:00Z');
beforeAll(async () => { test = await testDb(); });
afterAll(async () => { await test.drop(); });

it('does not mistake stale, fake, future, sparse or transport-only data for live inference', async () => {
  const { db } = test;
  await db.query(`insert into catalog_models(key,kind,title,provider,model,enabled,median_first_token_ms) values
    ('text','text','Text · GetAPI','getapi','sample',true,12),
    ('vision','vision','Vision','getapi','sample-vision',true,30),
    ('nexara-realtime','speech','Nexara Realtime · 80 ms','nexara','nexara-realtime',true,80),
    ('other','speech','Nova 3 · Deepgram','deepgram','nova',true,null),
    ('fake','text','secret-fixture','fake','mock',true,1)`);
  const rows = await publicModelStatus(db, now);
  expect(rows.models).toHaveLength(4);
  expect(rows.models.every(m => m.status === 'unknown' && !m.latencyMs)).toBe(true);
  expect(sanitizeModelTitle('Nova 3 · Deepgram', 'speech')).not.toMatch(/deepgram/i);
  const at = now.getTime();
  const bucket = (model: string, n: number, delta: number, firstTokenMs: number) =>
    Array.from({ length: n }, (_, i) => ({ model, firstTokenMs, at: at + delta - i }));
  await addSamples(db, 'live-traffic', [
    ...bucket('text', 10, -16 * 60_000, 10), ...bucket('text', 4, 0, 4_500),
    ...bucket('text', 5, 10_000, 5), ...bucket('vision', 5, -16 * 60_000, 100),
  ]);
  await addSamples(db, 'probe', bucket('vision', 8, 0, 50));
  await db.query("insert into provider_transport_samples(provider,at,rtt_ms) values ('getapi',$1,35)", [now]);
  await addSpeechSamples(db, Array.from({ length: 5 }, (_, i) => ({ metric: 'firstWord', at: at-i, ms: 2_500 })));
  const sparse = await publicModelStatus(db, now);
  expect(sparse.models.find(m => m.kind === 'text')).toMatchObject({ status: 'unknown', sampleCount: 4, reason: 'insufficient' });
  expect(sparse.models.find(m => m.kind === 'vision')).toMatchObject({ status: 'unknown', latencyMs: null, reason: 'stale' });
  expect(sparse.models.find(m => m.name.includes('Nova'))).toMatchObject({ status: 'unknown' });
  expect(sparse.models.filter(m => m.status === 'yellow')).toHaveLength(1);
  await addSamples(db, 'live-traffic', [...bucket('text', 1, -10, 4_500), ...bucket('vision', 5, -100, 10_001)]);
  const measured = await publicModelStatus(db, now);
  expect(measured.models.find(m => m.kind === 'text')).toMatchObject({ status: 'green', sampleCount: 5, latencyMs: 4500 });
  expect(measured.servers.llm.status).toBe('red');
  await db.query("insert into provider_transport_samples(provider,at,rtt_ms) values ('getapi',$1,null)", [new Date(at + 1)]);
  expect((await publicModelStatus(db, new Date(at + 2))).models.find(m => m.kind === 'text'))
    .toMatchObject({ status: 'red', reason: 'unavailable' });
});

it('marks openrouter and nexara models unavailable when latest transport probe fails', async () => {
  const { db } = test;
  await db.query(`insert into catalog_models(key,kind,title,provider,model,enabled,median_first_token_ms) values
    ('or-text','text','Claude Sonnet','openrouter','anthropic/claude-sonnet-5.6',true,null)`);
  const probeAt = new Date(now.getTime() + 1_000);
  await db.query(
    "insert into provider_transport_samples(provider,at,rtt_ms) values ('openrouter',$1,null),('nexara',$1,null)",
    [probeAt],
  );
  const res = await publicModelStatus(db, new Date(probeAt.getTime() + 1_000));
  expect(res.models.find(m => m.name === 'Claude Sonnet')).toMatchObject({ status: 'red', reason: 'unavailable' });
  expect(res.models.find(m => m.kind === 'speech' && m.name.includes('Realtime'))).toMatchObject({ status: 'red', reason: 'unavailable' });
  expect(res.servers.speech.status).toBe('red');
  expect(res.servers.llm.status).toBe('red');
});
