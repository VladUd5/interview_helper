import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command, CommanderError } from 'commander';
import { z } from 'zod';
import { CoreError } from '@ia/shared';
import { loadCoreConfig } from './config.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { createSigner } from './auth/tokens.js';
import { blockAccount } from './account-access.js';
import { setCommercialPolicy } from './commercial-policy.js';
import {
  allowEmail, disallowEmail, ensureUser, listAllowed, normalizeEmail, requestCode,
} from './auth/codes.js';
import { listCatalog, parseCatalog, setEnabled, syncCatalog, type CatalogFile } from './catalog.js';
import { setDualAnswer, setLanguage, setModel } from './settings.js';
import { getContext, setContextTerms, setContextText } from './contexts.js';
import { listActive } from './meetings.js';
import { meetingFeed } from './events.js';
import { latencyReport, type LatencyRow } from './latency.js';

export type Signer = Awaited<ReturnType<typeof createSigner>>;
/** `err` receives the failure line (defaults to `out`); the entry point points it at stderr. */
export interface CliDeps { db: Db; signer: Signer; out(line: string): void; err?(line: string): void }

const KINDS = ['speech', 'text', 'vision'] as const;
const DEFAULT_NAMES = ['speech', 'text', 'vision', 'fast'] as const;
const TEST_PROVIDERS = new Set(['fake', 'codex-local']);
const invalid = (message: string): CoreError => new CoreError('invalid', message);

export interface CatalogBackupModel {
  key: string;
  kind: 'speech' | 'text' | 'vision';
  provider: string;
  model: string;
  title: string;
  features: string[];
  reasoning: 'off' | 'low' | 'medium' | 'high';
  fallbacks: string[];
  firstTokenDeadlineMs: number;
  enabled: boolean;
  medianFirstTokenMs: number | null;
}

export interface CatalogBackupUserChoice {
  userId: string;
  speechModel: string | null;
  textModel: string | null;
  visionModel: string | null;
  dualAnswer: boolean;
}

export interface CatalogBackup {
  version: 1;
  createdAt: string;
  models: CatalogBackupModel[];
  defaults: Partial<Record<(typeof DEFAULT_NAMES)[number], string>>;
  userChoices: CatalogBackupUserChoice[];
}

export interface CatalogRolloutOptions {
  targetNexara?: boolean;
  delayMs?: string;
  speechProvider?: string;
}

export interface CatalogPreflightSummary {
  speechKey: string;
  speechProvider: string;
  speechDelayMs: number | null;
  textKey: string;
  visionKey: string;
  fastKey: string;
  enabledCount: number;
  disabledCount: number;
  totalCount: number;
  isNexaraTarget: boolean;
}

const backupModelSchema = z.object({
  key: z.string().min(1),
  kind: z.enum(['speech', 'text', 'vision']),
  provider: z.string().min(1),
  model: z.string().min(1),
  title: z.string().min(1),
  features: z.array(z.string()),
  reasoning: z.enum(['off', 'low', 'medium', 'high']),
  fallbacks: z.array(z.string()),
  firstTokenDeadlineMs: z.number().int().positive(),
  enabled: z.boolean(),
  medianFirstTokenMs: z.number().int().nullable(),
});

const backupUserChoiceSchema = z.object({
  userId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  speechModel: z.string().min(1).nullable(),
  textModel: z.string().min(1).nullable(),
  visionModel: z.string().min(1).nullable(),
  dualAnswer: z.boolean(),
});

const catalogBackupSchema = z.object({
  version: z.literal(1),
  createdAt: z.string().min(1),
  models: z.array(backupModelSchema),
  defaults: z.object({
    speech: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    vision: z.string().min(1).optional(),
    fast: z.string().min(1).optional(),
  }).strict(),
  userChoices: z.array(backupUserChoiceSchema),
}).strict();

