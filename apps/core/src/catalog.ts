import { parse } from 'yaml';
import { z } from 'zod';
import { CoreError, type CatalogModelDto, type Reasoning } from '@ia/shared';
import type { Db } from './db.js';

export interface CatalogEntry {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  features?: string[]; reasoning?: Reasoning; fallbacks?: string[]; firstTokenDeadlineMs?: number; enabled?: boolean;
}
export interface CatalogFile {
  defaults: { speech: string; text: string; vision: string; fast: string };
  models: CatalogEntry[];
}

const entrySchema = z.object({
  key: z.string().min(1),
  kind: z.enum(['speech', 'text', 'vision']),
  provider: z.string().min(1),
  model: z.string().min(1),
  title: z.string().min(1),
  features: z.array(z.string()).optional(),
  reasoning: z.enum(['off', 'low', 'medium', 'high']).optional(),
  fallbacks: z.array(z.string()).optional(),
  firstTokenDeadlineMs: z.number().int().positive().default(3000),
  enabled: z.boolean().default(true),
});
const fileSchema = z.object({
  defaults: z.object({ speech: z.string(), text: z.string(), vision: z.string(), fast: z.string() }),
  models: z.array(entrySchema),
});

/** Parses and validates the catalog; throws one Error listing every violation. */
function validateCatalogValue(value: unknown): CatalogFile {
  const parsed = fileSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Каталог неверен\n${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const file = parsed.data as CatalogFile;
  const errors: string[] = [];
  const byKey = new Map<string, CatalogEntry>();
  for (const m of file.models) {
    if (byKey.has(m.key)) errors.push(`${m.key}: ключ повторяется`);
    byKey.set(m.key, m);
  }
  const nexara = byKey.get(file.defaults.speech)?.provider === 'nexara';
  if (nexara && (file.defaults.speech !== 'nexara-realtime' || byKey.get(file.defaults.speech)?.model !== 'nexara-realtime')) {
    errors.push('Nexara: требуется профиль nexara-realtime');
  }
  for (const m of file.models) {
    if (nexara && m.enabled && m.kind === 'speech' && m.key !== file.defaults.speech) {
      errors.push(`${m.key}: в каталоге Nexara допускается только один профиль речи`);
    }
    if (!m.enabled || m.kind === 'speech') continue;
    const fb = m.fallbacks ?? [];
    if (nexara) {
      if (fb.length > 2) errors.push(`${m.key}: допускается не больше двух запасных моделей`);
      if (!m.features?.includes('streaming') || (m.kind === 'vision' && !m.features.includes('vision'))) {
        errors.push(`${m.key}: модель не поддерживает требуемый режим`);
      }
      if (['polza', 'getapi-ru'].includes(m.provider) && !m.features?.includes('operator-verified')) {
        errors.push(`${m.key}: маршрут не подтверждён оператором`);
      }
    } else if (fb.length !== 2) errors.push(`${m.key}: нужны ровно две запасные модели`);
    for (const f of fb) {
      const target = byKey.get(f);
      if (!target) errors.push(`${m.key}: запасная модель ${f} не найдена`);
      else if (target.kind !== m.kind) errors.push(`${m.key}: запасная модель ${f} не того же вида`);
      else if (!target.enabled) errors.push(`${m.key}: запасная модель ${f} отключена`);
      if (f === m.key) errors.push(`${m.key}: модель не может быть своей запасной`);
    }
    if (new Set(fb).size !== fb.length) errors.push(`${m.key}: запасные модели должны быть разными`);
  }
  if (nexara) {
    const visited = new Set<string>();
    const path = new Set<string>();
    const follows = (key: string): void => {
      if (path.has(key)) { errors.push(`${key}: цикл запасных маршрутов`); return; }
      if (visited.has(key)) return;
      visited.add(key);
      path.add(key);
      for (const next of byKey.get(key)?.fallbacks ?? []) follows(next);
      path.delete(key);
    };
    for (const m of file.models) if (m.enabled && m.kind !== 'speech') follows(m.key);
  }
  const wanted = { speech: 'speech', text: 'text', vision: 'vision', fast: 'text' } as const;
  for (const [name, kind] of Object.entries(wanted) as [keyof typeof wanted, string][]) {
    const target = byKey.get(file.defaults[name]);
    if (!target) errors.push(`defaults.${name}: модель ${file.defaults[name]} не найдена`);
    else if (target.kind !== kind) errors.push(`defaults.${name}: модель ${target.key} должна быть вида ${kind}`);
    else if (!target.enabled) errors.push(`defaults.${name}: модель ${target.key} отключена`);
  }
  if (errors.length) throw new Error(`Каталог неверен\n${errors.join('\n')}`);
  return file;
}

export function parseCatalog(yamlText: string): CatalogFile {
  return validateCatalogValue(parse(yamlText));
}

export async function syncCatalog(db: Db, file: CatalogFile): Promise<{ upserted: number; disabled: number }> {
  // Validate before opening a transaction so callers cannot bypass the YAML parser.
  const safeFile = validateCatalogValue(file);
  const client = await db.connect();
  try {
    await client.query('begin');
    for (const m of safeFile.models) {
      await client.query(
        `insert into catalog_models (key, kind, provider, model, title, features, reasoning, fallbacks, first_token_deadline_ms, enabled)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (key) do update set kind = excluded.kind, provider = excluded.provider, model = excluded.model,
           title = excluded.title, features = excluded.features, reasoning = excluded.reasoning,
           fallbacks = excluded.fallbacks, first_token_deadline_ms = excluded.first_token_deadline_ms, enabled = excluded.enabled`,
        [m.key, m.kind, m.provider, m.model, m.title, m.features ?? [], m.reasoning ?? 'off', m.fallbacks ?? [], m.firstTokenDeadlineMs ?? 3000, m.enabled],
      );
    }
    const off = await client.query('update catalog_models set enabled = false where enabled and not (key = any($1))', [safeFile.models.map((m) => m.key)]);
    // Legacy speech preferences (for example Deepgram on the Nexara target) must
    // resolve to the new default rather than being returned as an unavailable choice.
    await client.query(
      `update user_settings s set speech_model = null
       where s.speech_model is not null and not exists (
         select 1 from catalog_models c where c.key = s.speech_model and c.kind = 'speech' and c.enabled
       )`,
    );
    for (const [name, key] of Object.entries(safeFile.defaults)) {
      await client.query('insert into app_defaults (name, model_key) values ($1,$2) on conflict (name) do update set model_key = excluded.model_key', [name, key]);
    }
    await client.query('commit');
    return { upserted: safeFile.models.length, disabled: off.rowCount ?? 0 };
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

export async function listCatalog(db: Db, opts: { enabledOnly?: boolean } = {}): Promise<CatalogModelDto[]> {
  const { rows } = await db.query(
    `select * from catalog_models ${opts.enabledOnly ? 'where enabled' : ''} order by key`);
  return rows.map((r) => ({
    key: r.key, kind: r.kind, provider: r.provider, model: r.model, title: r.title, reasoning: r.reasoning,
    features: r.features ?? [], fallbacks: r.fallbacks, firstTokenDeadlineMs: r.first_token_deadline_ms, enabled: r.enabled,
    medianFirstTokenMs: r.median_first_token_ms,
  }));
}

export async function setEnabled(db: Db, key: string, enabled: boolean): Promise<void> {
  if (!enabled && (await db.query('select 1 from app_defaults where model_key = $1', [key])).rowCount) {
    throw new CoreError('invalid', 'Модель по умолчанию нельзя выключить');
  }
  if (enabled) {
    const { rows } = await db.query(`select m.kind, m.provider, m.features, d.model_key as speech_default,
      s.provider as speech_provider from catalog_models m
      left join app_defaults d on d.name = 'speech'
      left join catalog_models s on s.key = d.model_key where m.key = $1`, [key]);
    const model = rows[0];
    if (model?.speech_provider === 'nexara' && model.kind === 'speech' && key !== model.speech_default) {
      throw new CoreError('invalid', 'В каталоге Nexara доступен только один профиль речи');
    }
    if (model && ['polza', 'getapi-ru'].includes(model.provider) && !model.features?.includes('operator-verified')) {
      throw new CoreError('invalid', 'Сначала проверьте маршрут у провайдера и синхронизируйте каталог');
    }
  }
  const r = await db.query('update catalog_models set enabled = $2 where key = $1', [key, enabled]);
  if (!r.rowCount) throw new CoreError('not_found');
}
