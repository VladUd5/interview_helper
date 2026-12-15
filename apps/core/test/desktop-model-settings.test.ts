import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair, newId, type UserDto } from '@ia/shared';
import type { Db } from '../src/db.js';
import { createCoreApp } from '../src/http.js';
import { createSigner } from '../src/auth/tokens.js';
import { loadCoreConfig } from '../src/config.js';
import { captureLog } from './helpers/log.js';

const path = '/desktop/v1/models';
const makeModel = (key: string, kind: 'speech' | 'text' | 'vision', enabled = true,
  provider = 'fake', medianFirstTokenMs: number | null = null) => ({
  key, kind, enabled, provider, model: `private-${key}`, title: key,
  reasoning: 'off', fallbacks: [], first_token_deadline_ms: 3000, median_first_token_ms: medianFirstTokenMs,
});

/** In-memory SQL boundary only: routes, bearer verification, catalog and settings stay real. */
class ModelDb {
  models = [makeModel('speech', 'speech'), makeModel('text-a', 'text'), makeModel('text-b', 'text'),
    makeModel('vision-a', 'vision'), makeModel('disabled', 'text', false)];
  defaults = new Map([['text', 'text-a'], ['vision', 'vision-a'], ['speech', 'speech'], ['fast', 'text-a']]);
  users = new Map<string, boolean>();
  settings = new Map<string, { speech_model: string | null; text_model: string | null; vision_model: string | null }>();
  latencyRows: object[] = [];
  transportRows: object[] = [];
  async query(sql: string, params: unknown[] = []) {
    const result = (rows: object[]) => ({ rows, rowCount: rows.length });
    if (sql.includes('from users u left join allowed_emails ae')) {
      const id = String(params[0]);
      return result(this.users.has(id) ? [{
        id, email: id + '@example.test', role: 'user', created_at: new Date(0), allowed: this.users.get(id),
      }] : []);
    }
    if (sql.includes('from catalog_models m join latency_samples')) return result(this.latencyRows);
    if (sql.includes('from provider_transport_samples')) return result(this.transportRows);
    if (sql.startsWith('select * from catalog_models')) {
      return result(this.models.filter((m) => !sql.includes('where enabled') || m.enabled).sort((a, b) => a.key.localeCompare(b.key)));
    }
    if (sql === 'select name, model_key from app_defaults') {
      return result([...this.defaults].map(([name, model_key]) => ({ name, model_key })));
    }
    if (sql.startsWith('select speech_model, text_model, vision_model from user_settings')) {
      const row = this.settings.get(String(params[0]));
      return result(row ? [row] : []);
    }
    if (sql === 'select kind, enabled from catalog_models where key = $1') {
      return result(this.models.filter((m) => m.key === params[0]));
    }
    const column = /insert into user_settings \(user_id, (speech_model|text_model|vision_model)\)/.exec(sql)?.[1];
    if (column) {
      const id = String(params[0]);
      const row = this.settings.get(id) ?? { speech_model: null, text_model: null, vision_model: null };
      this.settings.set(id, { ...row, [column]: params[1] });
      return result([]);
    }
    throw new Error(`Unexpected test SQL: ${sql}`);
  }
}

