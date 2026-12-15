import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';

const reviewSecret = 'dedicated-practice-worker-secret';
const workerPrefix = '/internal/review-worker/practice';
const cabinetPrefix = '/cabinet/api';
const csrf = { 'x-cabinet-request': '1' };
let core: Awaited<ReturnType<typeof startCoreApp>> | undefined;

afterEach(async () => {
  await core?.stop();
  core = undefined;
  vi.unstubAllEnvs();
});

it('проводит владельца от цели до завершённого кабинетом отчёта через аутентифицированный worker API', async () => {
  vi.stubEnv('PRACTICE_ENABLED', 'true');
  vi.stubEnv('PRACTICE_MODEL_KEY', 'fake-smart');
  const { app, db, allow } = core = await startCoreApp({ reviewWorkerSecret: reviewSecret });
  const login = async (email: string) => {
    await allow(email);
    expect((await app.inject({ method: 'POST', url: '/internal/auth/start',
      headers: { 'x-node-secret': SECRET }, payload: { email } })).statusCode).toBe(200);
    const confirmed = await app.inject({ method: 'POST', url: cabinetPrefix + '/auth/confirm', headers: csrf,
      payload: { email, code: FIXED_CODE } });
    expect(confirmed.statusCode).toBe(200);
    return String(confirmed.headers['set-cookie']).split(';')[0]!;
  };
  const alice = await login('practice-alice@example.test');
  const bob = await login('practice-bob@example.test');
  const request = (method: 'GET' | 'POST', path: string, cookie?: string, payload?: object, withCsrf = true) =>
    app.inject({ method, url: cabinetPrefix + path, headers: { ...(cookie ? { cookie } : {}), ...(withCsrf ? csrf : {}) },
      ...(payload ? { payload } : {}) });

  expect((await request('GET', '/goals')).statusCode).toBe(401);
  expect((await request('POST', '/goals', alice, { title: 'Backend', stage: 'technical' }, false)).statusCode).toBe(403);
  const created = await request('POST', '/goals', alice, { title: 'Backend', stage: 'technical' });
  expect(created.statusCode).toBe(200);
  const goalId = created.json().goal.id;
  expect((await request('GET', `/goals/${goalId}`, bob)).statusCode).toBe(404);

  const model = (await db.query<{ provider: string; model: string }>(
    "select provider,model from catalog_models where key='fake-smart'",
  )).rows[0]!;
  const identity = { workerId: 'practice-api-test', modelKey: 'fake-smart', provider: model.provider, modelName: model.model };
  const worker = (route: string, payload: object, secret = reviewSecret) =>
    app.inject({ method: 'POST', url: workerPrefix + route, headers: { 'x-review-worker-secret': secret }, payload });
  const practiceInput = { goalId, stage: 'technical', questionCount: 3, requestId: randomUUID() };
  expect((await worker('/claim', identity, SECRET)).statusCode).toBe(401);
  expect((await request('POST', '/practice/sessions', alice, practiceInput)).statusCode).toBe(503);
  expect((await worker('/claim', identity)).json()).toEqual({ job: null });
  const started = await request('POST', '/practice/sessions', alice, practiceInput);
  expect(started.statusCode).toBe(200);
  const sessionId = started.json().session.id;
  const path = `/practice/sessions/${sessionId}`;
  expect((await request('GET', path, bob)).statusCode).toBe(404);
  const first = (await worker('/claim', identity)).json().job;
  expect(first).toMatchObject({ input: { goal: { title: 'Backend' } }, testOnly: true });
  expect((await worker('/authorize', { jobId: first.jobId, token: first.token })).json()).toEqual({ accepted: true });
  expect((await worker('/finish', { jobId: first.jobId, token: first.token, outcome: 'completed',
    output: { feedback: null, nextQuestion: { question: 'Опишите исходную проблему', topic: 'Диагностика' } },
  })).json()).toEqual({ accepted: true });

  const rubric = { score: 4, reason: 'Приведена проверяемая деталь' };
  const feedback = {
    rubric: { relevance: rubric, structure: rubric, specificity: rubric, accuracy: { score: null, reason: 'Нет источника' } },
    quote: 'тайминги SQL', grounding: null, improvements: ['Сравнить результаты'],
    exampleStructure: 'Проблема → измерение → результат', followUp: 'Что могло повлиять на замер?',
  };
  for (let ordinal = 1; ordinal <= 3; ordinal++) {
    const session = (await request('GET', path, alice)).json().session;
    const input = { requestId: randomUUID(), turnId: session.turns.at(-1).id,
      answer: 'Мы записали тайминги SQL', version: session.version };
    expect((await request('POST', path + '/answers', alice, input)).statusCode).toBe(200);
    const job = (await worker('/claim', identity)).json().job;
    expect(job.input).toMatchObject({ ordinal, current: { answer: input.answer } });
    expect((await worker('/finish', { jobId: job.jobId, token: job.token, outcome: 'completed',
      output: { feedback, nextQuestion: ordinal < 3 ? { question: `Как подтвердить результат ${ordinal}?`, topic: 'Диагностика' } : null },
    })).json()).toEqual({ accepted: true });
  }
  const done = (await request('GET', path, alice)).json().session;
  expect(done).toMatchObject({ state: 'completed', testOnly: true });
  expect(done.turns.map((turn: { score: number }) => turn.score)).toEqual([80, 80, 80]);
  const progress = (await request('GET', `/practice/progress?goalId=${goalId}`, alice)).json();
  expect(progress.testStages.find((stage: { stage: string }) => stage.stage === 'technical').sampleSize).toBe(3);
});
