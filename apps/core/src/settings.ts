import { CoreError } from '@ia/shared';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { requireEntitlement } from './entitlements.js';

const columns = { speech: 'speech_model', text: 'text_model', vision: 'vision_model' } as const;

export async function getModelChoices(db: Db, userId: string) {
  const { rows: [row] } = await db.query<{ speech_model: string | null; text_model: string | null; vision_model: string | null }>(
    'select speech_model, text_model, vision_model from user_settings where user_id = $1', [userId]);
  return { speech: row?.speech_model ?? null, text: row?.text_model ?? null, vision: row?.vision_model ?? null };
}

export async function setModel(db: Db, userId: string, kind: 'speech' | 'text' | 'vision', key: string | null): Promise<void> {
  if (!Object.hasOwn(columns, kind)) throw new CoreError('invalid', 'Неизвестный вид модели');
  const col = columns[kind];
  if (!col) throw new CoreError('invalid', 'Неизвестный вид модели');
  if (key !== null) {
    const { rows } = await db.query<{ kind: string; enabled: boolean; fallbacks: string[] | null }>(
      'select kind, enabled, fallbacks from catalog_models where key = $1', [key]);
    if (!rows[0] || rows[0].kind !== kind || !rows[0].enabled) throw new CoreError('invalid', 'Эта модель недоступна');
    if (commercialPolicy(db).mode === 'commercial') {
      const modelKeys = [key, ...(rows[0].fallbacks ?? [])];
      await requireEntitlement(db, db, userId, { now: new Date(), modelKeys });
    }
  }
  await db.query(
    `insert into user_settings (user_id, ${col}) values ($1, $2) on conflict (user_id) do update set ${col} = excluded.${col}`,
    [userId, key]);
}

export async function setDualAnswer(db: Db, userId: string, on: boolean): Promise<void> {
  await db.query(
    'insert into user_settings (user_id, dual_answer) values ($1, $2) on conflict (user_id) do update set dual_answer = excluded.dual_answer',
    [userId, on]);
}

export async function getLanguage(db: Db, userId: string): Promise<string> {
  const { rows } = await db.query('select language from users where id = $1', [userId]);
  if (!rows[0]) throw new CoreError('not_found');
  return rows[0].language;
}

export async function setLanguage(db: Db, userId: string, language: string): Promise<void> {
  if (language !== 'ru' && language !== 'en') throw new CoreError('invalid', 'Язык должен быть ru или en');
  await db.query('update users set language = $2 where id = $1', [userId, language]);
}
