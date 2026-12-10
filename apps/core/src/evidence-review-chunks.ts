import { isUuid } from './ids.js';
import {
  splitTextIntoSegments,
  type ReviewEvidenceSegment,
} from './review-evidence.js';
import {
  MAX_CHUNK_CHARS,
  MAX_CHUNK_EVENTS,
  MAX_EVENT_CHARS,
  PLAN_PAGE_SIZE,
  VALID_OUTCOMES,
  type ChunkBoundaryRow,
  type PlannedChunk,
  type QueryDb,
} from './evidence-review-types.js';

/** Plan chronological keyset chunks without storing redundant transcript copies. */
export async function planEvidenceReviewChunks(db: QueryDb, meetingId: string): Promise<{
  totalEligibleEvents: number;
  excludedEvents: number;
  totalSegments: number;
  chunks: PlannedChunk[];
}> {
  const { rows: [noiseRow] } = await db.query<{ cnt: number }>(
    `select count(*)::int as cnt
     from meeting_events
     where meeting_id = $1 and type not in ('utterance', 'request', 'answer')`,
    [meetingId],
  );

  let excludedEvents = noiseRow?.cnt ?? 0;
  let totalEligibleEvents = 0;
  let totalSegments = 0;
  const chunks: PlannedChunk[] = [];

  let currentStartAt: string | null = null;
  let currentStartEventId: string | null = null;
  let currentStartSegmentOffset = 0;
  let currentEndAt: string | null = null;
  let currentEndEventId: string | null = null;
  let currentEndSegmentOffset = 0;
  let currentEventIds = new Set<string>();
  let currentSegmentCount = 0;
  let currentChars = 0;

  const flushChunk = () => {
    if (currentStartAt === null || currentStartEventId === null || currentEndAt === null || currentEndEventId === null) {
      return;
    }
    chunks.push({
      ordinal: chunks.length,
      startAt: currentStartAt,
      startEventId: currentStartEventId,
      startSegmentOffset: currentStartSegmentOffset,
      endAt: currentEndAt,
      endEventId: currentEndEventId,
      endSegmentOffset: currentEndSegmentOffset,
      eventCount: currentEventIds.size,
      segmentCount: currentSegmentCount,
    });
    currentStartAt = null;
    currentStartEventId = null;
    currentStartSegmentOffset = 0;
    currentEndAt = null;
    currentEndEventId = null;
    currentEndSegmentOffset = 0;
    currentEventIds = new Set<string>();
    currentSegmentCount = 0;
    currentChars = 0;
  };

  let cursorAt: string | null = null;
  let cursorId: string | null = null;

  for (;;) {
    const page: { rows: Array<{ eventId: string; atMicros: string; text: string | null }> } = await db.query<{
      eventId: string;
      atMicros: string;
      text: string | null;
    }>(
      `select e.id as "eventId",
              (extract(epoch from (e.at - timestamptz 'epoch')) * 1000000)::bigint::text as "atMicros",
              e.payload->>'text' as text
       from meeting_events e
       where e.meeting_id = $1
         and e.type in ('utterance', 'request', 'answer')
         and ($2::bigint is null or (e.at, e.id) > (timestamptz 'epoch' + ($2::bigint * interval '1 microsecond'), $3::uuid))
       order by e.at asc, e.id asc
       limit $4`,
      [meetingId, cursorAt, cursorId, PLAN_PAGE_SIZE],
    );
    const { rows } = page;

    if (rows.length === 0) break;

    for (const row of rows) {
      cursorAt = row.atMicros;
      cursorId = row.eventId;

      if (!row.text || row.text.trim().length === 0) {
        excludedEvents += 1;
        continue;
      }

      const segments = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
      if (segments.length === 0) {
        excludedEvents += 1;
        continue;
      }

      totalEligibleEvents += 1;
      totalSegments += segments.length;

      for (const seg of segments) {
        const isNewEventInChunk = !currentEventIds.has(row.eventId);
        const wouldExceedEvents = isNewEventInChunk && currentEventIds.size >= MAX_CHUNK_EVENTS;
        const wouldExceedChars = currentSegmentCount > 0 && currentChars + seg.text.length > MAX_CHUNK_CHARS;

        if (wouldExceedEvents || wouldExceedChars) {
          flushChunk();
        }

        if (currentStartAt === null) {
          currentStartAt = row.atMicros;
          currentStartEventId = row.eventId;
          currentStartSegmentOffset = seg.segmentOffset;
        }
        currentEndAt = row.atMicros;
        currentEndEventId = row.eventId;
        currentEndSegmentOffset = seg.segmentOffset;
        currentEventIds.add(row.eventId);
        currentSegmentCount += 1;
        currentChars += seg.text.length;
      }
    }

    if (rows.length < PLAN_PAGE_SIZE) break;
  }

  flushChunk();

  return { totalEligibleEvents, excludedEvents, totalSegments, chunks };
}