/** Validates rollout invariants (including Nexara fixed 80 ms target rules) without touching the DB. */
export function validateCatalogRollout(parsed: CatalogFile, opts: CatalogRolloutOptions = {}): CatalogPreflightSummary {
  const byKey = new Map(parsed.models.map((m) => [m.key, m]));
  const speech = byKey.get(parsed.defaults.speech);
  if (!speech) throw invalid('В каталоге не найдена модель речи по умолчанию');
  const isNexara = speech.provider === 'nexara';
  if (opts.targetNexara && !isNexara) {
    throw invalid('Целевой каталог должен использовать speech-провайдер nexara (nexara-realtime)');
  }
  if (opts.speechProvider !== undefined) {
    const expected = opts.speechProvider.trim();
    if (!expected || speech.provider !== expected) {
      throw invalid(`Провайдер речи каталога (${speech.provider}) не совпадает с ожидаемым (${expected || 'пусто'})`);
    }
  }
  if (isNexara || opts.targetNexara) {
    if (parsed.defaults.speech !== 'nexara-realtime' || speech.provider !== 'nexara' || speech.model !== 'nexara-realtime' || speech.enabled === false) {
      throw invalid('Целевой каталог Nexara требует включённый профиль nexara-realtime');
    }
    if (!speech.features?.includes('fixed-delay-80ms')) {
      throw invalid('Профиль nexara-realtime должен содержать признак fixed-delay-80ms');
    }
    const extraSpeech = parsed.models.filter((m) => m.kind === 'speech' && m.enabled !== false && m.key !== 'nexara-realtime');
    if (extraSpeech.length > 0) {
      throw invalid(`В целевом каталоге Nexara запрещены другие профили речи (${extraSpeech.map((m) => m.key).join(', ')})`);
    }
    const testModels = parsed.models.filter((m) => m.enabled !== false && TEST_PROVIDERS.has(m.provider));
    if (testModels.length > 0) {
      throw invalid(`В целевом каталоге Nexara запрещены тестовые провайдеры (${testModels.map((m) => m.key).join(', ')})`);
    }
    if (opts.delayMs !== undefined && opts.delayMs.trim() !== '80') {
      throw invalid('Задержка Nexara фиксирована и должна быть равна 80 мс');
    }
  } else if (opts.delayMs !== undefined && opts.delayMs.trim() !== '') {
    throw invalid('Параметр --delay-ms применим только к целевому каталогу Nexara (80 мс)');
  }
  const enabledCount = parsed.models.filter((m) => m.enabled !== false).length;
  return {
    speechKey: parsed.defaults.speech,
    speechProvider: speech.provider,
    speechDelayMs: isNexara ? 80 : null,
    textKey: parsed.defaults.text,
    visionKey: parsed.defaults.vision,
    fastKey: parsed.defaults.fast,
    enabledCount,
    disabledCount: parsed.models.length - enabledCount,
    totalCount: parsed.models.length,
    isNexaraTarget: isNexara,
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    throw invalid(`Не удалось создать каталог для резервной копии ${filePath}`);
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup failure */ }
    throw invalid(`Не удалось записать резервную копию ${filePath}`);
  }
}

/** Captures catalog models, app defaults, and user model choices into a versioned JSON backup (0600). */
export async function backupCatalogState(db: Db, backupPath: string): Promise<{
  models: number; defaults: number; userChoices: number;
}> {
  const client = await db.connect();
  let backup: CatalogBackup;
  try {
    await client.query('begin transaction read only');
    const modelsRes = await client.query(
      `select key, kind, provider, model, title, features, reasoning, fallbacks,
              first_token_deadline_ms, enabled, median_first_token_ms
       from catalog_models order by key`,
    );
    const defaultsRes = await client.query('select name, model_key from app_defaults order by name');
    const choicesRes = await client.query(
      `select user_id, speech_model, text_model, vision_model, dual_answer
       from user_settings order by user_id`,
    );
    await client.query('commit');

    const defaults: CatalogBackup['defaults'] = {};
    for (const row of defaultsRes.rows) {
      if ((DEFAULT_NAMES as readonly string[]).includes(row.name)) {
        defaults[row.name as (typeof DEFAULT_NAMES)[number]] = row.model_key;
      }
    }
    backup = {
      version: 1,
      createdAt: new Date().toISOString(),
      models: modelsRes.rows.map((r) => ({
        key: r.key,
        kind: r.kind,
        provider: r.provider,
        model: r.model,
        title: r.title,
        features: Array.isArray(r.features) ? r.features : [],
        reasoning: r.reasoning,
        fallbacks: Array.isArray(r.fallbacks) ? r.fallbacks : [],
        firstTokenDeadlineMs: Number(r.first_token_deadline_ms),
        enabled: Boolean(r.enabled),
        medianFirstTokenMs: r.median_first_token_ms === null || r.median_first_token_ms === undefined
          ? null : Number(r.median_first_token_ms),
      })),
      defaults,
      userChoices: choicesRes.rows.map((r) => ({
        userId: r.user_id,
        speechModel: r.speech_model ?? null,
        textModel: r.text_model ?? null,
        visionModel: r.vision_model ?? null,
        dualAnswer: Boolean(r.dual_answer),
      })),
    };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  writeJsonAtomic(backupPath, backup);
  return {
    models: backup.models.length,
    defaults: Object.keys(backup.defaults).length,
    userChoices: backup.userChoices.length,
  };
}

export function parseCatalogBackup(rawText: string): CatalogBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw invalid('Файл резервной копии каталога содержит некорректный JSON');
  }
  const parsed = catalogBackupSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalid(`Резервная копия каталога неверна (${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')})`);
  }
  return parsed.data;
}

