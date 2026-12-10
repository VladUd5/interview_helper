import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import type { Db } from './db.js';
import { readModelLatency, readSpeechLatency } from './latency.js';
import { downloadHtml, landingHtml, pricingHtml } from './site-page-html.js';
import { styleCss } from './site-page-css.js';
import { appJs } from './site-page-js.js';

export interface SitePageOptions {
  db: Db;
}

export type PublicModelKind = 'speech' | 'text' | 'vision';
export type PublicModelGroup = 'speech' | 'llm';
export type PublicModelStatus = 'green' | 'yellow' | 'red';

export interface PublicStatusModel {
  name: string;
  kind: PublicModelKind;
  group: PublicModelGroup;
  serverLocation: string;
  status: PublicModelStatus;
  statusLabel: string;
  latencyMs: number | null;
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

export interface PublicDesktopLatestResponse {
  version: string;
  downloadUrl: string;
  sha256: string | null;
  notes: string | null;
  platform: 'linux-deb';
}

const DEFAULT_DESKTOP_VERSION = '0.1.15';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function readDesktopLatestMetadata(env: NodeJS.ProcessEnv = process.env): PublicDesktopLatestResponse {
  const rawVersion = env.DESKTOP_LATEST_VERSION?.trim() ?? '';
  const version = SEMVER_RE.test(rawVersion) ? rawVersion : DEFAULT_DESKTOP_VERSION;
  const rawDownload = env.DESKTOP_LATEST_DOWNLOAD_URL?.trim() ?? '';
  const downloadUrl = rawDownload && (rawDownload.startsWith('/') || rawDownload.startsWith('https://'))
    ? rawDownload
    : `/downloads/GhostTalk_${version}_amd64.deb`;
  const rawSha = env.DESKTOP_LATEST_SHA256?.trim() ?? '';
  const sha256 = SHA256_RE.test(rawSha) ? rawSha.toLowerCase() : null;
  const rawNotes = env.DESKTOP_LATEST_NOTES?.trim() ?? '';
  const notes = rawNotes ? rawNotes.slice(0, 500) : null;
  return { version, downloadUrl, sha256, notes, platform: 'linux-deb' };
}

const DEFAULT_SERVER_LOCATION = 'Европа';
const SPEECH_SERVER_LOCATION = (process.env.STT_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const LLM_SERVER_LOCATION = (process.env.LLM_SERVER_LOCATION ?? DEFAULT_SERVER_LOCATION).trim() || DEFAULT_SERVER_LOCATION;
const SPEECH_GREEN_LATENCY_MAX_MS = 1_200;
const SPEECH_YELLOW_LATENCY_MAX_MS = 3_000;
const LLM_GREEN_LATENCY_MAX_MS = 4_500;
const LLM_YELLOW_LATENCY_MAX_MS = 10_000;
const SITE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const avatarAsset = readFileSync(new URL('../assets/ghosttalk-avatar.jpg', import.meta.url));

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

function computeModelStatus(
  kind: PublicModelKind,
  enabled: boolean,
  latencyMs: number | null,
  unavailable: boolean,
): { status: PublicModelStatus; statusLabel: string } {
  if (!enabled || unavailable) {
    return { status: 'red', statusLabel: 'Не работает — переключите' };
  }
  const greenMax = kind === 'speech' ? SPEECH_GREEN_LATENCY_MAX_MS : LLM_GREEN_LATENCY_MAX_MS;
  const yellowMax = kind === 'speech' ? SPEECH_YELLOW_LATENCY_MAX_MS : LLM_YELLOW_LATENCY_MAX_MS;
  if (latencyMs === null || latencyMs < greenMax) {
    return { status: 'green', statusLabel: 'Работает' };
  }
  if (latencyMs <= yellowMax) {
    return { status: 'yellow', statusLabel: 'Задержка' };
  }
  return { status: 'red', statusLabel: 'Не работает — переключите' };
}

function summarizeGroupStatus(models: PublicStatusModel[]): { status: PublicModelStatus; statusLabel: string } {
  if (models.length === 0) return { status: 'red', statusLabel: 'Не работает — переключите' };
  if (models.some((m) => m.status === 'green')) return { status: 'green', statusLabel: 'Работает' };
  if (models.some((m) => m.status === 'yellow')) return { status: 'yellow', statusLabel: 'Задержка' };
  return { status: 'red', statusLabel: 'Не работает — переключите' };
}


export const sitePage: FastifyPluginAsync<SitePageOptions> = async (app, { db }) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'same-origin');
  });

  app.get('/', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(landingHtml),
  );

  app.get('/pricing', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(pricingHtml),
  );

  app.get('/download', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', SITE_CSP)
      .type('text/html; charset=utf-8')
      .send(downloadHtml),
  );

  app.get('/site/style.css', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .type('text/css; charset=utf-8')
      .send(styleCss),
  );

  app.get('/site/app.js', async (_req, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .type('text/javascript; charset=utf-8')
      .send(appJs),
  );

  app.get('/assets/ghosttalk-avatar.jpg', async (_req, reply) =>
    reply
      .header('Cache-Control', 'public, max-age=86400')
      .type('image/jpeg')
      .send(avatarAsset),
  );

  app.get('/api/public/status', async (_req, reply) => {
    type ModelRow = {
      key: string;
      kind: PublicModelKind;
      title: string;
      enabled: boolean;
      median_first_token_ms: number | null;
    };

    const [{ rows }, modelLatency, speechLatency] = await Promise.all([
      db.query<ModelRow>(
        `select key, kind, title, enabled, median_first_token_ms
         from catalog_models
         where enabled = true and kind in ('speech', 'text', 'vision')
         order by case kind when 'speech' then 1 when 'text' then 2 when 'vision' then 3 else 4 end, key`,
      ),
      readModelLatency(db),
      readSpeechLatency(db),
    ]);

    const models: PublicStatusModel[] = rows.map((row) => {
      let latencyMs: number | null = null;
      let unavailable = false;

      if (row.kind === 'speech') {
        const firstWord = speechLatency.firstWord;
        if (firstWord && !firstWord.stale) {
          latencyMs = firstWord.p50Ms ?? firstWord.lastMs;
        } else if (row.median_first_token_ms !== null) {
          latencyMs = row.median_first_token_ms;
        }
      } else {
        const entry = modelLatency[row.key];
        const live = entry?.ttft;
        const rtt = entry?.apiRtt;
        if (live && !live.stale) {
          unavailable = live.status === 'unavailable';
          latencyMs = live.p50Ms ?? live.lastMs;
        } else if (row.median_first_token_ms !== null) {
          latencyMs = row.median_first_token_ms;
        } else if (rtt && !rtt.stale) {
          unavailable = rtt.status === 'unavailable';
          latencyMs = rtt.p50Ms ?? rtt.lastMs;
        }
      }

      const group: PublicModelGroup = row.kind === 'speech' ? 'speech' : 'llm';
      const serverLocation = group === 'speech' ? SPEECH_SERVER_LOCATION : LLM_SERVER_LOCATION;
      const { status, statusLabel } = computeModelStatus(row.kind, row.enabled, latencyMs, unavailable);
      return {
        name: sanitizeModelTitle(row.title, row.kind),
        kind: row.kind,
        group,
        serverLocation,
        status,
        statusLabel,
        latencyMs,
      };
    });

    const speechSummary = summarizeGroupStatus(models.filter((m) => m.group === 'speech'));
    const llmSummary = summarizeGroupStatus(models.filter((m) => m.group === 'llm'));

    const payload: PublicStatusResponse = {
      serverLocation: SPEECH_SERVER_LOCATION === LLM_SERVER_LOCATION
        ? SPEECH_SERVER_LOCATION
        : `STT: ${SPEECH_SERVER_LOCATION} · LLM: ${LLM_SERVER_LOCATION}`,
      servers: {
        speech: { location: SPEECH_SERVER_LOCATION, ...speechSummary },
        llm: { location: LLM_SERVER_LOCATION, ...llmSummary },
      },
      models,
    };

    return reply
      .header('Cache-Control', 'no-store')
      .type('application/json; charset=utf-8')
      .send(payload);
  });

  app.get('/api/public/desktop/latest', { logLevel: 'warn' }, async (_req, reply) => {
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('application/json; charset=utf-8')
      .send(readDesktopLatestMetadata());
  });
};
