import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { stripNul } from './nul.js';

export const MAX_CONTEXT_CHARS = 20_000;
export const MAX_TERMS = 100;
export const MAX_CONTEXT_TITLE_CHARS = 200;
const MAX_CONTEXTS = 100;
export interface ContextDto { id: string; title: string; text: string; terms: string[]; active: boolean; updatedAt: string }
type ContextInput = { title: string; text: string; terms: string[] };
type Tx = Pick<Db, 'query'>;

function titleValue(value: string): string {
  const title = stripNul(value).trim();
  if (!title || title.length > MAX_CONTEXT_TITLE_CHARS) throw new CoreError('invalid', 'Название должно содержать от 1 до 200 знаков');
  return title;
}
function normalizedTerms(values: string[]): string[] {
  if (values.length > MAX_TERMS) throw new CoreError('invalid', 'Слишком много терминов. Не больше 100');
  return values.map((term) => {
    const value = stripNul(term).trim();
    if (!value || value.length > 200) throw new CoreError('invalid', 'Термин должен содержать от 1 до 200 знаков');
    return value;
  });
}
const dto = (row: { id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }): ContextDto => ({
  id: row.id,
  title: typeof row.fields?.title === 'string' && row.fields.title.trim() ? row.fields.title.trim().slice(0, 200) : 'Контекст с сайта',
  text: row.text, terms: row.terms, active: row.active, updatedAt: row.updated_at.toISOString(),
});

async function tx<T>(db: Db, userId: string, work: (client: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query('select id from users where id = $1 for update', [userId]);
    if (!rows[0]) throw new CoreError('not_found');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (error) { await client.query('rollback').catch(() => undefined); throw error; }
  finally { client.release(); }
}

export async function listContexts(db: Tx, userId: string): Promise<ContextDto[]> {
  const { rows } = await db.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
    'select id, fields, text, terms, active, updated_at from contexts where user_id = $1 order by active desc, updated_at desc, id', [userId]);
  return rows.map(dto);
}

export async function listContextChoices(db: Tx, userId: string): Promise<Pick<ContextDto, 'id' | 'title' | 'active'>[]> {
  const { rows } = await db.query<Pick<ContextDto, 'id' | 'title' | 'active'>>(
    `select id, active, case when jsonb_typeof(fields->'title') = 'string'
       then left(trim(fields->>'title'), 200) else '' end as title
     from contexts where user_id = $1 order by active desc, updated_at desc, id`, [userId]);
  return rows.map((row) => ({ ...row, title: row.title.trim() || 'Контекст с сайта' }));
}

export async function createContext(db: Db, userId: string, input: ContextInput): Promise<ContextDto> {
  const title = titleValue(input.title), text = contextText(input.text), terms = normalizedTerms(input.terms);
  return tx(db, userId, async (client) => {
    const { rows: existing } = await client.query<{ n: string }>('select count(*)::text as n from contexts where user_id = $1', [userId]);
    if (Number(existing[0]?.n ?? 0) >= MAX_CONTEXTS) throw new CoreError('not_resumable', 'Достигнут лимит контекстов');
    const { rows: active } = await client.query('select id from contexts where user_id = $1 and active', [userId]);
    const { rows } = await client.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
      `insert into contexts (id,user_id,active,text,terms,fields) values ($1,$2,$3,$4,$5,jsonb_build_object('title',$6::text)) returning id,fields,text,terms,active,updated_at`,
      [randomUUID(), userId, !active.length, text, terms, title]);
    return dto(rows[0]!);
  });
}

export async function updateContext(db: Db, userId: string, id: string, input: ContextInput): Promise<ContextDto> {
  const title = titleValue(input.title), text = contextText(input.text), terms = normalizedTerms(input.terms);
  return tx(db, userId, async (client) => {
    const { rows } = await client.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
      `update contexts set fields=jsonb_set(fields,'{title}',to_jsonb($3::text),true), text=$4, terms=$5, updated_at=now()
       where id=$1 and user_id=$2 returning id,fields,text,terms,active,updated_at`, [id,userId,title,text,terms]);
    if (!rows[0]) throw new CoreError('not_found');
    return dto(rows[0]);
  });
}

export async function activateContext(db: Db, userId: string, id: string): Promise<ContextDto> {
  return tx(db, userId, async (client) => {
    const { rows } = await client.query('select id from contexts where id=$1 and user_id=$2', [id,userId]);
    if (!rows[0]) throw new CoreError('not_found');
    await client.query('update contexts set active=false where user_id=$1 and active', [userId]);
    const { rows: activated } = await client.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
      'update contexts set active=true where id=$1 and user_id=$2 returning id,fields,text,terms,active,updated_at', [id,userId]);
    return dto(activated[0]!);
  });
}

