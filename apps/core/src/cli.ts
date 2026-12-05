import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command, CommanderError } from 'commander';
import { CoreError } from '@ia/shared';
import { loadCoreConfig } from './config.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { createSigner } from './auth/tokens.js';
import {
  allowEmail, disallowEmail, ensureUser, listAllowed, requestCode,
} from './auth/codes.js';
import { listCatalog, parseCatalog, setEnabled, syncCatalog } from './catalog.js';
import { setDualAnswer, setLanguage, setModel } from './settings.js';
import { getContext, setContextTerms, setContextText } from './contexts.js';
import { listActive } from './meetings.js';
import { meetingFeed } from './events.js';
import { latencyReport, type LatencyRow } from './latency.js';

export type Signer = Awaited<ReturnType<typeof createSigner>>;
/** `err` receives the failure line (defaults to `out`); the entry point points it at stderr. */
export interface CliDeps { db: Db; signer: Signer; out(line: string): void; err?(line: string): void }

const KINDS = ['speech', 'text', 'vision'] as const;
const invalid = (message: string): CoreError => new CoreError('invalid', message);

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
  configure(catalog.command('sync <file>')).action(async (file: string) => {
    const r = await syncCatalog(db, parseCatalog(readText(file)));
    out(`обновлено ${r.upserted}, выключено ${r.disabled}`);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db: Db | undefined;
  try {
    const config = loadCoreConfig();
    db = createDb(config.databaseUrl, undefined, (code) => console.error(`Соединение с базой потеряно ${code ?? ''}`.trim()));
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
    process.exitCode = await runCli(process.argv.slice(2), { db, signer, out: (l) => console.log(l), err: (l) => console.error(l) });
  } catch (e) {
    console.error(oneLine(e));
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}