/** Restores prior catalog models, defaults, and user choices transactionally without deleting stable keys. */
export async function restoreCatalogState(db: Db, backupPath: string, opts: {
  allowActive?: boolean; dryRun?: boolean; offline?: boolean;
} = {}): Promise<{ models: number; disabled: number; defaults: number; userChoices: number; activeMeetings: number | null }> {
  const backup = parseCatalogBackup(readText(backupPath));
  let activeMeetings: number | null = null;
  if (!opts.offline) {
    const active = await listActive(db);
    activeMeetings = active.length;
    if (active.length > 0 && !opts.allowActive) {
      throw invalid(`Нельзя восстановить каталог при активных встречах (активных ${active.length}); завершите встречи или передайте --allow-active`);
    }
  }
  if (opts.dryRun) {
    return {
      models: backup.models.length,
      disabled: 0,
      defaults: Object.keys(backup.defaults).length,
      userChoices: backup.userChoices.length,
      activeMeetings,
    };
  }
  const client = await db.connect();
  try {
    await client.query('begin');
    for (const m of backup.models) {
      await client.query(
        `insert into catalog_models (key, kind, provider, model, title, features, reasoning, fallbacks, first_token_deadline_ms, enabled, median_first_token_ms)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (key) do update set kind = excluded.kind, provider = excluded.provider, model = excluded.model,
           title = excluded.title, features = excluded.features, reasoning = excluded.reasoning,
           fallbacks = excluded.fallbacks, first_token_deadline_ms = excluded.first_token_deadline_ms,
           enabled = excluded.enabled, median_first_token_ms = excluded.median_first_token_ms`,
        [m.key, m.kind, m.provider, m.model, m.title, m.features, m.reasoning, m.fallbacks,
          m.firstTokenDeadlineMs, m.enabled, m.medianFirstTokenMs],
      );
    }
    const keys = backup.models.map((m) => m.key);
    const off = keys.length > 0
      ? await client.query('update catalog_models set enabled = false where enabled and not (key = any($1))', [keys])
      : await client.query('update catalog_models set enabled = false where enabled');
    const defaultEntries = Object.entries(backup.defaults).filter((e): e is [string, string] => typeof e[1] === 'string');
    const defaultNames = defaultEntries.map(([name]) => name);
    if (defaultNames.length > 0) {
      await client.query('delete from app_defaults where not (name = any($1))', [defaultNames]);
    } else {
      await client.query('delete from app_defaults');
    }
    for (const [name, modelKey] of defaultEntries) {
      await client.query(
        'insert into app_defaults (name, model_key) values ($1,$2) on conflict (name) do update set model_key = excluded.model_key',
        [name, modelKey],
      );
    }
    let restoredChoices = 0;
    for (const c of backup.userChoices) {
      const updated = await client.query(
        `insert into user_settings (user_id, speech_model, text_model, vision_model, dual_answer)
         select id, $2, $3, $4, $5 from users where id = $1
         on conflict (user_id) do update set speech_model = excluded.speech_model,
           text_model = excluded.text_model, vision_model = excluded.vision_model,
           dual_answer = excluded.dual_answer`,
        [c.userId, c.speechModel, c.textModel, c.visionModel, c.dualAnswer],
      );
      restoredChoices += updated.rowCount ?? 0;
    }
    await client.query('commit');
    return {
      models: backup.models.length,
      disabled: off.rowCount ?? 0,
      defaults: defaultEntries.length,
      userChoices: restoredChoices,
      activeMeetings,
    };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

const messages: Partial<Record<CoreError['code'], string>> = {
  not_allowed: 'Почта не в списке разрешённых',
  not_found: 'Не найдено',
  unavailable: 'Сервис недоступен',
};

/** One line describing the failure; CoreError texts are already Russian and colon-free. */
function oneLine(e: unknown): string {
  let text: string;
  if (e instanceof CoreError) text = e.message === e.code ? (messages[e.code] ?? e.message) : e.message;
  else if (e instanceof CommanderError) text = e.code === 'commander.help' ? 'Не хватает команды' : e.message.replace(/^error: /, '');
  else text = e instanceof Error ? e.message : String(e);
  return text.split('\n').map((l) => l.trim()).filter(Boolean).join('; ') || 'Ошибка';
}

const readText = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw invalid(`Не удалось прочитать файл ${path}`);
  }
};