export async function deleteContext(db: Db, userId: string, id: string): Promise<void> {
  await tx(db, userId, async (client) => {
    const { rows } = await client.query<{ active: boolean; total: string }>(
      'select active, (select count(*) from contexts where user_id=$2)::text as total from contexts where id=$1 and user_id=$2 for update', [id,userId]);
    const row = rows[0]; if (!row) throw new CoreError('not_found');
    if (row.active && Number(row.total) > 1) throw new CoreError('not_resumable', 'Сначала выберите другой активный контекст');
    await client.query('delete from contexts where id=$1 and user_id=$2', [id,userId]);
  });
}

export async function getContext(db: Pick<Db, 'query'>, userId: string): Promise<{ text: string; terms: string[] }> {
  const { rows } = await db.query('select text, terms from contexts where user_id = $1 and active', [userId]);
  return rows[0] ? { text: rows[0].text, terms: rows[0].terms } : { text: '', terms: [] };
}

/** Writes one column of the active context, creating the context if the user has none. */
async function write(db: Db, userId: string, col: 'text' | 'terms', value: string | string[]): Promise<void> {
  await tx(db, userId, async (client) => client.query(
    `insert into contexts (id, user_id, ${col}) values ($1, $2, $3)
     on conflict (user_id) where active do update set ${col} = excluded.${col}, updated_at = now()`,
    [randomUUID(), userId, value]));
}

function contextText(raw: string): string {
  const text = stripNul(raw);
  if (text.length > MAX_CONTEXT_CHARS) throw new CoreError('invalid', 'Контекст слишком длинный. Не больше 20 000 знаков');
  return text;
}

function checkTerms(terms: string[]): void {
  if (terms.length > MAX_TERMS) throw new CoreError('invalid', 'Слишком много терминов. Не больше 100');
}

export async function setContextText(db: Db, userId: string, raw: string): Promise<void> {
  await write(db, userId, 'text', contextText(raw));
}

export async function setContextTerms(db: Db, userId: string, terms: string[]): Promise<void> {
  checkTerms(terms);
  await write(db, userId, 'terms', terms.map((term) => stripNul(term)));
}

export async function setActiveContext(db: Db, userId: string, raw: { text: string; terms: string[] }): Promise<void> {
  const text = contextText(raw.text);
  checkTerms(raw.terms);
  await tx(db, userId, async (client) => client.query(
    `insert into contexts (id, user_id, text, terms) values ($1, $2, $3, $4)
     on conflict (user_id) where active do update set text = excluded.text, terms = excluded.terms, updated_at = now()`,
    [randomUUID(), userId, text, raw.terms.map(stripNul)],
  ));
}

export async function clearContext(db: Db, userId: string): Promise<void> {
  await tx(db, userId, async (client) => client.query("update contexts set text = '', terms = '{}', updated_at = now() where user_id = $1 and active", [userId]));
}

export async function upsertLocalContext(db: Db, userId: string, input: { title: string; text: string }): Promise<ContextDto> {
  const title = titleValue(input.title);
  const text = contextText(input.text);
  return tx(db, userId, async (client) => {
    await client.query('update contexts set active = false where user_id = $1 and active', [userId]);
    const { rows: existingLocal } = await client.query<{ id: string }>(
      `select id from contexts where user_id = $1 and fields->>'source' = 'local' order by updated_at desc, id limit 1`,
      [userId],
    );
    if (existingLocal[0]) {
      const { rows } = await client.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
        `update contexts set fields = jsonb_build_object('title', $3::text, 'source', 'local'), text = $4, terms = '{}', active = true, updated_at = now()
         where id = $1 and user_id = $2 returning id, fields, text, terms, active, updated_at`,
        [existingLocal[0].id, userId, title, text],
      );
      return dto(rows[0]!);
    }
    const { rows: existing } = await client.query<{ n: string }>('select count(*)::text as n from contexts where user_id = $1', [userId]);
    if (Number(existing[0]?.n ?? 0) >= MAX_CONTEXTS) throw new CoreError('not_resumable', 'Достигнут лимит контекстов');
    const { rows } = await client.query<{ id: string; fields: Record<string, unknown>; text: string; terms: string[]; active: boolean; updated_at: Date }>(
      `insert into contexts (id, user_id, active, text, terms, fields)
       values ($1, $2, true, $3, '{}', jsonb_build_object('title', $4::text, 'source', 'local'))
       returning id, fields, text, terms, active, updated_at`,
      [randomUUID(), userId, text, title],
    );
    return dto(rows[0]!);
  });
}
