import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowEmail } from '../src/auth/codes.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { createDb, type Db } from '../src/db.js';
import { ingestEvents } from '../src/events.js';
import {
  claimEvidenceReview,
  claimEvidenceReviewV2,
  continueEvidenceReview,
  finishEvidenceReview,
  finishEvidenceReviewChunk,
  finishEvidenceReviewSynthesis,
  readEvidenceReview,
  readEvidenceReviewChunks,
  requestEvidenceReview,
  requestEvidenceReviewV2,
  resetEvidenceReviewRateLimits,
  type ClaimedChunkJobV2,
  type ClaimedSynthesisJobV2,
  type ReadyOrPartialV2,
} from '../src/evidence-review-jobs.js';
import { closeMeeting, openMeeting, resumeMeeting } from '../src/meetings.js';
import { migrate } from '../src/migrate.js';
import { splitTextIntoSegments, validateReviewV2Output } from '../src/review-evidence.js';
import { getReviewWorkerHealth, recordReviewWorkerHeartbeat } from '../src/review-worker-health.js';
import { TEST_URL, insertUser, testDb } from './helpers/db.js';
import { T0, alive, answer, request as reqEvent, utter } from './helpers/meetings.js';

const devCatalog = parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8'));

describe('FINAL-02: full chronological evidence review v2 & worker health', () => {
  let db: Db;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    resetEvidenceReviewRateLimits();
    ({ db, drop } = await testDb());
    await syncCatalog(db, devCatalog);
  });

  afterEach(async () => {
    await drop();
  });

  async function createOwner(label = 'alice') {
    const email = `${label}@example.com`;
    await allowEmail(db, email);
    const userId = await insertUser(db, label);
    return { userId, email };
  }

  async function onlineWorker(workerId = 'worker-v2-1', modelStatus: 'unknown' | 'verified' | 'unavailable' = 'verified') {
    return recordReviewWorkerHeartbeat(db, { workerId, protocolVersion: 2, modelStatus });
  }

  function makeChunkOutput(eventId: string, quote: string, label: string) {
    const items: Array<{ kind: 'topic' | 'observation' | 'recommendation'; text: string; evidence: Array<{ eventId: string; quote: string }> }> = [
      { kind: 'topic', text: `Тема ${label}`, evidence: [{ eventId, quote }] },
    ];
    return {
      items,
      questionCoverage: [
        { question: `Вопрос ${label}`, status: 'answered' as const, summary: `Ответ по ${label}`, evidence: [{ eventId, quote }] },
      ],
      observedGaps: [
        { topic: `Пробел ${label}`, gap: `Не раскрыты детали ${label}`, evidence: [{ eventId, quote }] },
      ],
      practiceTopics: [
        { topic: `Практика ${label}`, priority: 'high' as const, recommendation: `Потренировать ${label}`, evidence: [{ eventId, quote }] },
      ],
    };
  }

  function utterLane(meetingId: string, at: number, text: string, lane: 'me' | 'them') {
    const base = utter(meetingId, at, text);
    return base.type === 'utterance' ? { ...base, lane } : base;
  }

  it('splits long Unicode text with emoji/Cyrillic into non-overlapping <=1500 code-point segments without splitting surrogate pairs or losing the tail', () => {
    const emojiBlock = '🚀👨‍💻Кириллица ';
    const longText = 'НАЧАЛО_' + emojiBlock.repeat(320) + '_КОНЕЦ_ХВОСТА';
    const totalCodePoints = Array.from(longText).length;
    expect(totalCodePoints).toBeGreaterThan(3_500);

    const segments = splitTextIntoSegments(longText);
    expect(segments.length).toBe(Math.ceil(totalCodePoints / 1_500));
    expect(segments.map((s) => s.text).join('')).toBe(longText);
    expect(segments[0]!.segmentOffset).toBe(0);
    expect(segments[segments.length - 1]!.segmentEndOffset).toBe(totalCodePoints);
    expect(segments[segments.length - 1]!.text).toContain('_КОНЕЦ_ХВОСТА');

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      expect(Array.from(seg.text).length).toBeLessThanOrEqual(1_500);
      expect(/\p{Surrogate}/u.test(seg.text)).toBe(false);
      expect(seg.segmentIndex).toBe(i);
      expect(seg.segmentCount).toBe(segments.length);
      if (i > 0) {
        expect(seg.segmentOffset).toBe(segments[i - 1]!.segmentEndOffset);
      }
    }
  });

  it('upgrades from baseline schema, preserves readable legacy v1 result honestly labeled as legacy/partial, and enforces v2 DB constraints', async () => {
    const schema = 't_rev_upg_' + randomUUID().replaceAll('-', '');
    await db.query(`create schema ${schema}`);
    const upgDb = createDb(TEST_URL, schema);
    try {
      const baseline = [
        '001_init.sql', '002_documents.sql', '003_meeting_reviews.sql', '004_applications.sql',
        '005_desktop_sessions.sql', '006_desktop_resume.sql', '007_desktop_history.sql', '008_evidence_reviews.sql',
      ];
      await upgDb.query('create table schema_migrations (name text primary key, applied_at timestamptz not null default now())');
      for (const name of baseline) {
        await upgDb.query(readFileSync(new URL('../src/migrations/' + name, import.meta.url), 'utf8'));
        await upgDb.query('insert into schema_migrations (name) values ($1)', [name]);
      }

      await syncCatalog(upgDb, devCatalog);
      await allowEmail(upgDb, 'legacy@example.com');
      const userId = await insertUser(upgDb, 'legacy');
      // Model the historical 008 writer: current auth and lifecycle code use later tables.
      const meetingId = randomUUID();
      await upgDb.query("insert into meetings (id,user_id,title,started_at,state,last_event_at) values ($1,$2,'Legacy v1 meeting',$3,'active',$3)",
        [meetingId, userId, T0]);
      const ev = utter(meetingId, +T0 + 10, 'Legacy v1 transcript phrase.');
      const { id: eventId, meetingId: _meetingId, at, type, ...payload } = ev;
      await upgDb.query('insert into meeting_events (id,meeting_id,at,type,payload) values ($1,$2,$3,$4,$5)',
        [eventId, meetingId, new Date(at), type, payload]);
      await closeMeeting(upgDb, meetingId, 'user', new Date(+T0 + 100));

      // Insert a v1 ready job before running 013_evidence_review_v2.sql.
      const { rows: [m] } = await upgDb.query<{ ended_at: Date; evidence_revision: string }>(
        'select ended_at, evidence_revision::text from meetings where id = $1', [meetingId],
      );
      const v1Result = {
        state: 'ready',
        meetingId,
        closureId: m!.ended_at.toISOString(),
        inputRevision: m!.evidence_revision,
        reviewVersion: 1,
        coverage: { storedEventsAtLeast: 1, includedEvents: 1, truncated: false, deliveryConfirmed: false },
        items: [{ kind: 'topic', text: 'Legacy finding', evidence: [{ eventId: ev.id, quote: 'Legacy v1', turnId: null, offsetMs: 10 }] }],
      };
      await upgDb.query(
        `insert into evidence_review_jobs (meeting_id, closed_at, input_revision, state, result)
         values ($1, $2, $3, 'ready', $4)`,
        [meetingId, m!.ended_at, m!.evidence_revision, v1Result],
      );

      // Run remaining migrations including 013_evidence_review_v2.sql.
      const applied = await migrate(upgDb);
      expect(applied).toContain('013_evidence_review_v2.sql');
      expect(await migrate(upgDb)).toEqual([]);

      // Existing v1 result remains readable and honestly labeled legacy/partial.
      const read = await readEvidenceReview(upgDb, { userId, meetingId }, true);
      expect(read).toMatchObject({
        state: 'ready',
        reviewVersion: 1,
        legacy: true,
        coverage: {
          includedEvents: 1,
          storedEventsAtLeast: 1,
          deliveryConfirmed: false,
          reviewVersion: 1,
          legacy: true,
          partial: true,
          complete: false,
        },
      });

      // Lease check constraint on evidence_review_chunks rejects processing without lease_token.
      await expect(upgDb.query(
        `insert into evidence_review_chunks (
           meeting_id, closed_at, input_revision, review_version, ordinal,
           start_at, start_event_id, end_at, end_event_id, state
         ) values ($1, $2, $3, 2, 0, 1, $4, 2, $4, 'processing')`,
        [meetingId, m!.ended_at, m!.evidence_revision, ev.id],
      )).rejects.toThrow();
    } finally {
      await upgDb.end();
      await db.query(`drop schema ${schema} cascade`);
    }
  });

  it('plans >250 chronological events + long Unicode event, prevents v1 worker from claiming v2, reconstructs every segment once, and publishes full verified review', async () => {
    const { userId } = await createOwner();
    await onlineWorker();
    const { meetingId } = await openMeeting(db, { userId, title: 'Long technical interview', now: T0 });

    const longUnicodeText = 'EARLY_LONG_EVENT_' + '🚀Кириллица_тест_'.repeat(230) + '_TAIL_SEGMENT_MARKER';
    expect(Array.from(longUnicodeText).length).toBeGreaterThan(3_500);

    const events = [];
    // Service noise and blank utterances (must be excluded and counted in excludedEvents).
    events.push(alive(meetingId, +T0 + 1));
    events.push(alive(meetingId, +T0 + 2));
    events.push(utter(meetingId, +T0 + 3, '   \n\t  '));

    // Event 0: early marker + long Unicode event.
    const earlyEvent = utterLane(meetingId, +T0 + 10, longUnicodeText, 'them');
    events.push(earlyEvent);

    // Events 1..255: mix of candidate ('me'), interviewer ('them'), assistant requests & answers.
    let middleEventId = '';
    let assistantAnswerId = '';
    for (let i = 1; i <= 255; i++) {
      const at = +T0 + 100 + i * 10;
      if (i === 130) {
        const mid = utterLane(meetingId, at, 'MIDDLE_MARKER кандидат объяснил транзакции PostgreSQL', 'me');
        middleEventId = mid.id;
        events.push(mid);
      } else if (i === 131) {
        const r = reqEvent(meetingId, 'ask', at);
        events.push(r);
      } else if (i === 132) {
        const ans = { ...answer(meetingId, { model: 'fast', outcome: 'done', at }), text: 'AI_ASSISTANT_TEXT подсказка по MVCC' };
        assistantAnswerId = ans.id;
        events.push(ans);
      } else {
        events.push(utterLane(meetingId, at, `Хронологическая реплика номер ${i}`, i % 2 === 0 ? 'me' : 'them'));
      }
    }

    // Final late marker event.
    const lateEvent = utterLane(meetingId, +T0 + 10_000, 'LATE_MARKER обсуждение системного дизайна в конце встречи', 'them');
    events.push(lateEvent);

    await ingestEvents(db, events, T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 20_000));

    const requested = await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    expect(requested).toMatchObject({
      state: 'pending',
      reviewVersion: 2,
      processingStage: 'queued',
      workerOnline: true,
      modelReady: true,
      progress: {
        totalEligibleEvents: 257,
        excludedEvents: 3,
        completedChunks: 0,
      },
    });
    expect(requested.state === 'pending' && 'progress' in requested ? requested.progress.plannedChunks : 0).toBeGreaterThanOrEqual(3);

    // Verify no redundant transcript text is stored in evidence_review_chunks.
    const { rows: chunkCols } = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns
       where table_schema = current_schema() and table_name = 'evidence_review_chunks'`,
    );
    expect(chunkCols.map((c) => c.column_name)).not.toContain('text');
    expect(chunkCols.map((c) => c.column_name)).not.toContain('events');

    // Old v1 worker MUST NOT claim v2 job/chunks.
    expect((await claimEvidenceReview(db)).job).toBeNull();

    // Process all chunks via v2 claim/finish and verify every segment is reached exactly once in chronological order.
    const seenSegments = new Set<string>();
    const longEventSegmentsSeen: number[] = [];
    let chunkCount = 0;

    while (true) {
      const { job } = await claimEvidenceReviewV2(db);
      expect(job).not.toBeNull();
      if (job!.stage === 'synthesis') {
        const synth = job as ClaimedSynthesisJobV2;
        expect(synth.coverage).toMatchObject({
          totalEligibleEvents: 257,
          coveredEvents: 257,
          excludedEvents: 3,
          complete: true,
          partial: false,
          deliveryConfirmed: false,
        });
        expect(synth.chunks.length).toBe(chunkCount);

        // Final synthesis references early (including tail of long Unicode event!), middle, assistant, and late events.
        const synthOutput = {
          items: [
            { kind: 'topic' as const, text: 'Ранний длинный вопрос', evidence: [{ eventId: earlyEvent.id, quote: '_TAIL_SEGMENT_MARKER' }] },
            { kind: 'observation' as const, text: 'Средний ответ кандидата', evidence: [{ eventId: middleEventId, quote: 'MIDDLE_MARKER кандидат объяснил' }] },
            { kind: 'recommendation' as const, text: 'Финальный системный дизайн', evidence: [{ eventId: lateEvent.id, quote: 'LATE_MARKER обсуждение системного дизайна' }] },
          ],
          questionCoverage: [
            {
              question: 'Системный дизайн',
              status: 'answered' as const,
              summary: 'Обсудили архитектуру в конце встречи',
              evidence: [{ eventId: lateEvent.id, quote: 'системного дизайна в конце встречи' }],
            },
          ],
          observedGaps: [
            {
              topic: 'MVCC',
              gap: 'В записи есть подсказка помощника, но без подтверждения ответа кандидата',
              evidence: [{ eventId: assistantAnswerId, quote: 'AI_ASSISTANT_TEXT подсказка по MVCC' }],
            },
          ],
          practiceTopics: [
            {
              topic: 'Транзакции PostgreSQL',
              priority: 'high' as const,
              recommendation: 'Разобрать уровни изоляции и MVCC',
              evidence: [{ eventId: middleEventId, quote: 'транзакции PostgreSQL' }],
            },
          ],
        };

        const finish = await finishEvidenceReviewSynthesis(db, {
          meetingId,
          closureId: synth.closureId,
          inputRevision: synth.inputRevision,
          token: synth.token,
          outcome: 'completed',
          output: synthOutput,
        });
        expect(finish).toEqual({ accepted: true });
        break;
      }

      const chunkJob = job as ClaimedChunkJobV2;
      chunkCount += 1;
      expect(chunkJob.segments.length).toBeGreaterThan(0);
      expect(chunkJob.segments.reduce((sum, s) => sum + s.text.length, 0)).toBeLessThanOrEqual(24_000);
      expect(new Set(chunkJob.segments.map((s) => s.eventId)).size).toBeLessThanOrEqual(100);

      for (const seg of chunkJob.segments) {
        const key = `${seg.eventId}:${seg.segmentOffset}`;
        expect(seenSegments.has(key)).toBe(false);
        seenSegments.add(key);
        expect(Array.from(seg.text).length).toBeLessThanOrEqual(1_500);
        if (seg.eventId === earlyEvent.id) {
          longEventSegmentsSeen.push(seg.segmentOffset);
        }
      }

      const firstSeg = chunkJob.segments[0]!;
      const lastSeg = chunkJob.segments[chunkJob.segments.length - 1]!;
      const chunkOutput = makeChunkOutput(firstSeg.eventId, firstSeg.text.slice(0, 20), `chunk-${chunkJob.ordinal}`);
      chunkOutput.items.push({
        kind: 'observation',
        text: `Конец блока ${chunkJob.ordinal}`,
        evidence: [{ eventId: lastSeg.eventId, quote: lastSeg.text.slice(-20) }],
      });

      const accepted = await finishEvidenceReviewChunk(db, {
        meetingId,
        closureId: chunkJob.closureId,
        inputRevision: chunkJob.inputRevision,
        ordinal: chunkJob.ordinal,
        token: chunkJob.token,
        outcome: 'completed',
        output: chunkOutput,
      });
      expect(accepted).toEqual({ accepted: true });
    }

    // Verify all segments of the long Unicode event (3 segments) were covered in exact order.
    expect(longEventSegmentsSeen).toEqual([0, 1500, 3000]);
    expect(seenSegments.size).toBe(256 + 3); // 256 single-segment events + 3 segments of earlyEvent

    const finalReview = await readEvidenceReview(db, { userId, meetingId }, true) as ReadyOrPartialV2;
    expect(finalReview).toMatchObject({
      state: 'ready',
      reviewVersion: 2,
      legacy: false,
      canContinue: false,
      coverage: {
        totalEligibleEvents: 257,
        coveredEvents: 257,
        excludedEvents: 3,
        plannedChunks: chunkCount,
        completedChunks: chunkCount,
        coveredSegments: 259,
        totalSegments: 259,
        complete: true,
        partial: false,
        deliveryConfirmed: false,
        reviewVersion: 2,
        legacy: false,
      },
    });
    // Early tail quote carries exact segmentOffset = 3000!
    expect(finalReview.items[0]!.evidence[0]).toMatchObject({
      eventId: earlyEvent.id,
      quote: '_TAIL_SEGMENT_MARKER',
      segmentOffset: 3000,
    });
    expect(finalReview.items[2]!.evidence[0]).toMatchObject({
      eventId: lateEvent.id,
      quote: 'LATE_MARKER обсуждение системного дизайна',
    });

    // Paginated per-chunk detail works cleanly.
    const page0 = await readEvidenceReviewChunks(db, { userId, meetingId }, { offset: 0, limit: 2 });
    expect(page0.totalChunks).toBe(chunkCount);
    expect(page0.chunks).toHaveLength(2);
    expect(page0.chunks[0]!.ordinal).toBe(0);
    expect(page0.chunks[0]!.result?.items.length).toBeGreaterThan(0);
  });

  it('enforces partial chunk budget, rejects uncovered chunk quotes in synthesis, and resumes without re-running completed chunks on continuation', async () => {
    const { userId } = await createOwner();
    await onlineWorker();
    const { meetingId } = await openMeeting(db, { userId, title: 'Budgeted long meeting', now: T0 });

    const events = Array.from({ length: 240 }, (_, i) => utter(meetingId, +T0 + 10 + i * 10, `Событие_${i}_текст`));
    await ingestEvents(db, events, T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 5_000));

    // Request with budget = 2 chunks (out of 3 planned chunks).
    const req = await requestEvidenceReviewV2(db, { userId, meetingId }, true, { maxChunksBudget: 2 });
    expect(req).toMatchObject({
      state: 'pending',
      reviewVersion: 2,
      progress: { plannedChunks: 3, maxChunksBudget: 2 },
    });

    // Complete chunks 0 and 1.
    const claimedOrdinals: number[] = [];
    for (let i = 0; i < 2; i++) {
      const { job } = await claimEvidenceReviewV2(db);
      expect(job?.stage).toBe('chunk');
      const chunkJob = job as ClaimedChunkJobV2;
      claimedOrdinals.push(chunkJob.ordinal);
      const seg = chunkJob.segments[0]!;
      expect(await finishEvidenceReviewChunk(db, {
        meetingId,
        closureId: chunkJob.closureId,
        inputRevision: chunkJob.inputRevision,
        ordinal: chunkJob.ordinal,
        token: chunkJob.token,
        outcome: 'completed',
        output: makeChunkOutput(seg.eventId, seg.text, `c${chunkJob.ordinal}`),
      })).toEqual({ accepted: true });
    }
    expect(claimedOrdinals).toEqual([0, 1]);

    // Next claim MUST be synthesis (chunk 2 is beyond budget!).
    const { job: synth1 } = await claimEvidenceReviewV2(db);
    expect(synth1?.stage).toBe('synthesis');
    const partialSynth = synth1 as ClaimedSynthesisJobV2;
    expect(partialSynth.coverage).toMatchObject({
      plannedChunks: 3,
      completedChunks: 2,
      coveredEvents: 200,
      totalEligibleEvents: 240,
      partial: true,
      complete: false,
    });

    // First verify that synthesis citing an uncovered event from chunk 2 (beyond budget) is rejected!
    const uncoveredEvent = events[220]!;
    expect(await finishEvidenceReviewSynthesis(db, {
      meetingId,
      closureId: partialSynth.closureId,
      inputRevision: partialSynth.inputRevision,
      token: partialSynth.token,
      outcome: 'completed',
      output: makeChunkOutput(uncoveredEvent.id, 'Событие_220_текст', 'uncovered'),
    })).toEqual({ accepted: true });
    expect(await readEvidenceReview(db, { userId, meetingId }, true)).toMatchObject({
      state: 'failed',
      failureCode: 'invalid_evidence',
    });

    // Retry resumes with chunks 0 & 1 already ready and goes straight to synthesis!
    await requestEvidenceReviewV2(db, { userId, meetingId }, true, { maxChunksBudget: 2 });
    const { job: synth1Retry } = await claimEvidenceReviewV2(db);
    expect(synth1Retry?.stage).toBe('synthesis');

    const coveredEvent = events[0]!;
    expect(await finishEvidenceReviewSynthesis(db, {
      meetingId,
      closureId: synth1Retry!.closureId,
      inputRevision: synth1Retry!.inputRevision,
      token: synth1Retry!.token,
      outcome: 'completed',
      output: makeChunkOutput(coveredEvent.id, 'Событие_0_текст', 'partial'),
    })).toEqual({ accepted: true });

    const partialRead = await readEvidenceReview(db, { userId, meetingId }, true) as ReadyOrPartialV2;
    expect(partialRead).toMatchObject({
      state: 'partial',
      canContinue: true,
      coverage: {
        plannedChunks: 3,
        completedChunks: 2,
        coveredEvents: 200,
        totalEligibleEvents: 240,
        complete: false,
        partial: true,
      },
    });

    // Calling requestEvidenceReviewV2 without continuePartial is idempotent and returns existing partial result.
    expect((await requestEvidenceReviewV2(db, { userId, meetingId }, true)).state).toBe('partial');

    // User triggers explicit continuation!
    const continued = await continueEvidenceReview(db, { userId, meetingId }, true, { additionalChunks: 2 });
    expect(continued).toMatchObject({
      state: 'pending',
      processingStage: 'chunking',
      progress: { plannedChunks: 3, completedChunks: 2, maxChunksBudget: 3 },
    });

    // Next claim MUST be ONLY chunk 2 (chunks 0 and 1 are preserved and NOT re-run!).
    const { job: chunk2 } = await claimEvidenceReviewV2(db);
    expect(chunk2?.stage).toBe('chunk');
    expect((chunk2 as ClaimedChunkJobV2).ordinal).toBe(2);
    const seg2 = (chunk2 as ClaimedChunkJobV2).segments[0]!;
    expect(await finishEvidenceReviewChunk(db, {
      meetingId,
      closureId: chunk2!.closureId,
      inputRevision: chunk2!.inputRevision,
      ordinal: 2,
      token: chunk2!.token,
      outcome: 'completed',
      output: makeChunkOutput(seg2.eventId, seg2.text, 'c2'),
    })).toEqual({ accepted: true });

    // Final synthesis covers all 3 chunks and marks complete: true, state: 'ready'.
    const { job: synth2 } = await claimEvidenceReviewV2(db);
    expect(synth2?.stage).toBe('synthesis');
    expect(await finishEvidenceReviewSynthesis(db, {
      meetingId,
      closureId: synth2!.closureId,
      inputRevision: synth2!.inputRevision,
      token: synth2!.token,
      outcome: 'completed',
      output: makeChunkOutput(events[239]!.id, 'Событие_239_текст', 'full'),
    })).toEqual({ accepted: true });

    const ready = await readEvidenceReview(db, { userId, meetingId }, true) as ReadyOrPartialV2;
    expect(ready).toMatchObject({
      state: 'ready',
      canContinue: false,
      coverage: {
        plannedChunks: 3,
        completedChunks: 3,
        coveredEvents: 240,
        totalEligibleEvents: 240,
        complete: true,
        partial: false,
      },
    });
  });

  it('rejects uncovered chunk references, cross-meeting quotes, wrong ordinal/token, and handles expired leases & durable resume after failure', async () => {
    const alice = await createOwner('alice');
    const bob = await createOwner('bob');
    await onlineWorker();

    const { meetingId } = await openMeeting(db, { userId: alice.userId, title: 'Alice meeting', now: T0 });
    const other = await openMeeting(db, { userId: bob.userId, title: 'Bob meeting', now: T0 });
    const foreignEvent = utter(other.meetingId, +T0 + 10, 'Секретная фраза Боба');
    await ingestEvents(db, [foreignEvent], T0);

    const events = Array.from({ length: 120 }, (_, i) => utter(meetingId, +T0 + 10 + i * 10, `Фраза_${i}`));
    await ingestEvents(db, events, T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 5_000));

    await requestEvidenceReviewV2(db, { userId: alice.userId, meetingId }, true);

    // Claim chunk 0 and test wrong ordinal / wrong token / wrong inputRevision rejection.
    const { job: first } = await claimEvidenceReviewV2(db);
    expect(first?.stage).toBe('chunk');
    const c0 = first as ClaimedChunkJobV2;

    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c0.closureId, inputRevision: c0.inputRevision,
      ordinal: 1, token: c0.token, outcome: 'completed', output: makeChunkOutput(events[0]!.id, 'Фраза_0', 'wrong-ord'),
    })).toEqual({ accepted: false });

    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c0.closureId, inputRevision: c0.inputRevision,
      ordinal: 0, token: randomUUID(), outcome: 'completed', output: makeChunkOutput(events[0]!.id, 'Фраза_0', 'wrong-tok'),
    })).toEqual({ accepted: false });

    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c0.closureId, inputRevision: '99999',
      ordinal: 0, token: c0.token, outcome: 'completed', output: makeChunkOutput(events[0]!.id, 'Фраза_0', 'wrong-rev'),
    })).toEqual({ accepted: false });

    // Expire chunk 0 lease -> reclaim with a new token -> old token rejected.
    await db.query("update evidence_review_chunks set lease_until = clock_timestamp() - interval '1 second' where meeting_id = $1 and ordinal = 0", [meetingId]);
    const { job: reclaimed } = await claimEvidenceReviewV2(db);
    expect(reclaimed?.stage).toBe('chunk');
    expect(reclaimed!.token).not.toBe(c0.token);

    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c0.closureId, inputRevision: c0.inputRevision,
      ordinal: 0, token: c0.token, outcome: 'completed', output: makeChunkOutput(events[0]!.id, 'Фраза_0', 'stale-tok'),
    })).toEqual({ accepted: false });

    // Complete chunk 0 with reclaimed token.
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: reclaimed!.closureId, inputRevision: reclaimed!.inputRevision,
      ordinal: 0, token: reclaimed!.token, outcome: 'completed', output: makeChunkOutput(events[0]!.id, 'Фраза_0', 'ok'),
    })).toEqual({ accepted: true });

    // Claim chunk 1 and submit a cross-meeting quote -> rejected & marks job failed cleanly without hanging lease.
    const { job: c1Job } = await claimEvidenceReviewV2(db);
    expect(c1Job?.stage).toBe('chunk');
    expect((c1Job as ClaimedChunkJobV2).ordinal).toBe(1);
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c1Job!.closureId, inputRevision: c1Job!.inputRevision,
      ordinal: 1, token: c1Job!.token, outcome: 'completed',
      output: makeChunkOutput(foreignEvent.id, 'Секретная фраза Боба', 'foreign'),
    })).toEqual({ accepted: true });

    const failedRead = await readEvidenceReview(db, { userId: alice.userId, meetingId }, true);
    expect(failedRead).toMatchObject({
      state: 'failed',
      reviewVersion: 2,
      failureCode: 'invalid_evidence',
      progress: { completedChunks: 1, plannedChunks: 2 },
    });

    // Retry on SAME revision preserves chunk 0 as ready and only re-queues chunk 1!
    const retried = await requestEvidenceReviewV2(db, { userId: alice.userId, meetingId }, true);
    expect(retried).toMatchObject({
      state: 'pending',
      processingStage: 'chunking',
      progress: { completedChunks: 1, plannedChunks: 2 },
    });

    const { job: c1Retry } = await claimEvidenceReviewV2(db);
    expect(c1Retry?.stage).toBe('chunk');
    expect((c1Retry as ClaimedChunkJobV2).ordinal).toBe(1);
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c1Retry!.closureId, inputRevision: c1Retry!.inputRevision,
      ordinal: 1, token: c1Retry!.token, outcome: 'completed',
      output: makeChunkOutput(events[105]!.id, 'Фраза_105', 'ok-1'),
    })).toEqual({ accepted: true });

    // Synthesis: reject cross-meeting quote!
    const { job: synthJob } = await claimEvidenceReviewV2(db);
    expect(synthJob?.stage).toBe('synthesis');
    expect(await finishEvidenceReviewSynthesis(db, {
      meetingId, closureId: synthJob!.closureId, inputRevision: synthJob!.inputRevision,
      token: synthJob!.token, outcome: 'completed',
      output: makeChunkOutput(foreignEvent.id, 'Секретная фраза Боба', 'foreign-synth'),
    })).toEqual({ accepted: true });

    expect(await readEvidenceReview(db, { userId: alice.userId, meetingId }, true)).toMatchObject({
      state: 'failed',
      failureCode: 'invalid_evidence',
    });
  });

  it('invalidates chunks and rejects in-flight finishes on stale revision, reopen, allowlist revocation, and meeting deletion', async () => {
    const { userId, email } = await createOwner('fenced');
    await onlineWorker();
    const { meetingId } = await openMeeting(db, { userId, title: 'Fenced meeting', now: T0 });
    const ev = utter(meetingId, +T0 + 10, 'Первая реплика');
    await ingestEvents(db, [ev], T0);
    await closeMeeting(db, meetingId, 'silence', new Date(+T0 + 100));

    // 1. Late event changes evidence_revision -> chunks deleted & in-flight finish rejected.
    await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    const { job: c0 } = await claimEvidenceReviewV2(db);
    expect(c0?.stage).toBe('chunk');

    await ingestEvents(db, [utter(meetingId, +T0 + 20, 'Запоздалая реплика')], T0);
    const { rows: remainingChunks } = await db.query('select id from evidence_review_chunks where meeting_id = $1', [meetingId]);
    expect(remainingChunks).toHaveLength(0);
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: c0!.closureId, inputRevision: c0!.inputRevision,
      ordinal: 0, token: c0!.token, outcome: 'completed', output: makeChunkOutput(ev.id, 'Первая реплика', 'stale'),
    })).toEqual({ accepted: false });
    expect(await readEvidenceReview(db, { userId, meetingId }, true)).toEqual({ state: 'outdated' });

    // 2. Allowlist revocation blocks claim & finish.
    await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    const { job: cRevoke } = await claimEvidenceReviewV2(db);
    expect(cRevoke?.stage).toBe('chunk');
    await db.query('delete from allowed_emails where email = $1', [email]);
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: cRevoke!.closureId, inputRevision: cRevoke!.inputRevision,
      ordinal: 0, token: cRevoke!.token, outcome: 'completed', output: makeChunkOutput(ev.id, 'Первая реплика', 'revoked'),
    })).toEqual({ accepted: false });
    await allowEmail(db, email);

    // 3. Reopen invalidates job and returns not_applicable.
    await resumeMeeting(db, meetingId, new Date(+T0 + 200));
    expect(await readEvidenceReview(db, { userId, meetingId }, true)).toEqual({ state: 'not_applicable' });
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: cRevoke!.closureId, inputRevision: cRevoke!.inputRevision,
      ordinal: 0, token: cRevoke!.token, outcome: 'completed', output: makeChunkOutput(ev.id, 'Первая реплика', 'reopened'),
    })).toEqual({ accepted: false });

    // 4. Delete meeting cascades job & chunks.
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 300));
    await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    const { job: cDel } = await claimEvidenceReviewV2(db);
    expect(cDel?.stage).toBe('chunk');
    await db.query('delete from meeting_events where meeting_id = $1', [meetingId]);
    await db.query('delete from meetings where id = $1', [meetingId]);
    expect(await finishEvidenceReviewChunk(db, {
      meetingId, closureId: cDel!.closureId, inputRevision: cDel!.inputRevision,
      ordinal: 0, token: cDel!.token, outcome: 'completed', output: makeChunkOutput(ev.id, 'Первая реплика', 'deleted'),
    })).toEqual({ accepted: false });
    expect((await db.query('select id from evidence_review_chunks where meeting_id = $1', [meetingId])).rows).toHaveLength(0);
  });

  it('tracks worker heartbeats separately from model readiness, survives outages for pending jobs, and enforces idempotency & per-owner rate limits', async () => {
    const { userId } = await createOwner('health');
    const { meetingId } = await openMeeting(db, { userId, title: 'Health meeting', now: T0 });
    const ev = utter(meetingId, +T0 + 10, 'Фраза для проверки доступности');
    await ingestEvents(db, [ev], T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 100));

    // No worker heartbeat -> worker_unavailable.
    const noWorker = await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    expect(noWorker).toMatchObject({
      state: 'worker_unavailable',
      workerHealth: { workerOnline: false, compatibleWorkerOnline: false, modelReady: false },
    });

    // Only v1 worker online -> still incompatible for v2!
    await recordReviewWorkerHeartbeat(db, { workerId: 'old-v1', protocolVersion: 1, modelStatus: 'verified' });
    const v1Only = await requestEvidenceReviewV2(db, { userId, meetingId }, true);
    expect(v1Only).toMatchObject({
      state: 'worker_unavailable',
      workerHealth: { workerOnline: true, compatibleWorkerOnline: false, modelReady: false },
    });

    // v2 worker comes online with modelStatus='unknown' (no paid probe) -> workerOnline=true, modelReady=false, job accepted!
    await recordReviewWorkerHeartbeat(db, { workerId: 'v2-a', protocolVersion: 2, modelStatus: 'unknown' });
    const healthUnknown = await getReviewWorkerHealth(db, { minProtocolVersion: 2 });
    expect(healthUnknown).toMatchObject({
      workerOnline: true,
      compatibleWorkerOnline: true,
      modelReady: false,
      modelStatus: 'unknown',
    });

    // Concurrent identical requests are idempotent.
    const [r1, r2] = await Promise.all([
      requestEvidenceReviewV2(db, { userId, meetingId }, true, { rateLimitMaxRequests: 2 }),
      requestEvidenceReviewV2(db, { userId, meetingId }, true, { rateLimitMaxRequests: 2 }),
    ]);
    expect(r1).toMatchObject({ state: 'pending', workerOnline: true, modelReady: false });
    expect(r2).toMatchObject({ state: 'pending', workerOnline: true, modelReady: false });

    // Worker goes offline (heartbeat expires) -> already pending job survives outage with visible offline status!
    await db.query("update review_worker_heartbeats set last_poll_at = clock_timestamp() - interval '120 seconds'");
    const duringOutage = await readEvidenceReview(db, { userId, meetingId }, true);
    expect(duringOutage).toMatchObject({
      state: 'pending',
      reviewVersion: 2,
      workerOnline: false,
      modelReady: false,
    });

    // Worker recovers and verifies model -> job resumes immediately!
    await recordReviewWorkerHeartbeat(db, { workerId: 'v2-a', protocolVersion: 2, modelStatus: 'verified' });
    const afterRecovery = await readEvidenceReview(db, { userId, meetingId }, true);
    expect(afterRecovery).toMatchObject({
      state: 'pending',
      workerOnline: true,
      modelReady: true,
      modelStatus: 'verified',
    });
    expect((await claimEvidenceReviewV2(db)).job?.stage).toBe('chunk');

    // Rate limit enforced across distinct new requests for the same owner.
    const m2 = await openMeeting(db, { userId, title: 'M2', now: T0 });
    await ingestEvents(db, [utter(m2.meetingId, +T0 + 10, 'M2 text')], T0);
    await closeMeeting(db, m2.meetingId, 'user', new Date(+T0 + 100));

    const m3 = await openMeeting(db, { userId, title: 'M3', now: T0 });
    await ingestEvents(db, [utter(m3.meetingId, +T0 + 10, 'M3 text')], T0);
    await closeMeeting(db, m3.meetingId, 'user', new Date(+T0 + 100));

    // m1 already consumed 1 slot; m2 consumes slot 2 -> allowed; m3 exceeds limit=2 -> rate_limited!
    const res2 = await requestEvidenceReviewV2(db, { userId, meetingId: m2.meetingId }, true, { rateLimitMaxRequests: 2 });
    expect(res2.state).toBe('pending');
    const res3 = await requestEvidenceReviewV2(db, { userId, meetingId: m3.meetingId }, true, { rateLimitMaxRequests: 2 });
    expect(res3).toMatchObject({ state: 'rate_limited', retryAfterSeconds: expect.any(Number) });

    // Check legacy v1 finish still rejects v2 job tokens.
    expect(await finishEvidenceReview(db, { meetingId, token: randomUUID(), outcome: 'failed' })).toEqual({ accepted: false });

    // Check validateReviewV2Output rejects extra fields like score.
    expect(validateReviewV2Output({
      items: [{ kind: 'topic', text: 'x', score: 95, evidence: [{ eventId: ev.id, quote: 'Фраза' }] }],
      questionCoverage: [], observedGaps: [], practiceTopics: [],
    }, [{
      eventId: ev.id, type: 'utterance', text: 'Фраза для проверки доступности',
      lane: 'them', outcome: null, turnId: null, offsetMs: 10,
      segmentOffset: 0, segmentEndOffset: 30, totalCodePoints: 30, segmentIndex: 0, segmentCount: 1,
    }])).toBeNull();
  });

  it('sets canContinue=false and does not re-queue continuation once MAX_CHUNKS_BUDGET_LIMIT is reached for >200 planned chunks', async () => {
    const { userId } = await createOwner('huge-meeting');
    await onlineWorker();
    const { meetingId } = await openMeeting(db, { userId, title: 'Huge meeting >200 chunks', now: T0 });
    const ev = utter(meetingId, +T0 + 10, 'Первая реплика очень длинной встречи');
    await ingestEvents(db, [ev], T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 100));

    await requestEvidenceReviewV2(db, { userId, meetingId }, true, { maxChunksBudget: 200 });

    // Simulate a meeting with 205 planned chunks where budget is already at the hard limit (200).
    await db.query(
      `update evidence_review_jobs
       set planned_chunks = 205, total_segments = 205, max_chunks_budget = 200
       where meeting_id = $1`,
      [meetingId],
    );

    const { job: chunk0 } = await claimEvidenceReviewV2(db);
    expect(chunk0?.stage).toBe('chunk');
    expect((chunk0 as ClaimedChunkJobV2).plannedChunks).toBe(205);
    expect((chunk0 as ClaimedChunkJobV2).budgetChunks).toBe(200);

    expect(await finishEvidenceReviewChunk(db, {
      meetingId,
      closureId: chunk0!.closureId,
      inputRevision: chunk0!.inputRevision,
      ordinal: 0,
      token: chunk0!.token,
      outcome: 'completed',
      output: makeChunkOutput(ev.id, 'Первая реплика очень длинной встречи', 'c0'),
    })).toEqual({ accepted: true });

    const { job: synth } = await claimEvidenceReviewV2(db);
    expect(synth?.stage).toBe('synthesis');
    expect(await finishEvidenceReviewSynthesis(db, {
      meetingId,
      closureId: synth!.closureId,
      inputRevision: synth!.inputRevision,
      token: synth!.token,
      outcome: 'completed',
      output: makeChunkOutput(ev.id, 'Первая реплика очень длинной встречи', 'partial-max'),
    })).toEqual({ accepted: true });

    const partialAtLimit = await readEvidenceReview(db, { userId, meetingId }, true) as ReadyOrPartialV2;
    expect(partialAtLimit).toMatchObject({
      state: 'partial',
      canContinue: false,
      coverage: {
        plannedChunks: 205,
        maxChunksBudget: 200,
        partial: true,
        complete: false,
      },
    });

    // Continuation at the hard limit must return the existing partial result and NOT re-queue.
    const continued = await continueEvidenceReview(db, { userId, meetingId }, true, { additionalChunks: 20 });
    expect(continued).toEqual(partialAtLimit);
    expect((await claimEvidenceReviewV2(db)).job).toBeNull();
  });

  it('stops claiming remaining chunks after another budgeted chunk exhausts attempts with an expired lease', async () => {
    const { userId } = await createOwner('exhausted-chunk');
    await onlineWorker();
    const { meetingId } = await openMeeting(db, { userId, title: 'Multi-chunk exhausted meeting', now: T0 });
    const events = Array.from({ length: 120 }, (_, i) => utter(meetingId, +T0 + 10 + i * 10, `Реплика_${i}`));
    await ingestEvents(db, events, T0);
    await closeMeeting(db, meetingId, 'user', new Date(+T0 + 5_000));

    await requestEvidenceReviewV2(db, { userId, meetingId }, true);

    // Claim chunk 0, then simulate its lease expiring after exhausting MAX_ATTEMPTS (3).
    const { job: c0 } = await claimEvidenceReviewV2(db);
    expect(c0?.stage).toBe('chunk');
    expect((c0 as ClaimedChunkJobV2).ordinal).toBe(0);

    await db.query(
      `update evidence_review_chunks
       set attempts = 3, lease_until = clock_timestamp() - interval '1 second'
       where meeting_id = $1 and ordinal = 0`,
      [meetingId],
    );

    // Chunk 1 must NOT be claimed once chunk 0 has exhausted attempts.
    expect((await claimEvidenceReviewV2(db)).job).toBeNull();

    const status = await readEvidenceReview(db, { userId, meetingId }, true);
    expect(status).toMatchObject({
      state: 'failed',
      reviewVersion: 2,
      failureCode: 'attempts_exhausted',
    });
  });
});
