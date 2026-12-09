import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeMeeting, openMeeting } from '../src/meetings.js';
import { ingestEvents } from '../src/events.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { T0, newId, utter } from './helpers/meetings.js';

const prefix = '/cabinet/api';
const csrf = { 'x-cabinet-request': '1' };
const workerHeaders = { 'x-review-worker-secret': 'local-review-worker' };
describe('FINAL-01: кабинетная история и evidence review API', () => {
  let core: Awaited<ReturnType<typeof startCoreApp>>;
  beforeEach(async () => { core = await startCoreApp({ reviewWorkerSecret: 'local-review-worker' }); });
  afterEach(async () => { await core?.stop(); });
  async function login(email: string) {
    await core.allow(email);
    await core.app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email } });
    const response = await core.app.inject({ method: 'POST', url: prefix + '/auth/confirm', headers: csrf, payload: { email, code: FIXED_CODE } });
    return { userId: response.json().user.id as string, cookie: String(response.headers['set-cookie']).split(';')[0]! };
  }
  const get = (path: string, cookie?: string) => core.app.inject({ url: prefix + path, headers: cookie ? { cookie } : {} });
  const write = (method: 'POST' | 'DELETE', path: string, cookie: string, payload?: object, useCsrf = true) => core.app.inject({
    method, url: prefix + path, headers: { cookie, ...(useCsrf ? csrf : {}) }, ...(payload === undefined ? {} : { payload }),
  });

  it('uses bounded cursor pages and shared owner-scoped event lookup, requests persisted review, and deletes only closed owned history', async () => {
    const a = await login('review-owner@example.test'), b = await login('review-other@example.test');
    const meeting = await openMeeting(core.db, { userId: a.userId, title: 'Prepared session', now: T0 });
    const quote = 'Synthetic evidence phrase';
    const event = utter(meeting.meetingId, +T0 + 10, quote);
    const sameTime = utter(meeting.meetingId, event.at, 'Second evidence phrase');
    await ingestEvents(core.db, [event, sameTime], T0);
    const active = `/meetings/${meeting.meetingId}`;
    expect((await write('DELETE', active, a.cookie)).statusCode).toBe(409);
    expect((await get(active + '/events?limit=0', a.cookie)).statusCode).toBe(400);
    expect((await get(active + '/events', b.cookie)).statusCode).toBe(404);
    expect((await get(active + '/events/' + event.id, b.cookie)).statusCode).toBe(404);
    expect((await get(active + '/events/' + event.id, a.cookie)).json()).toEqual({ event });
    expect((await write('POST', active + '/review', a.cookie)).json()).toEqual({ state: 'not_applicable' });

    await closeMeeting(core.db, meeting.meetingId, 'user', new Date(+T0 + 100));
    const page = (await get(active + '/events?limit=1', a.cookie)).json();
    const next = (await get(active + '/events?limit=1&cursor=' + page.nextCursor, a.cookie)).json();
    const ids = [event.id, sameTime.id].sort();
    expect(page).toMatchObject({ meeting: { state: 'closed' }, events: [{ id: ids[0] }], nextCursor: expect.any(String) });
    expect(next).toMatchObject({ events: [{ id: ids[1] }], nextCursor: null });
    expect((await get(active, a.cookie)).json()).toMatchObject({ meeting: { id: meeting.meetingId }, events: [{ id: ids[0] }, { id: ids[1] }] });
    expect((await write('POST', active + '/review', a.cookie)).json()).toMatchObject({ state: 'worker_unavailable' });
    await core.app.inject({
      method: 'POST', url: '/internal/review-worker/heartbeat', headers: workerHeaders,
      payload: { workerId: 'product-review-worker-v2', protocolVersion: 2, modelStatus: 'verified' },
    });
    expect((await write('POST', active + '/review', a.cookie)).json()).toMatchObject({ state: 'pending', reviewVersion: 2 });
    expect((await write('POST', active + '/review', a.cookie)).json()).toMatchObject({ state: 'pending', reviewVersion: 2 });
    const claim = () => core.app.inject({ method: 'POST', url: '/internal/review-worker/v2/claim', headers: workerHeaders, payload: {} });
    const jobs = await Promise.all([claim(), claim()]);
    const leased = jobs.map(response => response.json().job).filter(Boolean);
    expect(leased).toHaveLength(1);
    const finishChunk = (job: { closureId: string; inputRevision: string; ordinal: number; token: string }, output: object) => core.app.inject({
      method: 'POST', url: '/internal/review-worker/v2/finish-chunk', headers: workerHeaders,
      payload: {
        meetingId: meeting.meetingId, closureId: job.closureId, inputRevision: job.inputRevision,
        ordinal: job.ordinal, token: job.token, ...output,
      },
    });
    const finishSynth = (job: { closureId: string; inputRevision: string; token: string }, output: object) => core.app.inject({
      method: 'POST', url: '/internal/review-worker/v2/finish-synthesis', headers: workerHeaders,
      payload: {
        meetingId: meeting.meetingId, closureId: job.closureId, inputRevision: job.inputRevision,
        token: job.token, ...output,
      },
    });
    expect((await finishChunk(leased[0], { outcome: 'failed' })).json()).toEqual({ accepted: true });
    expect((await get(active + '/review', a.cookie)).json()).toMatchObject({ state: 'failed', reviewVersion: 2 });
    expect((await write('POST', active + '/review', a.cookie)).json()).toMatchObject({ state: 'pending', reviewVersion: 2 });
    const retry = (await claim()).json().job;
    const item = { kind: 'topic', text: 'Fixture analysis', evidence: [{ eventId: event.id, quote }] };
    const v2Output = { items: [item], questionCoverage: [], observedGaps: [], practiceTopics: [] };
    expect((await finishChunk(retry, { outcome: 'completed', output: v2Output })).json()).toEqual({ accepted: true });
    const synth = (await claim()).json().job;
    expect(synth.stage).toBe('synthesis');
    expect((await finishSynth(synth, { outcome: 'completed', output: v2Output })).json()).toEqual({ accepted: true });
    expect((await get(active + '/review', a.cookie)).json()).toMatchObject({ state: 'ready', reviewVersion: 2,
      items: [item], coverage: { includedEvents: 2, totalEligibleEvents: 2, coveredEvents: 2, deliveryConfirmed: false } });
    await ingestEvents(core.db, [utter(meeting.meetingId, +T0 + 20, 'Late evidence')], T0);
    expect((await get(active + '/review', a.cookie)).json()).toEqual({ state: 'outdated' });
    expect((await get(active + '/review', b.cookie)).statusCode).toBe(404);
    expect((await write('DELETE', active, a.cookie, undefined, false)).statusCode).toBe(403);
    expect((await write('DELETE', active, a.cookie)).json()).toEqual({ deleted: true });
    expect((await get(active + '/review', a.cookie)).statusCode).toBe(404);
  });

  it('does not start a paid/worker job when review is disabled and preserves the exact unavailable state', async () => {
    await core.stop();
    core = await startCoreApp();
    const a = await login('review-disabled@example.test');
    const meeting = await openMeeting(core.db, { userId: a.userId, title: 'Closed', now: T0 });
    await ingestEvents(core.db, [utter(meeting.meetingId, +T0 + 1, 'Synthetic phrase')], T0);
    await closeMeeting(core.db, meeting.meetingId, 'user', new Date(+T0 + 2));
    expect((await get(`/meetings/${meeting.meetingId}/review`, a.cookie)).json()).toEqual({ state: 'unavailable' });
    expect((await write('POST', `/meetings/${meeting.meetingId}/review`, a.cookie)).json()).toEqual({ state: 'unavailable' });
    const worker = await core.app.inject({ method: 'POST', url: '/internal/review-worker/claim', headers: { 'x-review-worker-secret': 'unused' }, payload: {} });
    expect(worker.statusCode).toBe(401);
  });
});
