import type { Snapshot, SpeechModel, TextChoice, TextModel } from '@ia/shared';
import type { Db } from './db.js';
import { getContext } from './contexts.js';
import { normalizeReasoningEffort, type UserReasoningEffort } from './model-estimates.js';

interface Row {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; reasoning: TextModel['reasoning'];
  fallbacks: string[]; first_token_deadline_ms: number;
}

const textModel = (r: Row, override?: UserReasoningEffort | null): TextModel => ({
  key: r.key, provider: r.provider, model: r.model,
  reasoning: override ? normalizeReasoningEffort(r.model, override) : r.reasoning,
  firstTokenDeadlineMs: r.first_token_deadline_ms,
});

export async function buildSnapshot(db: Pick<Db, 'query'>, userId: string, meetingId: string): Promise<Snapshot> {
  // one after another: openMeeting passes a single transaction client, which must not run queries concurrently
  const cat = await db.query('select * from catalog_models where enabled');
  const defs = await db.query('select name, model_key from app_defaults');
  const set = await db.query('select * from user_settings where user_id = $1', [userId]);
  const user = await db.query('select language from users where id = $1', [userId]);
  const context = await getContext(db, userId);
  const enabled = new Map<string, Row>(cat.rows.map((r: Row) => [r.key, r]));
  const defaults = Object.fromEntries(defs.rows.map((r) => [r.name, r.model_key as string])) as Record<string, string>;
  const chosen: Record<string, string | null> = {
    speech: set.rows[0]?.speech_model ?? null, text: set.rows[0]?.text_model ?? null,
    vision: set.rows[0]?.vision_model ?? null, fast: set.rows[0]?.fast_model ?? null,
  };
  const reasoningChoices = {
    text: (set.rows[0]?.text_reasoning ?? null) as UserReasoningEffort | null,
    vision: (set.rows[0]?.vision_reasoning ?? null) as UserReasoningEffort | null,
    fast: (set.rows[0]?.fast_reasoning ?? null) as UserReasoningEffort | null,
  };

  const need = (key: string | undefined): Row => {
    const r = key ? enabled.get(key) : undefined;
    if (!r) throw new Error(`Модель по умолчанию ${key ?? ''} недоступна`);
    return r;
  };
  const primaryOf = (kind: 'speech' | 'text' | 'vision'): Row => {
    const c = chosen[kind];
    const r = c ? enabled.get(c) : undefined;
    return r && r.kind === kind ? r : need(defaults[kind]);
  };
  const sp = primaryOf('speech');
  const choice = (kind: 'text' | 'vision'): TextChoice => {
    const primary = primaryOf(kind);
    const picked: Row[] = [];
    const add = (key: string | undefined): void => {
      const r = key ? enabled.get(key) : undefined;
      if (r && r.kind === kind && r.key !== primary.key && !picked.some((p) => p.key === r.key) && picked.length < 2) picked.push(r);
    };
    primary.fallbacks.forEach(add);
    if (sp.provider === 'nexara') {
      // Keep the historical tuple on the wire; the bounded generator skips repeated keys.
      while (picked.length < 2) picked.push(primary);
      return { primary: textModel(primary, reasoningChoices[kind]), fallbacks: [textModel(picked[0]!), textModel(picked[1]!)] };
    }
    (kind === 'text' ? [defaults.text, defaults.fast] : [defaults.vision]).forEach(add);
    // Not enough distinct models: repeat the fast (screenshots: vision) default.
    const filler = need(kind === 'text' ? defaults.fast : defaults.vision);
    while (picked.length < 2) picked.push(filler);
    return { primary: textModel(primary, reasoningChoices[kind]), fallbacks: [textModel(picked[0]!), textModel(picked[1]!)] };
  };

  const speech: SpeechModel = { key: sp.key, provider: sp.provider, model: sp.model };
  const chosenFast = chosen.fast ? enabled.get(chosen.fast) : undefined;
  const fastRow = chosenFast && chosenFast.kind === 'text' ? chosenFast : need(defaults.fast);
  return {
    meetingId, userId, language: user.rows[0]?.language ?? 'ru', context,
    models: { speech, text: choice('text'), vision: choice('vision'), fast: textModel(fastRow, reasoningChoices.fast) },
    settings: { dualAnswer: set.rows[0]?.dual_answer ?? true },
  };
}

/** Durable immutable input, including the document versions available at start. */
export async function buildPinnedSnapshot(db: Pick<Db, 'query'>, userId: string, meetingId: string): Promise<Snapshot & {
  documents: { id: string; name: string; format: string; digest: string; state: string; fragments: { ordinal: number; text: string }[] }[];
}> {
  const snapshot = await buildSnapshot(db, userId, meetingId);
  const { rows } = await db.query(
    `select d.id, d.name, d.format, d.digest, d.state,
       coalesce(jsonb_agg(jsonb_build_object('ordinal', f.ordinal, 'text', f.text) order by f.ordinal)
         filter (where f.ordinal is not null), '[]'::jsonb) as fragments
     from documents d left join document_fragments f on f.document_id = d.id
     where d.user_id = $1 group by d.id order by d.id`, [userId]);
  return { ...snapshot, documents: rows.map((r) => ({ id: r.id, name: r.name, format: r.format,
    digest: r.digest, state: r.state, fragments: r.fragments })) };
}
