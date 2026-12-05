import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeMeeting, openMeeting, resumeMeeting } from '../src/meetings.js';
import { ingestEvents } from '../src/events.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { T0, utter } from './helpers/meetings.js';

const WORKER_SECRET = 'review-worker-test';

describe('D12: отдельный серверный разбор', () => {
  let core: Awaited<ReturnType<typeof startCoreApp>>;
  beforeEach(async () => { core = await startCoreApp({ reviewWorkerSecret: WORKER_SECRET }); });
  afterEach(async () => { await core?.stop(); });

  async function login(email: string) {
    await core.allow(email);
    const headers = { 'x-node-secret': SECRET };
    await core.app.inject({ method: 'POST', url: '/internal/auth/start', headers, payload: { email } });
    const response = await core.app.inject({ method: 'POST', url: '/internal/auth/confirm',
      headers, payload: { email, code: FIXED_CODE } });
    return response.json<{ token: string; user: { id: string } }>();
  }

  async function fixture() {
    const { user, token } = await login('alice@example.test');
    const { meetingId } = await openMeeting(core.db, { userId: user.id, title: 'Synthetic interview', now: T0 });
    const event = utter(meetingId, +T0 + 10, 'План проверили на выборке.');
    await ingestEvents(core.db, [event], T0);
    await closeMeeting(core.db, meetingId, 'silence', new Date(+T0 + 100));
    return { meetingId, token, event };
  }

  const review = (meetingId: string, token: string, method: 'GET' | 'POST' = 'GET') =>
    core.app.inject({ method, url: `/desktop/v1/history/${meetingId}/review`, headers: { authorization: `Bearer ${token}` } });
  const worker = (action: string, payload: object = {}, secret = WORKER_SECRET) =>
    core.app.inject({ method: 'POST', url: '/internal/review-worker/' + action,
      headers: { 'x-review-worker-secret': secret }, payload });
  const claim = async () => (await worker('claim')).json().job;

  it('требует явного запроса владельца, выдаёт одно задание и публикует точную ссылку', async () => {
    const { meetingId, token, event } = await fixture();
    const bob = await login('bob@example.test');
    expect((await review(meetingId, bob.token, 'POST')).statusCode).toBe(404);
    expect((await worker('claim', {}, SECRET)).statusCode).toBe(401);
    expect(await claim()).toBeNull();
    expect((await review(meetingId, token, 'POST')).json()).toMatchObject({ state: 'pending' });
    expect((await review(meetingId, token, 'POST')).json()).toMatchObject({ state: 'pending' });
    const jobs = await Promise.all([claim(), claim()]);
    expect(jobs.filter(Boolean)).toHaveLength(1);
    const job = jobs.find(Boolean);
    expect(job.events).toEqual([{ eventId: event.id, text: 'План проверили на выборке.',
      type: 'utterance', lane: 'them', outcome: null, turnId: null, offsetMs: 10 }]);
    const input = { meetingId, token: job.token, outcome: 'completed', items: [
      { kind: 'observation', text: 'Была проверка.', evidence: [{ eventId: event.id, quote: 'проверили на выборке' }] },
    ] };
    expect((await worker('finish', input)).json()).toEqual({ accepted: true });
    expect((await worker('finish', input)).json()).toEqual({ accepted: false });
    expect((await review(meetingId, token)).json()).toMatchObject({
      state: 'ready', meetingId, closureId: job.closureId, inputRevision: job.inputRevision, reviewVersion: 1,
      coverage: { includedEvents: 1, storedEventsAtLeast: 1, truncated: false, deliveryConfirmed: false },
      items: [{ evidence: [{ eventId: event.id, turnId: null, offsetMs: 10, quote: 'проверили на выборке' }] }],
    });
    expect((await review(meetingId, token, 'POST')).json()).toMatchObject({ state: 'ready' });
    const follow = (accessToken: string) => core.app.inject({
      url: `/desktop/v1/history/${meetingId}/events/${event.id}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect((await follow(token)).json()).toEqual({ event });
    expect((await follow(bob.token)).statusCode).toBe(404);
    await core.db.query('delete from meeting_events where id = $1', [event.id]);
    expect((await follow(token)).statusCode).toBe(404);
    expect((await core.db.query('select result from evidence_review_jobs where meeting_id = $1', [meetingId])).rows)
      .toEqual([{ result: null }]);
    expect((await review(meetingId, token)).json()).toEqual({ state: 'outdated' });
    expect((await review(meetingId, token, 'POST')).json()).toEqual({ state: 'empty' });
  });

  it('запоздалая реплика и повторное открытие делают lease и результат неприменимыми', async () => {
    const { meetingId, token } = await fixture();
    await review(meetingId, token, 'POST');
    const first = await claim();
    const late = utter(meetingId, +T0 + 20, 'Поздняя реплика');
    await ingestEvents(core.db, [late], T0);
    expect((await worker('finish', { meetingId, token: first.token, outcome: 'completed', items: [] })).json())
      .toEqual({ accepted: false });
    expect((await review(meetingId, token)).json()).toEqual({ state: 'outdated' });
    await review(meetingId, token, 'POST');
    const next = await claim();
    expect(next.inputRevision).not.toBe(first.inputRevision);
    await resumeMeeting(core.db, meetingId, new Date(+T0 + 200));
    expect((await review(meetingId, token)).json()).toEqual({ state: 'not_applicable' });
    expect((await worker('finish', { meetingId, token: next.token, outcome: 'completed', items: [] })).json())
      .toEqual({ accepted: false });
  });

  it('не публикует ссылку на чужую реплику и не ломает историю', async () => {
    const { meetingId, token, event } = await fixture();
    const bob = await login('bob@example.test');
    const other = await openMeeting(core.db, { userId: bob.user.id, title: 'Other meeting', now: T0 });
    const foreign = utter(other.meetingId, +T0, 'План проверили на выборке.');
    await ingestEvents(core.db, [foreign], T0);
    await review(meetingId, token, 'POST');
    const job = await claim();
    expect((await worker('finish', { meetingId, token: job.token, outcome: 'completed', items: [
      { kind: 'observation', text: 'Была проверка.', evidence: [{ eventId: foreign.id, quote: 'проверили на выборке' }] },
    ] })).json()).toEqual({ accepted: true });
    expect((await review(meetingId, token)).json()).toEqual({ state: 'failed' });
    const history = await core.app.inject({ url: `/desktop/v1/history/${meetingId}`, headers: { authorization: `Bearer ${token}` } });
    expect(history.json()).toMatchObject({ events: [event] });
    await review(meetingId, token, 'POST');
    const next = await claim();
    const deleted = await core.app.inject({ method: 'DELETE', url: `/desktop/v1/history/${meetingId}`,
      headers: { authorization: `Bearer ${token}` } });
    expect(deleted.json()).toEqual({ deleted: true });
    expect((await worker('finish', { meetingId, token: next.token, outcome: 'completed', items: [] })).json())
      .toEqual({ accepted: false });
    expect((await review(meetingId, token)).statusCode).toBe(404);
  });

  it('не запускает разбор без отдельно настроенного исполнителя', async () => {
    await core.stop();
    core = await startCoreApp();
    const { meetingId, token, event } = await fixture();
    expect((await review(meetingId, token, 'POST')).json()).toEqual({ state: 'unavailable' });
    expect((await worker('claim')).statusCode).toBe(401);
    const history = await core.app.inject({ url: `/desktop/v1/history/${meetingId}`, headers: { authorization: `Bearer ${token}` } });
    expect(history.json()).toMatchObject({ events: [event] });
  });

  it('не оставляет lease висеть при невалидном Unicode в выводе', async () => {
    const { meetingId, token, event } = await fixture();
    await review(meetingId, token, 'POST');
    const job = await claim();
    const response = await worker('finish', { meetingId, token: job.token, outcome: 'completed', items: [
      { kind: 'observation', text: '\ud800', evidence: [{ eventId: event.id, quote: 'проверили' }] },
    ] });
    expect(response.statusCode).toBe(200);
    expect((await review(meetingId, token)).json()).toEqual({ state: 'failed' });
  });

  it('ограничивает выборку, а правка даже вне выборки инвалидирует результат', async () => {
    const { meetingId, token, event } = await fixture();
    const newer = Array.from({ length: 102 }, (_, i) => utter(meetingId, +T0 + 11 + i, 'Реплика'));
    await ingestEvents(core.db, newer, T0);
    await review(meetingId, token, 'POST');
    const job = await claim();
    expect(job.events.map((entry: { eventId: string }) => entry.eventId)).toEqual(newer.slice(2).map(entry => entry.id));
    expect(job.coverage).toEqual({
      storedEventsAtLeast: 101, includedEvents: 100, truncated: true, deliveryConfirmed: false,
    });
    expect((await worker('finish', { meetingId, token: job.token, outcome: 'completed', items: [] })).json())
      .toEqual({ accepted: true });
    await core.db.query("update meeting_events set payload = jsonb_set(payload, '{text}', to_jsonb($2::text)) where id = $1",
      [event.id, 'Исправленная реплика']);
    expect((await review(meetingId, token)).json()).toEqual({ state: 'outdated' });
  });

  it('возвращает истёкший lease в очередь и ограничивает число попыток', async () => {
    const { meetingId, token } = await fixture();
    await review(meetingId, token, 'POST');
    const lost = await claim();
    await core.db.query("update evidence_review_jobs set lease_until = clock_timestamp() - interval '1 second'");
    const next = await claim();
    expect(next.token).not.toBe(lost.token);
    expect((await worker('finish', { meetingId, token: lost.token, outcome: 'completed', items: [] })).json())
      .toEqual({ accepted: false });
    for (let attempt = 2; attempt <= 3; attempt++) {
      const leased = attempt === 2 ? next : await claim();
      expect((await worker('finish', { meetingId, token: leased.token, outcome: 'retryable' })).json())
        .toEqual({ accepted: true });
      await core.db.query("update evidence_review_jobs set available_at = clock_timestamp() - interval '1 second'");
    }
    expect(await claim()).toBeNull();
    expect((await review(meetingId, token)).json()).toEqual({ state: 'failed' });
  });
});