const iso = (ms: number | Date): string => new Date(ms).toISOString();
const oneLineText = (s: string): string => s.replace(/\s*\n\s*/g, ' ');

interface ReportPeriod { days?: string; from?: string; to?: string }

function reportPeriod(o: ReportPeriod, now: Date): { from: Date; to: Date } {
  if (o.from !== undefined || o.to !== undefined) {
    if (o.from === undefined || o.to === undefined || o.days !== undefined) {
      throw invalid('Задайте вместе --from и --to без --days');
    }
    const date = (value: string): Date => {
      const parsed = new Date(value);
      // UTC avoids interpreting an experiment's bounds in the operator's local timezone.
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
        || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== value.slice(0, 19)) {
        throw invalid('Границы периода должны быть ISO-временем UTC с окончанием Z');
      }
      return parsed;
    };
    const from = date(o.from), to = date(o.to);
    if (from >= to) throw invalid('Начало периода должно быть раньше конца');
    return { from, to };
  }
  const days = Number(o.days ?? '7');
  const from = new Date(now.getTime() - days * 86_400_000);
  if (!Number.isFinite(days) || days <= 0 || !Number.isFinite(from.getTime())) {
    throw invalid('Число дней должно быть положительным и задавать допустимый период');
  }
  return { from, to: now };
}

