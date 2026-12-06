import { CoreError } from '@ia/shared';
import { z } from 'zod';
import type { Db } from './db.js';
import { meetingFeed } from './events.js';
import { isUuid } from './ids.js';
import type { MeetingReview, ReviewStatus } from './meeting-reviews.js';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const pageQuery = z.object({
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1).max(MAX_PAGE_SIZE)).optional(),
  cursor: z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/).optional(),
}).strict();
const cursorSchema = z.tuple([z.iso.datetime({ precision: 6 }), z.string().refine(isUuid)]);

interface MeetingRow {
  id: string;
  title: string;
  started_at: Date;
  ended_at: Date | null;
  state: 'active' | 'closed';
  review_status: ReviewStatus;
}

const meetingFields = `m.id, m.title, m.started_at, m.ended_at, m.state,
  case when m.state = 'active' then 'not_applicable' else coalesce(r.state, 'pending') end as review_status`;
const reviewJoin = `left join meeting_reviews r on r.meeting_id = m.id and r.closed_at = m.ended_at and m.state = 'closed'`;

function summary(row: MeetingRow) {
  return {
    id: row.id, title: row.title, startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null, state: row.state, reviewStatus: row.review_status,
  };
}

function decodeCursor(encoded: string): [string, string] {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
  } catch {
    throw new CoreError('invalid', 'Неверный курсор');
  }
}

export async function listCabinetMeetings(db: Db, ownerId: string, query: unknown) {
  const { limit = DEFAULT_PAGE_SIZE, cursor } = pageQuery.parse(query);
  const [startedAt, id] = cursor ? decodeCursor(cursor) : [null, null];
  // pg's JS Date truncates to milliseconds; the cursor must retain the DB's microseconds.
  const { rows } = await db.query<MeetingRow & { cursor_at: string }>(
    `select ${meetingFields},
            to_char(m.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
     from meetings m ${reviewJoin}
     where m.user_id = $1 and ($2::timestamptz is null or (m.started_at, m.id) < ($2::timestamptz, $3::uuid))
     order by m.started_at desc, m.id desc limit $4`,
    [ownerId, startedAt, id, limit + 1],
  );
  const last = rows[limit - 1];
  return {
    meetings: rows.slice(0, limit).map(summary),
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.cursor_at, last.id])).toString('base64url')
      : null,
  };
}

export async function readCabinetMeetingRecord(db: Db, ownerId: string, meetingId: string) {
  const { rows: [row] } = await db.query<MeetingRow & { review: MeetingReview | null }>(
    `select ${meetingFields}, r.result as review from meetings m ${reviewJoin} where m.id = $1 and m.user_id = $2`,
    [meetingId, ownerId],
  );
  if (!row) return;
  return { meeting: summary(row), review: row.review };
}

export async function readCabinetMeeting(db: Db, ownerId: string, meetingId: string) {
  const record = await readCabinetMeetingRecord(db, ownerId, meetingId);
  if (!record) return;
  return { ...record, events: await meetingFeed(db, record.meeting.id) };
}
