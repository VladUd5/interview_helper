import { parse } from 'yaml';
import { z } from 'zod';
import { CoreError, type CatalogModelDto, type Reasoning } from '@ia/shared';
import type { Db } from './db.js';

export interface CatalogEntry {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  features?: string[]; reasoning?: Reasoning; fallbacks?: string[]; firstTokenDeadlineMs?: number;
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
});
const fileSchema = z.object({
  defaults: z.object({ speech: z.string(), text: z.string(), vision: z.string(), fast: z.string() }),
  models: z.array(entrySchema),
});

/** Parses and validates the catalog; throws one Error listing every violation. */
export function parseCatalog(yamlText: string): CatalogFile {
  const parsed = fileSchema.safeParse(parse(yamlText));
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
  for (const m of file.models) {
    if (m.kind === 'speech') continue;
    const fb = m.fallbacks ?? [];
    if (fb.length !== 2) errors.push(`${m.key}: нужны ровно две запасные модели`);
    for (const f of fb) {
      const target = byKey.get(f);
      if (!target) errors.push(`${m.key}: запасная модель ${f} не найдена`);
      else if (target.kind !== m.kind) errors.push(`${m.key}: запасная модель ${f} не того же вида`);
      if (f === m.key) errors.push(`${m.key}: модель не может быть своей запасной`);
    }
    if (new Set(fb).size !== fb.length) errors.push(`${m.key}: запасные модели должны быть разными`);
  }
  const wanted = { speech: 'speech', text: 'text', vision: 'vision', fast: 'text' } as const;
  for (const [name, kind] of Object.entries(wanted) as [keyof typeof wanted, string][]) {
    const target = byKey.get(file.defaults[name]);
    if (!target) errors.push(`defaults.${name}: модель ${file.defaults[name]} не найдена`);
    else if (target.kind !== kind) errors.push(`defaults.${name}: модель ${target.key} должна быть вида ${kind}`);
  }
  if (errors.length) throw new Error(`Каталог неверен\n${errors.join('\n')}`);
  return file;
}

export async function syncCatalog(db: Db, file: CatalogFile): Promise<{ upserted: number; disabled: number }> {
  const client = await db.connect();
  try {
    await client.query('begin');
    for (const m of file.models) {
      await client.query(
        `insert into catalog_models (key, kind, provider, model, title, features, reasoning, fallbacks, first_token_deadline_ms, enabled)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
         on conflict (key) do update set kind = excluded.kind, provider = excluded.provider, model = excluded.model,
           title = excluded.title, features = excluded.features, reasoning = excluded.reasoning,
           fallbacks = excluded.fallbacks, first_token_deadline_ms = excluded.first_token_deadline_ms, enabled = true`,
        [m.key, m.kind, m.provider, m.model, m.title, m.features ?? [], m.reasoning ?? 'off', m.fallbacks ?? [], m.firstTokenDeadlineMs ?? 3000],
      );
    }
    const off = await client.query('update catalog_models set enabled = false where enabled and not (key = any($1))', [file.models.map((m) => m.key)]);
    for (const [name, key] of Object.entries(file.defaults)) {
      await client.query('insert into app_defaults (name, model_key) values ($1,$2) on conflict (name) do update set model_key = excluded.model_key', [name, key]);
    }
    await client.query('commit');
    return { upserted: file.models.length, disabled: off.rowCount ?? 0 };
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
    fallbacks: r.fallbacks, firstTokenDeadlineMs: r.first_token_deadline_ms, enabled: r.enabled,
    medianFirstTokenMs: r.median_first_token_ms,
  }));
}

export async function setEnabled(db: Db, key: string, enabled: boolean): Promise<void> {
  if (!enabled && (await db.query('select 1 from app_defaults where model_key = $1', [key])).rowCount) {
    throw new CoreError('invalid', 'Модель по умолчанию нельзя выключить');
  }
  const r = await db.query('update catalog_models set enabled = $2 where key = $1', [key, enabled]);
  if (!r.rowCount) throw new CoreError('not_found');
}
