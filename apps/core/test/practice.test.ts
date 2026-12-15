import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authorizePracticeLease, claimPracticeJob, finishPracticeJob, type ClaimedPracticeJob } from '../src/practice-jobs.js';
import {
  answerPractice, archiveGoal, createGoal, endPracticeSession, listGoals, listPracticeSessions, readGoal, readMeetingGoal,
  readPracticeProgress, readPracticeSession, retryPractice, startPracticeSession, updateGoal,
  type PracticeConfig,
} from '../src/practice.js';
import { allowEmail } from '../src/auth/codes.js';
import { loadCommercialPolicy, setCommercialPolicy } from '../src/commercial-policy.js';
import type { Db } from '../src/db.js';
import { ensureTrial, readEntitlements, syncCommercialPlans } from '../src/entitlements.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';

const config: PracticeConfig = { enabled: true, modelKey: 'fake-smart', allowTestModel: true };
const worker = { workerId: 'test-worker', modelKey: 'fake-smart', provider: 'fake', modelName: 'mock-model' };
const first = { feedback: null, nextQuestion: { question: 'Как вы исследовали проблему?', topic: 'Диагностика' } };
const answer = 'Сначала измерил время ожидания и сравнил журналы.';
const score = (value: number | null) => ({ score: value, reason: value === null ? 'Нет источника' : 'В ответе есть пример' });
const feedback = {
  rubric: { relevance: score(4), structure: score(3), specificity: score(1), accuracy: score(null) },
  quote: 'измерил время ожидания', grounding: null,
  improvements: ['Добавить измеримый результат'], exampleStructure: 'Ситуация → действия → результат',
  followUp: 'Как изменился результат?',
};