/** Reconstruct exact chronological segments for a chunk from meeting_events under the active revision fence. */
export async function reconstructChunkSegments(
  db: QueryDb,
  meetingId: string,
  boundary: Pick<
    ChunkBoundaryRow,
    'start_at' | 'start_event_id' | 'start_segment_offset' | 'end_at' | 'end_event_id' | 'end_segment_offset'
  >,
): Promise<ReviewEvidenceSegment[]> {
  const { rows } = await db.query<{
    eventId: string;
    type: 'utterance' | 'request' | 'answer';
    text: string | null;
    turnId: string | null;
    lane: string | null;
    outcome: string | null;
    offsetMs: number | null;
  }>(
    `select e.id as "eventId",
            e.type,
            e.payload->>'text' as text,
            e.payload->>'turnId' as "turnId",
            e.payload->>'lane' as lane,
            e.payload->>'outcome' as outcome,
            round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs"
     from meeting_events e
     join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1
       and e.type in ('utterance', 'request', 'answer')
       and (e.at, e.id) >= (timestamptz 'epoch' + ($2::bigint * interval '1 microsecond'), $3::uuid)
       and (e.at, e.id) <= (timestamptz 'epoch' + ($4::bigint * interval '1 microsecond'), $5::uuid)
     order by e.at asc, e.id asc`,
    [meetingId, boundary.start_at, boundary.start_event_id, boundary.end_at, boundary.end_event_id],
  );

  const segments: ReviewEvidenceSegment[] = [];
  for (const row of rows) {
    if (!row.text || row.text.trim().length === 0) continue;
    const parts = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
    const lane = row.lane === 'me' || row.lane === 'them' ? row.lane : null;
    const outcome = row.outcome && VALID_OUTCOMES.has(row.outcome)
      ? (row.outcome as ReviewEvidenceSegment['outcome'])
      : null;
    const turnId = row.turnId && isUuid(row.turnId) ? row.turnId : null;
    const offsetMs = Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0
      ? row.offsetMs
      : null;

    for (const part of parts) {
      if (row.eventId === boundary.start_event_id && part.segmentOffset < boundary.start_segment_offset) continue;
      if (row.eventId === boundary.end_event_id && part.segmentOffset > boundary.end_segment_offset) continue;
      segments.push({
        eventId: row.eventId,
        type: row.type,
        text: part.text,
        lane,
        outcome,
        turnId,
        offsetMs,
        segmentOffset: part.segmentOffset,
        segmentEndOffset: part.segmentEndOffset,
        totalCodePoints: part.totalCodePoints,
        segmentIndex: part.segmentIndex,
        segmentCount: part.segmentCount,
      });
    }
  }

  return segments;
}

type SegmentCursor = { atMicros: bigint; eventId: string; segmentOffset: number };

export function compareSegmentCursor(a: SegmentCursor, b: SegmentCursor): number {
  if (a.atMicros !== b.atMicros) return a.atMicros < b.atMicros ? -1 : 1;
  if (a.eventId !== b.eventId) return a.eventId < b.eventId ? -1 : 1;
  return a.segmentOffset - b.segmentOffset;
}

