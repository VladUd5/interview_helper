import { CoreError, type DesktopDocumentFragment } from '@ia/shared';
import type { Db } from './db.js';

const MAX_QUERY_TOKENS = 40;
const MAX_FRAGMENTS = 4;
const MAX_FRAGMENT_CHARS = 1200;

/** Local lexical lookup, not a semantic/model search. Never reads mutable live fragment text.
 * Deletion is checked at retrieval time; content already sent to a provider cannot be recalled.
 */
export async function findDesktopDocumentFragments(db: Db, input: {
  userId: string; meetingId: string; query: string;
}): Promise<DesktopDocumentFragment[]> {
  const tokens = [...new Set(input.query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])]
    .filter((token) => token.length > 1).slice(0, MAX_QUERY_TOKENS);
  if (tokens.length === 0) return [];
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '100ms'");
    const { rows } = await client.query<{ document_id: string; document_name: string; digest: string; ordinal: string; text: string }>(
      `select d.id as document_id, left(coalesce(nullif(pinned->>'name', ''), 'Материал'), 200) as document_name,
         d.digest, fragment->>'ordinal' as ordinal, left(fragment->>'text', $4) as text
       from meetings m
       cross join lateral jsonb_array_elements(coalesce(m.session_snapshot->'documents', '[]'::jsonb)) pinned
       join documents d on d.id::text = pinned->>'id' and d.user_id = m.user_id
         and d.digest = pinned->>'digest' and d.state = 'ready'
       cross join lateral jsonb_array_elements(coalesce(pinned->'fragments', '[]'::jsonb)) fragment
       cross join lateral (select count(*) as matches from unnest($3::text[]) as keywords(keyword)
                           where strpos(lower(left(fragment->>'text', $4)), keywords.keyword) > 0) relevance
       where m.id = $1 and m.user_id = $2 and m.state = 'active' and m.session_epoch is not null
         and pinned->>'state' = 'ready' and length(fragment->>'text') > 0
         and fragment->>'ordinal' ~ '^\\d+$' and relevance.matches > 0
       order by relevance.matches desc, d.id, (fragment->>'ordinal')::integer limit $5`,
      [input.meetingId, input.userId, tokens, MAX_FRAGMENT_CHARS, MAX_FRAGMENTS]);
    await client.query('commit');
    return rows.map((row) => ({ documentId: row.document_id, documentName: row.document_name,
      documentVersion: row.digest, fragmentId: `${row.document_id}:${row.ordinal}`,
      label: 'Передано модели', text: row.text }));
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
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
