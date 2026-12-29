import { CoreError } from '@ia/shared';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { requireEntitlement } from './entitlements.js';
import type { UserReasoningEffort } from './model-estimates.js';

const columns = { speech: 'speech_model', text: 'text_model', vision: 'vision_model', fast: 'fast_model' } as const;
const reasoningColumns = { fast: 'fast_reasoning', text: 'text_reasoning', vision: 'vision_reasoning' } as const;
const validEfforts = new Set<UserReasoningEffort>(['off', 'low', 'medium']);

export async function getModelChoices(db: Db, userId: string) {
  const { rows: [row] } = await db.query<{ speech_model: string | null; text_model: string | null; vision_model: string | null; fast_model: string | null }>(
    'select speech_model, text_model, vision_model, fast_model from user_settings where user_id = $1', [userId]);
  return { speech: row?.speech_model ?? null, text: row?.text_model ?? null, vision: row?.vision_model ?? null, fast: row?.fast_model ?? null };
}

export async function getDualAnswer(db: Db, userId: string): Promise<boolean> {
  const { rows: [row] } = await db.query<{ dual_answer: boolean | null }>(
    'select dual_answer from user_settings where user_id = $1', [userId]);
  return row?.dual_answer ?? true;
}

export async function setModel(db: Db, userId: string, kind: 'speech' | 'text' | 'vision' | 'fast', key: string | null): Promise<void> {
  if (!Object.hasOwn(columns, kind)) throw new CoreError('invalid', 'Неизвестный вид модели');
  const col = columns[kind];
  if (!col) throw new CoreError('invalid', 'Неизвестный вид модели');
  const expectedKind = kind === 'fast' ? 'text' : kind;
  if (key !== null) {
    const { rows } = await db.query<{ kind: string; enabled: boolean; fallbacks: string[] | null }>(
      'select kind, enabled, fallbacks from catalog_models where key = $1', [key]);
    if (!rows[0] || rows[0].kind !== expectedKind || !rows[0].enabled) throw new CoreError('invalid', 'Эта модель недоступна');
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

export async function getReasoningChoices(
  db: Db,
  userId: string,
): Promise<{ fast: UserReasoningEffort | null; text: UserReasoningEffort | null; vision: UserReasoningEffort | null }> {
  const { rows: [row] } = await db.query<{
    fast_reasoning: UserReasoningEffort | null;
    text_reasoning: UserReasoningEffort | null;
    vision_reasoning: UserReasoningEffort | null;
  }>(
    'select fast_reasoning, text_reasoning, vision_reasoning from user_settings where user_id = $1',
    [userId],
  );
  return {
    fast: row?.fast_reasoning ?? null,
    text: row?.text_reasoning ?? null,
    vision: row?.vision_reasoning ?? null,
  };
}

export async function setReasoning(
  db: Db,
  userId: string,
  kind: 'fast' | 'text' | 'vision',
  effort: UserReasoningEffort | null,
): Promise<void> {
  if (!Object.hasOwn(reasoningColumns, kind)) throw new CoreError('invalid', 'Неизвестный вид модели');
  if (effort !== null && !validEfforts.has(effort)) throw new CoreError('invalid', 'Неизвестный режим Effort');
  const col = reasoningColumns[kind];
  await db.query(
    `insert into user_settings (user_id, ${col}) values ($1, $2) on conflict (user_id) do update set ${col} = excluded.${col}`,
    [userId, effort],
  );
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