describe('Цели и адаптивные тренировки', () => {
  let db: Db, drop: () => Promise<void>, alice: string, bob: string;
  beforeEach(async () => {
    ({ db, drop } = await testDb());
    alice = await insertUser(db, 'alice');
    bob = await insertUser(db, 'bob');
    await allowEmail(db, 'alice@example.com');
    await allowEmail(db, 'bob@example.com');
    await db.query("insert into catalog_models (key,kind,provider,model,title) values ('fake-smart','text','fake','mock-model','Test')");
  });
  afterEach(async () => { await drop?.(); });
  const claim = () => claimPracticeJob(db, worker, config);
  const finish = (job: ClaimedPracticeJob, output: object) =>
    finishPracticeJob(db, { jobId: job.jobId, token: job.token, outcome: 'completed', output }, config);

  async function fixture() {
    const goal = await createGoal(db, alice, { title: 'Инженер', stage: 'technical', jobDescription: 'Вакансия разработки SQL.' });
    const input = { goalId: goal.id, stage: 'technical' as const, questionCount: 3, requestId: randomUUID() };
    return { goal, input };
  }

  it('не принимает чужой контекст, сохраняет снимки, архив, историю, курсор и удаление контекста', async () => {
    const foreign = await insertContext(db, 'bob');
    await expect(createGoal(db, alice, { title: 'Чужая', stage: 'technical', contextId: foreign }))
      .rejects.toMatchObject({ code: 'not_found' });
    const owned = await insertContext(db, 'alice');
    const one = await createGoal(db, alice, { title: 'Своя', stage: 'technical', contextId: owned });
    const two = await createGoal(db, alice, { title: 'Другая', stage: 'technical' });
    await expect(readGoal(db, bob, one.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(readMeetingGoal(db, bob, one.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(updateGoal(db, alice, two.id, { contextId: foreign })).rejects.toMatchObject({ code: 'not_found' });
    expect(await readMeetingGoal(db, alice, one.id)).toEqual({
      id: one.id, title: 'Своя', role: '', stage: 'technical', contextId: owned,
    });
    const firstPage = await listGoals(db, alice, { limit: 1 });
    const secondPage = await listGoals(db, alice, { limit: 1, cursor: firstPage.nextCursor! });
    expect(firstPage.goals[0]!.id).toBe(two.id);
    expect(secondPage.goals[0]!.id).toBe(one.id);
    expect(secondPage.nextCursor).toBeNull();
    await claim();
    const session = await startPracticeSession(db, alice, {
      goalId: one.id, stage: 'technical', questionCount: 3, requestId: randomUUID(),
    }, config);
    await db.query('delete from contexts where id=$1', [owned]);
    await updateGoal(db, alice, one.id, { title: 'Другое название' });
    await archiveGoal(db, alice, one.id);
    await expect(readMeetingGoal(db, alice, one.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(readGoal(db, alice, one.id)).resolves.toMatchObject({ title: 'Другое название', contextId: null });
    await expect(readPracticeSession(db, alice, session.id)).resolves.toMatchObject({
      goalSnapshot: { title: 'Своя', contextId: owned },
    });
    expect((await listPracticeSessions(db, alice, { goalId: one.id })).sessions).toHaveLength(1);
  });

  it('идемпотентно проводит три вопроса, сохраняет проверенную цитату и отделяет test-only прогресс', async () => {
    const { input } = await fixture();
    await expect(startPracticeSession(db, alice, input, config)).rejects.toMatchObject({ code: 'unavailable' });
    expect((await claimPracticeJob(db, worker, { ...config, allowTestModel: false })).job).toBeNull();
    await claim();
    const sessions = await Promise.all([startPracticeSession(db, alice, input, config), startPracticeSession(db, alice, input, config)]);
    expect(sessions[0].id).toBe(sessions[1].id);
    const id = sessions[0].id;
    await expect(startPracticeSession(db, alice, { ...input, requestId: randomUUID() }, config))
      .rejects.toMatchObject({ code: 'not_resumable' });
    await expect(readPracticeSession(db, bob, id)).rejects.toMatchObject({ code: 'not_found' });
    const simultaneousClaims = await Promise.all([claim(), claim()]);
    expect(simultaneousClaims.filter(result => result.job)).toHaveLength(1);
    const initialJob = simultaneousClaims.find(result => result.job)!.job!;
    expect(initialJob).toMatchObject({ kind: 'question', testOnly: true, input: { goal: { title: 'Инженер' }, prior: [] } });
    expect(await finish(initialJob, first)).toEqual({ accepted: true });
    expect(await finish(initialJob, first)).toEqual({ accepted: false });
    for (let ordinal = 1; ordinal <= 3; ordinal++) {
      const session = await readPracticeSession(db, alice, id);
      const turn = session.turns.at(-1)!;
      const answerInput = { turnId: turn.id, answer, requestId: randomUUID(), version: session.version };
      await expect(answerPractice(db, alice, id, { ...answerInput, turnId: randomUUID() }, config))
        .rejects.toMatchObject({ code: 'not_found' });
      await expect(answerPractice(db, alice, id, { ...answerInput, version: session.version - 1 }, config))
        .rejects.toMatchObject({ code: 'not_resumable' });
      const submitted = await Promise.all([answerPractice(db, alice, id, answerInput, config), answerPractice(db, alice, id, answerInput, config)]);
      expect(submitted[0].version).toBe(submitted[1].version);
      const job = (await claim()).job!;
      expect(job.input.current?.answer).toBe(answer);
      expect(job.input.prior).toHaveLength(ordinal - 1);
      expect(await finish(job, { feedback, nextQuestion: ordinal < 3
        ? { question: `Уточните детали измерения ${ordinal}`, topic: first.nextQuestion.topic } : null }))
        .toEqual({ accepted: true });
    }
    const completed = await readPracticeSession(db, alice, id);
    expect(completed).toMatchObject({ state: 'completed', nextTurn: 3, testOnly: true });
    expect(completed.turns.map(turn => turn.score)).toEqual([53, 53, 53]);
    const progress = await readPracticeProgress(db, alice, input.goalId);
    expect(progress.stages.find(stage => stage.stage === 'technical')).toMatchObject({ sampleSize: 0 });
    expect(progress.testStages.find(stage => stage.stage === 'technical')).toMatchObject({
      sampleSize: 3, averageScore: 53, assessedDimensions: { accuracy: 0 },
      weakTopics: [{ topic: 'Диагностика', sampleSize: 3, averageScore: 53 }],
    });
  });

  it('повторяет после отказа, не принимает поддельную цитату, просроченную аренду или результат после отмены', async () => {
    const { input } = await fixture();
    await claim();
    const session = await startPracticeSession(db, alice, input, config);
    const deadWorkerJob = (await claim()).job!;
    await db.query("update practice_jobs set lease_until=now()-interval '1 second' where id=$1", [deadWorkerJob.jobId]);
    const reclaimedJob = (await claim()).job!;
    expect(reclaimedJob.token).not.toBe(deadWorkerJob.token);
    expect(await finish(deadWorkerJob, first)).toEqual({ accepted: false });
    expect(await finish(reclaimedJob, first)).toEqual({ accepted: true });
    const ready = await readPracticeSession(db, alice, session.id);
    await answerPractice(db, alice, session.id, { turnId: ready.turns[0]!.id, answer,
      requestId: randomUUID(), version: ready.version }, config);
    const claimed = (await claim()).job!;
    await finish(claimed, { feedback: { ...feedback, quote: 'Выдуманная цитата' }, nextQuestion: first.nextQuestion });
    const failed = await readPracticeSession(db, alice, session.id);
    expect(failed.turns[0]).toMatchObject({ state: 'failed', error: 'invalid_feedback', feedback: null });
    await retryPractice(db, alice, session.id, failed.version, config);
    const retry = (await claim()).job!;
    expect(await authorizePracticeLease(db, retry, config)).toEqual({ accepted: true });
    await endPracticeSession(db, alice, session.id);
    expect(await authorizePracticeLease(db, retry, config)).toEqual({ accepted: false });
    expect(await finish(retry, { feedback, nextQuestion: first.nextQuestion })).toEqual({ accepted: false });
    expect((await readPracticeSession(db, alice, session.id)).state).toBe('abandoned');
  });

  it('переносит в тренировку только подтверждённую тему своего разбора, без текста при отсутствии RAG opt-in', async () => {
    const meeting = randomUUID();
    const event = randomUUID();
    const cited = 'Обсудили SQL и измерение времени запроса';
    await db.query(`insert into meetings(id,user_id,title,started_at,ended_at,state,last_event_at)
      values($1,$2,'Собеседование',now()-interval '1 minute',now(),'closed',now())`, [meeting, alice]);
    await db.query(`insert into meeting_events(id,meeting_id,at,type,payload)
      values($1,$2,now(),'utterance',$3)`, [event, meeting, { text: cited }]);
    await db.query(`insert into evidence_review_jobs(meeting_id,closed_at,input_revision,state,review_version,processing_stage,result)
      select id,ended_at,evidence_revision,'ready',2,'ready',$2 from meetings where id=$1`, [meeting, {
      practiceTopics: [
        { topic: 'SQL', priority: 'high', evidence: [{ eventId: event, quote: cited }] },
        { topic: 'Ложная тема', priority: 'high', evidence: [{ eventId: event, quote: 'Не было сказано' }] },
      ],
    }]);
    await claim();
    const other = await createGoal(db, bob, { title: 'Чужой пользователь', stage: 'technical' });
    await expect(startPracticeSession(db, bob, { goalId: other.id, reviewMeetingId: meeting,
      requestId: randomUUID(), stage: 'technical', questionCount: 3 }, config)).rejects.toMatchObject({ code: 'not_found' });
    const { input } = await fixture();
    await expect(startPracticeSession(db, alice, { ...input, reviewMeetingId: meeting, focusTopic: 'Ложная тема' }, config))
      .rejects.toMatchObject({ code: 'invalid' });
    const session = await startPracticeSession(db, alice, { ...input, reviewMeetingId: meeting }, config);
    const job = (await claim()).job!;
    expect(job.input.goal.focusTopics).toEqual(['SQL']);
    expect(job.input.evidence).toEqual([]);
    await finish(job, first);
    await db.query("insert into user_embedding_settings(user_id,enabled) values($1,true)", [alice]);
    const ready = await readPracticeSession(db, alice, session.id);
    await answerPractice(db, alice, session.id, { turnId: ready.turns[0]!.id, answer,
      requestId: randomUUID(), version: ready.version }, config);
    const rated = (await claim()).job!;
    expect(rated.input.evidence).toEqual([cited]);
    const supported = { ...feedback, rubric: { ...feedback.rubric, accuracy: score(4) },
      grounding: { index: 0, quote: 'измерение времени запроса' } };
    await finish(rated, { feedback: supported, nextQuestion: { question: 'Что изменилось после замера?', topic: 'SQL' } });
    const earned = (await readPracticeSession(db, alice, session.id)).turns[0]!;
    expect(earned.feedback?.grounding).toBe(`meeting-event:${event}`);
    expect(earned.score).toBe(60);
  });

  it('резервирует лимит и цену до выдачи данных провайдеру и отклоняет отозванный grant', async () => {
    const policy = loadCommercialPolicy(commercialTestEnv());
    setCommercialPolicy(db, policy);
    await syncCommercialPlans(db, policy);
    await db.query(`insert into account_access(user_id,state,verified_at,consent_version,consented_at,created_at,updated_at)
      values($1,'active',now(),$2,now(),now(),now())`, [alice, policy.policyVersion]);
    await ensureTrial(db, alice, new Date(), policy);
    const { input } = await fixture();
    await claim();
    const session = await startPracticeSession(db, alice, input, config);
    const initial = (await claim()).job!;
    expect((await db.query('select kind,state from usage_reservations')).rows)
      .toEqual([{ kind: 'text_requests', state: 'reserved' }]);
    await finish(initial, first);
    const ready = await readPracticeSession(db, alice, session.id);
    await answerPractice(db, alice, session.id, { turnId: ready.turns[0]!.id, answer,
      requestId: randomUUID(), version: ready.version }, config);
    const claimed = (await claim()).job!;
    expect((await readEntitlements(db, alice))?.remaining.practice_turns).toBe(9);
    await db.query('update access_grants set revoked_at=now() where user_id=$1', [alice]);
    expect(await authorizePracticeLease(db, claimed, config)).toEqual({ accepted: false });
    expect(await finish(claimed, { feedback, nextQuestion: first.nextQuestion })).toEqual({ accepted: false });
    expect((await readPracticeSession(db, alice, session.id)).turns[0]).toMatchObject({
      state: 'failed', error: 'access_denied', feedback: null,
    });
  });
});