/** Reconstruct only the covered segments for the specific eventIds cited by synthesis. */
export async function reconstructReferencedCoveredSegments(
  db: QueryDb,
  meetingId: string,
  eventIds: readonly string[],
  readyChunks: readonly ChunkBoundaryRow[],
): Promise<ReviewEvidenceSegment[]> {
  if (eventIds.length === 0 || readyChunks.length === 0) return [];
  const { rows } = await db.query<{
    eventId: string;
    atMicros: string;
    type: 'utterance' | 'request' | 'answer';
    text: string | null;
    turnId: string | null;
    lane: string | null;
    outcome: string | null;
    offsetMs: number | null;
  }>(
    `select e.id as "eventId",
            (extract(epoch from (e.at - timestamptz 'epoch')) * 1000000)::bigint::text as "atMicros",
            e.type,
            e.payload->>'text' as text,
            e.payload->>'turnId' as "turnId",
            e.payload->>'lane' as lane,
            e.payload->>'outcome' as outcome,
            round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs"
     from meeting_events e
     join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1
       and e.id = any($2::uuid[])
       and e.type in ('utterance', 'request', 'answer')`,
    [meetingId, eventIds],
  );

  const bounds = readyChunks.map((chunk) => ({
    start: { atMicros: BigInt(chunk.start_at), eventId: chunk.start_event_id, segmentOffset: chunk.start_segment_offset },
    end: { atMicros: BigInt(chunk.end_at), eventId: chunk.end_event_id, segmentOffset: chunk.end_segment_offset },
  }));

  const covered: ReviewEvidenceSegment[] = [];
  for (const row of rows) {
    if (!row.text || row.text.trim().length === 0) continue;
    const atMicros = BigInt(row.atMicros);
    const parts = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
    const lane = row.lane === 'me' || row.lane === 'them' ? row.lane : null;
    const outcome = row.outcome && VALID_OUTCOMES.has(row.outcome)
      ? (row.outcome as ReviewEvidenceSegment['outcome'])
      : null;
    const turnId = row.turnId && isUuid(row.turnId) ? row.turnId : null;
    const offsetMs = Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0
      ? row.offsetMs
      : null;

    for (const part of parts) {
      const cursor: SegmentCursor = { atMicros, eventId: row.eventId, segmentOffset: part.segmentOffset };
      const inReadyChunk = bounds.some(
        (b) => compareSegmentCursor(cursor, b.start) >= 0 && compareSegmentCursor(cursor, b.end) <= 0,
      );
      if (!inReadyChunk) continue;
      covered.push({
        eventId: row.eventId,
        type: row.type,
        text: part.text,
        lane,
        outcome,
        turnId,
        offsetMs,
        segmentOffset: part.segmentOffset,
        segmentEndOffset: part.segmentEndOffset,
        totalCodePoints: part.totalCodePoints,
        segmentIndex: part.segmentIndex,
        segmentCount: part.segmentCount,
      });
    }
  }

  return covered;
}

/** Exact coverage counts across all planned chunks of a v2 job, handling events spanning chunk boundaries. */
export function computeExactCoverage(allChunks: readonly ChunkBoundaryRow[]): {
  completedChunks: number;
  coveredEvents: number;
  coveredSegments: number;
} {
  let completedChunks = 0;
  let coveredSegments = 0;
  let rawCoveredEvents = 0;

  for (const chunk of allChunks) {
    if (chunk.state === 'ready') {
      completedChunks += 1;
      coveredSegments += chunk.segment_count;
      rawCoveredEvents += chunk.event_count;
    }
  }

  // Group any contiguous sequence of chunks sharing a boundary-spanning eventId.
  let i = 0;
  while (i < allChunks.length) {
    const curr = allChunks[i]!;
    const next = allChunks[i + 1];
    if (next && curr.end_event_id === next.start_event_id) {
      const spanningId = curr.end_event_id;
      let j = i + 1;
      while (j + 1 < allChunks.length && allChunks[j]!.end_event_id === spanningId && allChunks[j + 1]!.start_event_id === spanningId) {
        j += 1;
      }
      const group = allChunks.slice(i, j + 1);
      const readyInGroup = group.filter((c) => c.state === 'ready').length;
      if (readyInGroup > 0) {
        if (readyInGroup === group.length) {
          // Fully covered across all chunks in group: count event once instead of readyInGroup times.
          rawCoveredEvents -= (readyInGroup - 1);
        } else {
          // Only partially covered so far: do not count event as fully covered yet.
          rawCoveredEvents -= readyInGroup;
        }
      }
      i = j;
    } else {
      i += 1;
    }
  }

  return {
    completedChunks,
    coveredEvents: Math.max(0, rawCoveredEvents),
    coveredSegments,
  };
}