describe('desktop model settings: authenticated owner and safe catalog projection', () => {
  let database: ModelDb;
  let app: ReturnType<typeof createCoreApp>;
  let alice: string;
  let bob: string;
  let aliceId: string;
  let bobId: string;
  beforeEach(async () => {
    database = new ModelDb();
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const token = async () => {
      const user: UserDto = { id: newId(), email: `${newId()}@example.test`, role: 'user', createdAt: '2026-11-27T00:00:00.000Z' };
      database.users.set(user.id, true);
      return { id: user.id, token: await signer.sign(user) };
    };
    const a = await token(), b = await token();
    alice = a.token; aliceId = a.id; bob = b.token; bobId = b.id;
    app = createCoreApp({ db: database as unknown as Db, signer, config: loadCoreConfig({}),
      mailer: { sendCode: async () => { throw new Error('No mail in model tests'); } }, log: captureLog([]) });
  });
  afterEach(async () => { await app?.close(); });
  const get = (token = alice) => app.inject({ url: path, headers: { authorization: `Bearer ${token}` } });
  const put = (payload: object, token = alice) => app.inject({ method: 'PUT', url: path,
    headers: { authorization: `Bearer ${token}` }, payload });

  it('lists enabled speech/text/vision public fields and leaves absent choices null', async () => {
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ choices: { speech: null, text: null, vision: null }, defaults: { speech: 'speech', text: 'text-a', vision: 'vision-a' },
      models: [
        { key: 'disabled', kind: 'text', title: 'disabled', provider: 'fake', reasoning: 'off', enabled: false, features: [] },
        { key: 'speech', kind: 'speech', title: 'speech', provider: 'fake', reasoning: 'off', enabled: true, features: [] },
        { key: 'text-a', kind: 'text', title: 'text-a', provider: 'fake', reasoning: 'off', enabled: true, features: [] },
        { key: 'text-b', kind: 'text', title: 'text-b', provider: 'fake', reasoning: 'off', enabled: true, features: [] },
        { key: 'vision-a', kind: 'vision', title: 'vision-a', provider: 'fake', reasoning: 'off', enabled: true, features: [] },
      ], latency: { models: {}, updatedAt: null } });
  });

  it('persists speech selections only for the bearer owner and returns the current shape', async () => {
    const speechResponse = await put({ kind: 'speech', key: 'speech' });
    expect(speechResponse.statusCode).toBe(200);
    expect(speechResponse.json().choices).toEqual({ speech: 'speech', text: null, vision: null });
    expect((await get(bob)).json().choices).toEqual({ speech: null, text: null, vision: null });
    const response = await put({ kind: 'text', key: 'text-b' });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices).toEqual({ speech: 'speech', text: 'text-b', vision: null });
    expect((await get()).json()).toEqual(response.json());
    expect((await get(bob)).json().choices).toEqual({ speech: null, text: null, vision: null });
    expect((await put({ kind: 'vision', key: 'vision-a' }, bob)).json().choices).toEqual({ speech: null, text: null, vision: 'vision-a' });
    expect((await get()).json().choices).toEqual({ speech: 'speech', text: 'text-b', vision: null });
  });

  it('exposes a measured median only for enabled vision profiles that are not fixtures', async () => {
    database.models.push(makeModel('vision-measured', 'vision', true, 'codex-local', 850),
      makeModel('vision-fake-measured', 'vision', true, 'fake', 5),
      makeModel('text-measured', 'text', true, 'codex-local', 450),
      makeModel('vision-negative', 'vision', true, 'codex-local', -10));
    const response = await get();
    expect(response.statusCode).toBe(200);
    const models = response.json<{ models: { key: string; medianFirstTokenMs?: number }[] }>().models;
    expect(models.filter(model => model.medianFirstTokenMs !== undefined)).toMatchObject([
      { key: 'text-measured', medianFirstTokenMs: 450 }, { key: 'vision-measured', medianFirstTokenMs: 850 },
    ]);
  });

  it('returns sanitized trusted route metrics from the authenticated read path, never client-supplied values', async () => {
    const now = Date.now();
    database.latencyRows = [{ key: 'text-a', last: 410, p50: 430, p95: 600, n: 7,
      measured_at: new Date(now - 10_000) }];
    database.transportRows = [{ key: 'text-a', last: 90, p50: 95, p95: 120, n: 12,
      measured_at: new Date(now - 5_000) }];
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json().latency.models['text-a'].ttft).toMatchObject({
      lastMs: 410, p50Ms: 430, p95Ms: 600, sampleCount: 7,
      source: 'live-traffic', boundary: 'node-provider-dispatch-to-visible-content', mode: 'unknown', stale: false,
    });
    expect(response.json().latency.models['text-a'].apiRtt).toMatchObject({
      lastMs: 90, p50Ms: 95, p95Ms: 120, sampleCount: 12,
      source: 'transport-probe', boundary: 'node-https-models-list', mode: 'pool', stale: false,
    });
    expect((await get(bob)).json().latency.models['text-a']).toEqual(response.json().latency.models['text-a']);
    expect(JSON.stringify(response.json())).not.toMatch(/transcript|prompt|token|credential|audio/i);
    expect((await put({ kind: 'text', key: 'text-b', latency: { ttft: { p50Ms: 0 } } })).statusCode).toBe(400);
  });

  it('treats removed, disabled or wrong-kind saved keys and defaults as absent', async () => {
    database.settings.set(aliceId, { speech_model: null, text_model: 'disabled', vision_model: 'missing' });
    database.defaults.set('text', 'disabled'); database.defaults.set('vision', 'text-a');
    expect((await get()).json().unavailable).toEqual(['text', 'vision']);
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json().choices).toEqual({ speech: null, text: null, vision: null });
    expect(response.json().defaults).toEqual({ speech: 'speech', text: null, vision: null });
    database.settings.set(aliceId, { speech_model: null, text_model: 'vision-a', vision_model: 'disabled' });
    database.defaults.set('text', 'missing');
    expect((await get()).json().choices).toEqual({ speech: null, text: null, vision: null });
    expect((await get()).json().defaults).toEqual({ speech: 'speech', text: null, vision: null });
  });

  it('rejects wrong-kind, disabled and missing models and strict-body violations without changing choices', async () => {
    expect((await put({ kind: 'text', key: 'text-b' })).statusCode).toBe(200);
    for (const payload of [{ kind: 'text', key: 'vision-a' }, { kind: 'vision', key: 'text-a' },
      { kind: 'text', key: 'disabled' }, { kind: 'text', key: 'missing' },
      { kind: 'text', key: '' }, { kind: 'text' }, { kind: 'text', key: 'text-a', userId: bobId }]) {
      const response = await put(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('invalid');
    }
    expect((await get()).json().choices).toEqual({ speech: null, text: 'text-b', vision: null });
    expect((await get(bob)).json().choices).toEqual({ speech: null, text: null, vision: null });
  });

  it('requires a valid existing allowed bearer owner for reads and writes', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      for (const headers of [{}, { authorization: 'Bearer bad' }]) {
        expect((await app.inject({ method, url: path, headers,
          ...(method === 'PUT' ? { payload: { kind: 'text', key: 'text-a' } } : {}) })).statusCode).toBe(401);
      }
    }
    database.users.set(aliceId, false);
    expect((await get()).statusCode).toBe(403);
    expect((await put({ kind: 'text', key: 'text-a' })).statusCode).toBe(403);
    database.users.delete(aliceId);
    expect((await get()).statusCode).toBe(401);
    expect(database.settings.size).toBe(0);
  });
});