function buildProgram(a: CliDeps): Command {
  const { db, out } = a;
  const now = (): Date => new Date();
  const configure = (c: Command): Command => c
    .exitOverride()
    .configureOutput({ writeOut: (s) => out(s.trimEnd()), writeErr: () => undefined });
  const group = (parent: Command, name: string): Command => configure(parent.command(name));

  const program = configure(new Command('admin'));

  const allow = group(program, 'allow');
  configure(allow.command('add <email>')).action(async (email: string) => allowEmail(db, email));
  configure(allow.command('remove <email>')).action(async (email: string) => disallowEmail(db, email));
  configure(allow.command('list')).action(async () => { for (const e of await listAllowed(db)) out(e); });

  const code = group(program, 'code');
  configure(code.command('issue <email>')).action(async (email: string) => {
    out((await requestCode(db, email, now(), undefined, true)).code);
  });

  const user = group(program, 'user');
  configure(user.command('block <email>')).action(async (email: string) => {
    await blockAccount(db, z.string().email().max(320).parse(normalizeEmail(email)), true, now());
  });
  configure(user.command('unblock <email>')).action(async (email: string) => {
    await blockAccount(db, z.string().email().max(320).parse(normalizeEmail(email)), false, now());
  });
  configure(user.command('show <email>')).action(async (email: string) => {
    const u = await ensureUser(db, email, now());
    const { rows } = await db.query(
      `select u.language, s.speech_model, s.text_model, s.vision_model, coalesce(s.dual_answer, false) as dual_answer
       from users u left join user_settings s on s.user_id = u.id where u.id = $1`, [u.id]);
    const r = rows[0];
    const defaults = new Map((await db.query('select name, model_key from app_defaults')).rows.map((d) => [d.name, d.model_key]));
    const model = (kind: string, chosen: string | null): string =>
      chosen ?? `${defaults.get(kind) ?? 'не задана'} (по умолчанию)`;
    out(`${u.email}  ${u.role}  создан ${u.createdAt}`);
    out(`язык ${r.language}`);
    out(`два ответа ${r.dual_answer ? 'вкл' : 'выкл'}`);
    out(`модель речи ${model('speech', r.speech_model)}`);
    out(`модель текста ${model('text', r.text_model)}`);
    out(`модель скриншотов ${model('vision', r.vision_model)}`);
  });
  configure(user.command('set-model <email> <kind> <key>')).action(async (email: string, kind: string, key: string) => {
    if (!(KINDS as readonly string[]).includes(kind)) throw invalid('Вид модели должен быть speech, text или vision');
    await setModel(db, (await ensureUser(db, email, now())).id, kind as (typeof KINDS)[number], key);
  });
  configure(user.command('set <email> <field> <value>')).action(async (email: string, field: string, value: string) => {
    if (field === 'language') {
      if (value !== 'ru' && value !== 'en') throw invalid('Язык должен быть ru или en');
      await setLanguage(db, (await ensureUser(db, email, now())).id, value);
    } else if (field === 'dual') {
      if (value !== 'on' && value !== 'off') throw invalid('Два ответа задаются как on или off');
      await setDualAnswer(db, (await ensureUser(db, email, now())).id, value === 'on');
    } else {
      throw invalid('Поле должно быть language или dual');
    }
  });

  const context = group(program, 'context');
  configure(context.command('set <email>')).requiredOption('--file <path>', 'файл с текстом контекста')
    .action(async (email: string, o: { file: string }) => {
      const text = readText(o.file);
      await setContextText(db, (await ensureUser(db, email, now())).id, text);
    });
  configure(context.command('terms <email> <terms>')).action(async (email: string, terms: string) => {
    await setContextTerms(db, (await ensureUser(db, email, now())).id,
      terms.split(',').map((t) => t.trim()).filter(Boolean));
  });
  configure(context.command('show <email>')).action(async (email: string) => {
    const c = await getContext(db, (await ensureUser(db, email, now())).id);
    out(`термины ${c.terms.join(', ')}`);
    for (const line of c.text.split('\n')) out(line);
  });

  const catalog = group(program, 'catalog');
  interface CatalogSyncOpts {
    dryRun?: boolean;
    offline?: boolean;
    targetNexara?: boolean;
    delayMs?: string;
    speechProvider?: string;
    backup?: string;
    restore?: string;
    allowActive?: boolean;
  }
  configure(catalog.command('sync [file]'))
    .option('--dry-run', 'проверить каталог без записи в базу')
    .option('--offline', 'локальная проверка без подключения к базе (только с --dry-run)')
    .option('--target-nexara', 'требовать инварианты целевого каталога Nexara 80 мс')
    .option('--delay-ms <ms>', 'проверить фиксированную задержку Nexara (должна быть 80)')
    .option('--speech-provider <provider>', 'проверить совпадение провайдера речи по умолчанию')
    .option('--backup <path>', 'сохранить резервную копию каталога, умолчаний и выбора пользователей перед синхронизацией')
    .option('--restore <path>', 'восстановить каталог, умолчания и выбор пользователей из резервной копии')
    .option('--allow-active', 'разрешить синхронизацию или восстановление при активных встречах')
    .action(async (file: string | undefined, o: CatalogSyncOpts) => {
      if (o.offline && !o.dryRun) throw invalid('Флаг --offline допустим только вместе с --dry-run');
      if (o.restore !== undefined) {
        if (file !== undefined || o.backup !== undefined) {
          throw invalid('Флаг --restore нельзя совмещать с файлом каталога или --backup');
        }
        const r = await restoreCatalogState(db, o.restore, {
          allowActive: Boolean(o.allowActive),
          dryRun: Boolean(o.dryRun),
          offline: Boolean(o.offline),
        });
        if (o.dryRun) {
          const mode = o.offline ? 'offline' : `активных встреч ${r.activeMeetings ?? 0}`;
          out(`проверка восстановления ok: файл ${basename(o.restore)}, моделей ${r.models}, умолчаний ${r.defaults}, настроек ${r.userChoices}, ${mode}`);
          return;
        }
        out(`восстановлено моделей ${r.models}, выключено ${r.disabled}, умолчаний ${r.defaults}, настроек ${r.userChoices}`);
        return;
      }
      if (!file) throw invalid('Укажите файл каталога или --restore <путь>');
      const parsed = parseCatalog(readText(file));
      const summary = validateCatalogRollout(parsed, {
        ...(o.targetNexara ? { targetNexara: true } : {}),
        ...(o.delayMs !== undefined ? { delayMs: o.delayMs } : {}),
        ...(o.speechProvider !== undefined ? { speechProvider: o.speechProvider } : {}),
      });
      let activeCount: number | null = null;
      if (!o.offline) {
        const active = await listActive(db);
        activeCount = active.length;
        if (active.length > 0 && !o.allowActive) {
          throw invalid(`Нельзя синхронизировать каталог при активных встречах (активных ${active.length}); завершите встречи или передайте --allow-active`);
        }
      }
      if (o.dryRun) {
        const delayPart = summary.speechDelayMs !== null ? `, ${summary.speechDelayMs} мс` : '';
        const modePart = o.offline ? 'режим offline' : `активных встреч ${activeCount ?? 0}`;
        out(`проверка каталога ok: файл ${basename(file)}, речь ${summary.speechKey} (${summary.speechProvider}${delayPart}), текст ${summary.textKey}, скриншоты ${summary.visionKey}, быстрая ${summary.fastKey}, вкл ${summary.enabledCount}, выкл ${summary.disabledCount}, ${modePart}`);
        return;
      }
      if (o.backup !== undefined) {
        const saved = await backupCatalogState(db, o.backup);
        out(`резервная копия сохранена: моделей ${saved.models}, умолчаний ${saved.defaults}, настроек ${saved.userChoices}`);
      }
      const r = await syncCatalog(db, parsed);
      out(`обновлено ${r.upserted}, выключено ${r.disabled}`);
    });
  configure(catalog.command('restore <file>'))
    .option('--dry-run', 'проверить резервную копию без записи в базу')
    .option('--offline', 'локальная проверка без подключения к базе (только с --dry-run)')
    .option('--allow-active', 'разрешить восстановление при активных встречах')
    .action(async (file: string, o: { dryRun?: boolean; offline?: boolean; allowActive?: boolean }) => {
      if (o.offline && !o.dryRun) throw invalid('Флаг --offline допустим только вместе с --dry-run');
      const r = await restoreCatalogState(db, file, {
        allowActive: Boolean(o.allowActive),
        dryRun: Boolean(o.dryRun),
        offline: Boolean(o.offline),
      });
      if (o.dryRun) {
        const mode = o.offline ? 'offline' : `активных встреч ${r.activeMeetings ?? 0}`;
        out(`проверка восстановления ok: файл ${basename(file)}, моделей ${r.models}, умолчаний ${r.defaults}, настроек ${r.userChoices}, ${mode}`);
        return;
      }
      out(`восстановлено моделей ${r.models}, выключено ${r.disabled}, умолчаний ${r.defaults}, настроек ${r.userChoices}`);
    });
  configure(catalog.command('enable <key>')).action(async (key: string) => setEnabled(db, key, true));
  configure(catalog.command('disable <key>')).action(async (key: string) => setEnabled(db, key, false));
  configure(catalog.command('list')).action(async () => {
    for (const m of await listCatalog(db)) {
      out([m.key, m.kind, m.enabled ? 'вкл' : 'выкл',
        m.medianFirstTokenMs === null || m.medianFirstTokenMs === undefined ? '-' : `${m.medianFirstTokenMs} мс`].join('\t'));
    }
  });

  const meetings = group(program, 'meetings');
  configure(meetings.command('active')).action(async () => {
    for (const m of await listActive(db)) {
      out([m.id, m.email, `начало ${iso(m.startedAt)}`, `последнее событие ${iso(m.lastEventAt)}`].join('\t'));
    }
  });
  configure(meetings.command('show <id>')).action(async (id: string) => {
    const known = /^[0-9a-f-]{36}$/i.test(id) && (await db.query('select 1 from meetings where id = $1', [id])).rowCount === 1;
    if (!known) throw new CoreError('not_found', 'Встреча не найдена');
    for (const e of await meetingFeed(db, id)) {
      const what = e.type === 'utterance' ? `${e.lane} ${e.text}`
        : e.type === 'request' ? `запрос ${e.kind} ${e.text}`
          : e.type === 'answer' ? `ответ ${e.model} ${e.outcome} ${e.text}`
            : `служебное ${e.kind}`;
      out(`${iso(e.at)} ${oneLineText(what)}`);
    }
  });

  const latency = group(program, 'latency');
  configure(latency.command('report'))
    .option('--days <n>', 'период в днях (по умолчанию 7)')
    .option('--from <ISO>', 'начало эксперимента в UTC, например 2026-11-17T10:00:00Z')
    .option('--to <ISO>', 'конец эксперимента в UTC, вместе с --from')
    .action(async (o: ReportPeriod) => {
      const r = await latencyReport(db, reportPeriod(o, now()));
      out(['модель', 'ответов', 'итог', 'пауза', 'решение', 'запрос', 'первый токен', 'подтверждение', 'клиенту', 'добавка узла'].join('\t'));
      for (const row of r.rows) out(reportLine(row));
      out(`отменённых подготовок: ${r.prepCancelled} из ${r.announced + r.prepCancelled}`);
    });
  return program;
}

