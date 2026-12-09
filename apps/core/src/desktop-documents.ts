import { CoreError, type DesktopDocumentFragment } from '@ia/shared';
import type { Db } from './db.js';
import {
  type RetrievalMode,
  type RetrievalOptions,
  MAX_FRAGMENT_CHARS,
  searchDesktopPinnedHybrid,
} from './document-retrieval.js';

export interface DesktopDocumentSearchResult {
  fragments: DesktopDocumentFragment[];
  mode: RetrievalMode;
}

/**
 * Shared pinned hybrid lookup for desktop live meetings.
 * Restricts candidate scope strictly to active owned meeting's pinned session_snapshot->'documents',
 * verifies live document existence/digest/consent/model_key and exact pinned fragment text before using
 * any 256-dim vector, and degrades cleanly to lexical within budget on timeout or missing semantic index.
 * Never reads mutable live fragment text or newly uploaded unpinned documents.
 */
export async function searchDesktopDocuments(
  db: Db,
  input: { userId: string; meetingId: string; query: string },
  options?: RetrievalOptions,
): Promise<DesktopDocumentSearchResult> {
  const { mode, candidates } = await searchDesktopPinnedHybrid(db, input, options);
  const fragments: DesktopDocumentFragment[] = candidates.map((item) => ({
    documentId: item.documentId,
    documentName: item.documentName,
    documentVersion: item.documentVersion ?? '',
    fragmentId: `${item.documentId}:${item.ordinal}`,
    label: 'Передано модели',
    text: item.text,
  }));
  return { fragments, mode };
}

/** Backward-compatible desktop retrieval returning attributed pinned fragments only. */
export async function findDesktopDocumentFragments(
  db: Db,
  input: { userId: string; meetingId: string; query: string },
  options?: RetrievalOptions,
): Promise<DesktopDocumentFragment[]> {
  return (await searchDesktopDocuments(db, input, options)).fragments;
}

/** Read only an attributed fragment of this answer, while that exact revision is still available. */
export async function readDesktopAnswerFragment(db: Db, input: {
  userId: string; meetingId: string; turnId: string; documentId: string; version: string; fragmentId: string;
}): Promise<{ text: string }> {
  const { rows: [row] } = await db.query<{ text: string }>(
    `select left(fragment->>'text', $7) as text
     from meetings m
     join meeting_events e on e.meeting_id = m.id and e.type = 'answer' and e.payload->>'turnId' = $3
     cross join lateral jsonb_array_elements(coalesce(e.payload->'materials', '[]'::jsonb)) ref
     join documents d on d.id = $4 and d.user_id = m.user_id and d.digest = $5 and d.state = 'ready'
     cross join lateral jsonb_array_elements(coalesce(m.session_snapshot->'documents', '[]'::jsonb)) pinned
     cross join lateral jsonb_array_elements(coalesce(pinned->'fragments', '[]'::jsonb)) fragment
     where m.id = $1 and m.user_id = $2 and ref->>'documentId' = d.id::text
       and ref->>'documentVersion' = d.digest and ref->>'fragmentId' = $6
       and pinned->>'id' = d.id::text and pinned->>'digest' = d.digest
       and d.id::text || ':' || (fragment->>'ordinal') = $6 and length(fragment->>'text') > 0
     limit 1`,
    [input.meetingId, input.userId, input.turnId, input.documentId, input.version, input.fragmentId, MAX_FRAGMENT_CHARS]);
  if (!row) throw new CoreError('not_found');
  return row;
}
