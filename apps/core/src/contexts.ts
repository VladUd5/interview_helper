import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { stripNul } from './nul.js';

export const MAX_CONTEXT_CHARS = 20_000;
export const MAX_TERMS = 100;

export async function getContext(db: Pick<Db, 'query'>, userId: string): Promise<{ text: string; terms: string[] }> {
  const { rows } = await db.query('select text, terms from contexts where user_id = $1 and active', [userId]);
  return rows[0] ? { text: rows[0].text, terms: rows[0].terms } : { text: '', terms: [] };
}

/** Writes one column of the active context, creating the context if the user has none. */
async function write(db: Db, userId: string, col: 'text' | 'terms', value: string | string[]): Promise<void> {
  await db.query(
    `insert into contexts (id, user_id, ${col}) values ($1, $2, $3)
     on conflict (user_id) where active do update set ${col} = excluded.${col}, updated_at = now()`,
    [randomUUID(), userId, value]);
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
  await write(db, userId, 'terms', terms);
}

export async function setActiveContext(db: Db, userId: string, raw: { text: string; terms: string[] }): Promise<void> {
  const text = contextText(raw.text);
  checkTerms(raw.terms);
  await db.query(
    `insert into contexts (id, user_id, text, terms) values ($1, $2, $3, $4)
     on conflict (user_id) where active do update set text = excluded.text, terms = excluded.terms, updated_at = now()`,
    [randomUUID(), userId, text, raw.terms.map(stripNul)],
  );
}

export async function clearContext(db: Db, userId: string): Promise<void> {
  await db.query("update contexts set text = '', terms = '{}', updated_at = now() where user_id = $1 and active", [userId]);
}