const fmt = (s: { p50: number; p90: number } | null): string => (s ? `${s.p50}/${s.p90}` : '-');
/** Medians and 90th percentiles in milliseconds, "p50/p90". */
function reportLine(r: LatencyRow): string {
  const total = r.totalP50 === null ? '-' : `${r.totalP50}/${r.totalP90}`;
  const { pause, decision, request, modelFirst, confirm, clientFirst } = r.steps;
  return [r.model, r.answers, total, fmt(pause), fmt(decision), fmt(request), fmt(modelFirst), fmt(confirm), fmt(clientFirst),
    r.overheadP95 === null ? '-' : r.overheadP95].join('\t');
}

/** Runs one admin command; returns the exit code and prints output through `a.out` and the failure line through `a.err` (default `a.out`). */
export async function runCli(argv: string[], a: CliDeps): Promise<number> {
  try {
    await buildProgram(a).parseAsync(argv, { from: 'user' });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError && (e.code === 'commander.helpDisplayed' || e.code === 'commander.version')) return 0;
    (a.err ?? a.out)(oneLine(e));
    return 1;
  }
}

function isOfflineCatalogCommand(argv: string[]): boolean {
  return argv[0] === 'catalog'
    && (argv[1] === 'sync' || argv[1] === 'restore')
    && argv.includes('--dry-run')
    && argv.includes('--offline');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db: Db | undefined;
  try {
    const argv = process.argv.slice(2);
    if (isOfflineCatalogCommand(argv)) {
      const offlineDb = {
        query: () => { throw invalid('База данных недоступна в режиме --offline'); },
        connect: () => { throw invalid('База данных недоступна в режиме --offline'); },
        end: async () => undefined,
      } as unknown as Db;
      const offlineSigner: Signer = {
        sign: () => { throw invalid('Подпись недоступна в режиме --offline'); },
        jwks: () => { throw invalid('Ключи подписи недоступны в режиме --offline'); },
      };
      process.exitCode = await runCli(argv, {
        db: offlineDb,
        signer: offlineSigner,
        out: (l) => console.log(l),
        err: (l) => console.error(l),
      });
    } else {
      const config = loadCoreConfig();
      db = createDb(config.databaseUrl, undefined, (code) => console.error(`Соединение с базой потеряно ${code ?? ''}`.trim()));
      setCommercialPolicy(db, config.commercial);
      await migrate(db);
      const key = config.jwtPrivateKey;
      // No admin command signs a token: the key is read only if something asks for a signature.
      let real: Promise<Signer> | undefined;
      const signer: Signer = {
        sign: async (u, nowSec) => {
          if (!key) throw new Error('JWT_PRIVATE_KEY не задан');
          real ??= createSigner(key.includes('BEGIN') ? key : readFileSync(key, 'utf8'));
          return (await real).sign(u, nowSec);
        },
        jwks: () => { throw new Error('Ключи подписи в админской команде недоступны'); },
      };
      process.exitCode = await runCli(argv, { db, signer, out: (l) => console.log(l), err: (l) => console.error(l) });
    }
  } catch (e) {
    console.error(oneLine(e));
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}
