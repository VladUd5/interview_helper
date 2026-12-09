import { parse } from 'yaml';
import { z } from 'zod';
import { CoreError, type CatalogModelDto, type Reasoning } from '@ia/shared';
import type { Db } from './db.js';

export interface CatalogEntry {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  features?: string[]; reasoning?: Reasoning; fallbacks?: string[]; firstTokenDeadlineMs?: number; enabled?: boolean;
  operatorVerified?: boolean;
}
export interface CatalogFile {
  defaults: { speech: string; text: string; vision: string; fast: string };
  models: CatalogEntry[];
}
export interface CatalogChoiceReconciliation {
  userId: string;
  kind: 'speech' | 'text' | 'vision';
  previousModel: string;
  reconciledTo: string;
  reason: 'disabled_or_removed';
}
export interface SyncCatalogResult {
  upserted: number;
  disabled: number;
  reconciled?: CatalogChoiceReconciliation[];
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
  operatorVerified: z.boolean().optional(),
});
const fileSchema = z.object({
  defaults: z.object({ speech: z.string(), text: z.string(), vision: z.string(), fast: z.string() }),
  models: z.array(entrySchema),
});

function normalizedFeatures(m: CatalogEntry): string[] {
  const features = [...(m.features ?? [])];
  if (m.operatorVerified === true && !features.includes('operator-verified')) {
    features.push('operator-verified');
  }
  return features;
}

/** Parses and validates the catalog; throws one Error listing every violation. */
export function validateCatalogValue(value: unknown): CatalogFile {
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
    const hasVerifiedFeature = Boolean(m.features?.includes('operator-verified'));
    if (m.operatorVerified === false && hasVerifiedFeature) {
      errors.push(`${m.key}: противоречивая отметка operator-verified`);
    }
    const verified = m.operatorVerified === true || hasVerifiedFeature;
    if (m.enabled && m.operatorVerified === false) {
      errors.push(`${m.key}: маршрут не подтверждён оператором`);
    }
    if (m.kind === 'speech') {
      if (nexara && m.enabled && m.key !== file.defaults.speech) {
        errors.push(`${m.key}: в каталоге Nexara допускается только один профиль речи`);
      }
      if ((m.fallbacks?.length ?? 0) > 0) {
        errors.push(`${m.key}: для профиля речи запасные модели не допускаются`);
      }
      continue;
    }
    const fb = m.fallbacks ?? [];
    if (!m.enabled) {
      // Disabled routes cannot declare disabled, cross-kind, self, or oversized fallback chains.
      if (nexara && fb.length > 2) errors.push(`${m.key}: допускается не больше двух запасных моделей`);
      for (const f of fb) {
        const target = byKey.get(f);
        if (!target) errors.push(`${m.key}: запасная модель ${f} не найдена`);
        else if (target.kind !== m.kind) errors.push(`${m.key}: запасная модель ${f} не того же вида`);
        else if (!target.enabled) errors.push(`${m.key}: запасная модель ${f} отключена`);
        if (f === m.key) errors.push(`${m.key}: модель не может быть своей запасной`);
      }
      if (new Set(fb).size !== fb.length) errors.push(`${m.key}: запасные модели должны быть разными`);
      continue;
    }
    if (nexara) {
      if (fb.length > 2) errors.push(`${m.key}: допускается не больше двух запасных моделей`);
      if (!m.features?.includes('streaming') || (m.kind === 'vision' && !m.features.includes('vision'))) {
        errors.push(`${m.key}: модель не поддерживает требуемый режим`);
      }
      if (['polza', 'getapi-ru'].includes(m.provider) && !verified) {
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

export async function syncCatalog(db: Db, file: CatalogFile): Promise<SyncCatalogResult> {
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
        [m.key, m.kind, m.provider, m.model, m.title, normalizedFeatures(m), m.reasoning ?? 'off', m.fallbacks ?? [], m.firstTokenDeadlineMs ?? 3000, m.enabled],
      );
    }
    const off = await client.query('update catalog_models set enabled = false where enabled and not (key = any($1))', [safeFile.models.map((m) => m.key)]);
    for (const [name, key] of Object.entries(safeFile.defaults)) {
      await client.query('insert into app_defaults (name, model_key) values ($1,$2) on conflict (name) do update set model_key = excluded.model_key', [name, key]);
    }
    // Preserve enabled user choices; clear disabled legacy speech choices while keeping disabled/removed
    // text and vision choices in user_settings so Desktop and Cabinet can surface reconciliationNotices
    // until the user saves a new choice (runtime snapshots fall back to active defaults without mutating
    // any active meeting snapshots).
    const reconciled: CatalogChoiceReconciliation[] = [];
    const choiceColumns = [
      ['speech', 'speech_model'],
      ['text', 'text_model'],
      ['vision', 'vision_model'],
    ] as const;
    for (const [kind, column] of choiceColumns) {
      const stale = await client.query<{ user_id: string; previous_model: string }>(
        `select s.user_id, s.${column} as previous_model
         from user_settings s
         where s.${column} is not null and not exists (
           select 1 from catalog_models c where c.key = s.${column} and c.kind = $1 and c.enabled
         )
         order by s.user_id`,
        [kind],
      );
      if (stale.rows.length > 0) {
        if (kind === 'speech') {
          await client.query(
            `update user_settings s set ${column} = null
             where s.${column} is not null and not exists (
               select 1 from catalog_models c where c.key = s.${column} and c.kind = $1 and c.enabled
             )`,
            [kind],
          );
        }
        for (const row of stale.rows) {
          reconciled.push({
            userId: row.user_id,
            kind,
            previousModel: row.previous_model,
            reconciledTo: safeFile.defaults[kind],
            reason: 'disabled_or_removed',
          });
        }
      }
    }
    await client.query('commit');
    return { upserted: safeFile.models.length, disabled: off.rowCount ?? 0, ...(reconciled.length ? { reconciled } : {}) };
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
  if (!enabled) {
    if ((await db.query('select 1 from app_defaults where model_key = $1', [key])).rowCount) {
      throw new CoreError('invalid', 'Модель по умолчанию нельзя выключить');
    }
    const speechDef = await db.query<{ provider: string }>(
      `select s.provider from app_defaults d join catalog_models s on s.key = d.model_key where d.name = 'speech'`,
    );
    if (speechDef.rows[0]?.provider === 'nexara') {
      const usedAsFallback = await db.query(
        'select key from catalog_models where enabled and key <> $1 and $1 = any(fallbacks) limit 1',
        [key],
      );
      if (usedAsFallback.rowCount) {
        throw new CoreError('invalid', 'Модель используется как запасная и не может быть выключена');
      }
    }
  }
  if (enabled) {
    const { rows } = await db.query(`select m.kind, m.provider, m.features, m.fallbacks, d.model_key as speech_default,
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
    if (model?.speech_provider === 'nexara' && Array.isArray(model.fallbacks) && model.fallbacks.length > 0) {
      const enabledFallbacks = await db.query<{ key: string }>(
        'select key from catalog_models where key = any($1) and enabled',
        [model.fallbacks],
      );
      if (enabledFallbacks.rows.length !== model.fallbacks.length) {
        throw new CoreError('invalid', 'Запасная модель отключена и не может использоваться');
      }
    }
  }
  const r = await db.query('update catalog_models set enabled = $2 where key = $1', [key, enabled]);
  if (!r.rowCount) throw new CoreError('not_found');
}
