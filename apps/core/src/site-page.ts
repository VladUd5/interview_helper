import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import type { Db } from './db.js';
import { commercialPolicy } from './commercial-policy.js';
import type { DesktopRelease } from './desktop-release.js';
import { legalPage, renderPage } from './site-page-html.js';
import { styleCss } from './site-page-css.js';
import { appJs } from './site-page-js.js';

export interface SitePageOptions { db: Db; release?: DesktopRelease; now?: () => Date }

export type PublicModelKind = 'speech' | 'text' | 'vision';
export type PublicModelGroup = 'speech' | 'llm';
export type PublicModelStatus = 'green' | 'yellow' | 'red' | 'unknown';

export interface PublicStatusModel {
  name: string;
  kind: PublicModelKind;
  group: PublicModelGroup;
  serverLocation: string;
  status: PublicModelStatus;
  statusLabel: string;
  latencyMs: number | null;
  sampleCount: number;
  measuredAt: string | null;
  reason: string;
}

export interface PublicServerGroupStatus {
  location: string;
  status: PublicModelStatus;
  statusLabel: string;
}

export interface PublicStatusResponse {
  serverLocation: string;
  servers: {
    speech: PublicServerGroupStatus;
    llm: PublicServerGroupStatus;
  };
  models: PublicStatusModel[];
}

const DEFAULT_SERVER_LOCATION = '';
const SPEECH_SERVER_LOCATION = (process.env.STT_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const LLM_SERVER_LOCATION = (process.env.LLM_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const SPEECH_GREEN_LATENCY_MAX_MS = 1_200;
const SPEECH_YELLOW_LATENCY_MAX_MS = 3_000;
const LLM_GREEN_LATENCY_MAX_MS = 4_500;
const LLM_YELLOW_LATENCY_MAX_MS = 10_000;
const SITE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";



const VENDOR_SUFFIX_RE = /\s*[·|—–-]\s*(?:getapi(?:-ru)?|openrouter|polza|nexara|deepgram|vosk|codex(?:-local)?)(?:\s*\([^)]*\))?$/i;
const VENDOR_INLINE_RE = /\b(?:getapi(?:-ru)?|openrouter|polza|nexara|deepgram|vosk)\b/gi;
const DELAY_SUFFIX_RE = /\s*[·|—–-]\s*\d+\s*(?:ms|мс)\b/gi;
const UNVERIFIED_NOTE_RE = /,?\s*не проверено\b/gi;

function fallbackModelName(kind: PublicModelKind): string {
  if (kind === 'speech') return 'Распознавание речи';
  if (kind === 'vision') return 'Анализ экрана';
  return 'Текстовая модель';
}

export function sanitizeModelTitle(rawTitle: string, kind: PublicModelKind): string {
  let clean = rawTitle.trim();
  // Preserve parenthetical qualifiers like "(скриншоты)" even if a vendor precedes them.
  const screenshotTag = /\(скриншоты(?:,\s*не проверено)?\)/i.test(clean);
  clean = clean.replace(DELAY_SUFFIX_RE, '');
  clean = clean.replace(VENDOR_SUFFIX_RE, '');
  clean = clean.replace(VENDOR_INLINE_RE, '');
  clean = clean.replace(UNVERIFIED_NOTE_RE, '');
  clean = clean.replace(/\(\s*,?\s*\)/g, '');
  clean = clean.replace(/\s*[·|—–-]\s*$/g, '');
  clean = clean.replace(/^\s*[·|—–-]\s*/g, '');
  clean = clean.replace(/\s{2,}/g, ' ').trim();

  if (screenshotTag && !/скриншоты/i.test(clean)) {
    clean = clean ? `${clean} (скриншоты)` : 'Анализ экрана';
  }

  if (kind === 'speech') {
    if (!clean) return fallbackModelName(kind);
    if (/^(?:realtime|nova\s*3|small\s*ru)$/i.test(clean)) {
      return `Распознавание речи (${clean})`;
    }
  }

  return clean || fallbackModelName(kind);
}

const PUBLIC_FRESH_MS = 15 * 60_000;
const PUBLIC_MIN_SAMPLES = 5;
type Measurement = {
  key: string; title: string; kind: PublicModelKind; enabled: boolean;
  p50: number | null; n: number; measured_at: Date | null; unavailable: boolean;
};
export function computeModelStatus(row: Measurement): Pick<PublicStatusModel, 'status' | 'statusLabel' | 'latencyMs' | 'reason'> {
  if (!row.enabled || row.unavailable) {
    return { status: 'red', statusLabel: 'Недоступна', latencyMs: null, reason: row.enabled ? 'unavailable' : 'disabled' };
  }
  const latencyMs = row.p50;
  if (row.n < PUBLIC_MIN_SAMPLES || latencyMs === null || !Number.isFinite(latencyMs) || latencyMs < 0) {
    const reason = !row.measured_at ? 'missing' : row.n === 0 ? 'stale' : 'insufficient';
    return { status: 'unknown', statusLabel: 'Мало данных', latencyMs: null, reason };
  }
  const green = row.kind === 'speech' ? SPEECH_GREEN_LATENCY_MAX_MS : LLM_GREEN_LATENCY_MAX_MS;
  const yellow = row.kind === 'speech' ? SPEECH_YELLOW_LATENCY_MAX_MS : LLM_YELLOW_LATENCY_MAX_MS;
  if (latencyMs <= green) return { status: 'green', statusLabel: 'В норме', latencyMs, reason: 'measured' };
  if (latencyMs <= yellow) return { status: 'yellow', statusLabel: 'Задержка', latencyMs, reason: 'slow' };
  return { status: 'red', statusLabel: 'Медленно', latencyMs, reason: 'high_latency' };
}

function summarizeGroupStatus(models: PublicStatusModel[]) {
  const state = (['red', 'yellow', 'unknown', 'green'] as const).find(s => models.some(m => m.status === s)) ?? 'unknown';
  return { status: state, statusLabel: {
    green: 'В норме', yellow: 'Задержка', red: 'Есть сбои', unknown: 'Недостаточно данных',
  }[state] };
}

/** Use one fixed window for both the numerator and the sample count. An old p50,
 *  a transport probe or a catalog label cannot stand in for actual inference.
 *  firstWord is emitted only by the matched Nexara audio path, not every STT. */
export async function publicModelStatus(db: Db, now: Date): Promise<PublicStatusResponse> {
  const { rows } = await db.query<Measurement>(
    `with observations as (
       select model, at, first_token_ms ms from latency_samples where source='live-traffic' and at <= $2
       union all
       select 'nexara-realtime', at, value_ms from speech_latency_samples where metric='firstWord' and at <= $2
     ), samples as (
       select model, max(at) as measured_at, count(*) filter (where at >= $1)::int as n,
         round(percentile_cont(.5) within group (order by ms) filter (where at >= $1))::int as p50
       from observations group by model
     )
     select m.key, m.kind, m.title, m.enabled, s.p50, coalesce(s.n,0) as n, s.measured_at,
       coalesce((select t.rtt_ms is null from provider_transport_samples t
         where t.provider=m.provider and t.at between $1 and $2 order by t.at desc limit 1),false) as unavailable
       from catalog_models m left join samples s on s.model=m.key
        and (m.kind <> 'speech' or (m.provider='nexara' and m.key='nexara-realtime'))
       where m.provider not in ('fake','codex-local','test','mock','vosk')
         and (m.enabled or exists(select 1 from app_defaults d where d.model_key=m.key))
       order by (exists(select 1 from app_defaults d where d.model_key=m.key)) desc,
         case m.kind when 'speech' then 1 when 'text' then 2 else 3 end, m.key`,
    [new Date(now.getTime() - PUBLIC_FRESH_MS), now]);
  const models: PublicStatusModel[] = rows.map(row => ({
    name: sanitizeModelTitle(row.title, row.kind), kind: row.kind,
    group: row.kind === 'speech' ? 'speech' : 'llm',
    serverLocation: row.kind === 'speech' ? SPEECH_SERVER_LOCATION : LLM_SERVER_LOCATION,
    ...computeModelStatus(row), sampleCount: row.n, measuredAt: row.measured_at?.toISOString() ?? null,
  }));
  return {
    serverLocation: SPEECH_SERVER_LOCATION === LLM_SERVER_LOCATION ? SPEECH_SERVER_LOCATION :
      [SPEECH_SERVER_LOCATION && 'Речь: ' + SPEECH_SERVER_LOCATION, LLM_SERVER_LOCATION && 'Ответы: ' + LLM_SERVER_LOCATION].filter(Boolean).join(' · '),
    servers: {
      speech: { location: SPEECH_SERVER_LOCATION, ...summarizeGroupStatus(models.filter(m => m.group === 'speech')) },
      llm: { location: LLM_SERVER_LOCATION, ...summarizeGroupStatus(models.filter(m => m.group === 'llm')) },
    }, models,
  };
}

const assets = [
  'ghosttalk-avatar.jpg', 'interviewer.webp', 'mascot.webp', 'focus-0.webp', 'focus-1.webp', 'focus-2.webp',
  'fonts/jetbrains-mono-cyrillic-wght-normal.woff2', 'fonts/jetbrains-mono-latin-wght-normal.woff2',
].map(name => ({
  name, bytes: readFileSync(new URL('../assets/' + name, import.meta.url)),
  mime: name.endsWith('.woff2') ? 'font/woff2' : name.endsWith('.jpg') ? 'image/jpeg' : 'image/webp',
}));

export const sitePage: FastifyPluginAsync<SitePageOptions> = async (app, { db, release, now = () => new Date() }) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin')
      .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()').header('Cache-Control', 'no-store');
  });
  for (const path of ['/', '/download', '/pricing'] as const) {
    app.get(path, async (_req, reply) => {
      const file = await release?.current() ?? null;
      return reply.header('Content-Security-Policy', SITE_CSP).type('text/html; charset=utf-8')
        .send(renderPage(commercialPolicy(db), file, path === '/' ? undefined : path === '/download' ? 'download' : 'pricing'));
    });
  }
  for (const page of ['privacy', 'terms', 'refunds'] as const) {
    app.get('/' + page, async (_req, reply) => reply.header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8').send(legalPage(page, commercialPolicy(db))));
  }
  app.get('/site/style.css', async (_req, reply) => reply.type('text/css; charset=utf-8').send(styleCss));
  app.get('/site/app.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(appJs));
  for (const asset of assets) {
    app.get('/assets/' + asset.name, async (_req, reply) =>
      reply.header('Cache-Control', 'public, max-age=86400').type(asset.mime).send(asset.bytes));
  }
  app.get('/api/public/status', { logLevel: 'warn' }, async () => publicModelStatus(db, now()));
  app.get('/api/public/desktop/latest', { logLevel: 'warn' }, async () => {
    const file = await release?.current();
    return file ? { available: true, ...file } : { available: false, platform: 'linux-deb' };
  });
};
