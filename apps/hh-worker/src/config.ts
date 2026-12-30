import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HhWorkerConfig {
  coreBaseUrl: string;
  workerSecret: string;
  workerId: string;
  hhBaseUrl: string;
  browserExecutablePath: string | undefined;
  headless: boolean;
  llmApiUrl: string;
  llmApiKey: string;
  llmModel: string;
  allowTemplateFallback: boolean;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  navigationTimeoutMs: number;
  actionTimeoutMs: number;
  actionDelayMs: number;
  llmTimeoutMs: number;
}

const SYSTEM_BROWSER_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
];

function findPlaywrightCachedChromium(): string | undefined {
  const cacheDir = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cacheDir)) return undefined;
  try {
    const dirs = readdirSync(cacheDir)
      .filter((name) => name.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const full = join(cacheDir, dir, rel);
        if (existsSync(full)) return full;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveBrowserExecutablePath(configured?: string): string | undefined {
  const explicit = configured?.trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`Configured HH_BROWSER_EXECUTABLE_PATH does not exist: ${explicit}`);
    }
    return explicit;
  }
  for (const candidate of SYSTEM_BROWSER_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return findPlaywrightCachedChromium();
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return fallback;
}

function parseIntBound(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function validateHttpOrigin(raw: string, envName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${envName}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${envName} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${envName} must not contain credentials`);
  }
  return parsed.origin;
}

export function loadHhWorkerConfig(env: NodeJS.ProcessEnv = process.env): HhWorkerConfig {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  const coreBaseUrl = validateHttpOrigin(env.CORE_BASE_URL?.trim() || 'http://127.0.0.1:8090', 'CORE_BASE_URL');
  const hhBaseUrl = validateHttpOrigin(env.HH_BASE_URL?.trim() || 'https://hh.ru', 'HH_BASE_URL');
  const workerSecret = env.HH_WORKER_SECRET?.trim() ?? '';
  const workerId = env.HH_WORKER_ID?.trim() || `hh-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId)) {
    throw new Error('Invalid HH_WORKER_ID');
  }

  const llmApiUrl = env.HH_LLM_API_URL?.trim() || 'https://openrouter.ai/api/v1/chat/completions';
  // Validate URL format without logging it
  void new URL(llmApiUrl);
  const llmApiKey = env.HH_LLM_API_KEY?.trim() || env.PROVIDER_OPENROUTER_KEY?.trim() || '';
  const llmModel = env.HH_LLM_MODEL?.trim() || 'openai/gpt-4o-mini';

  const allowTemplateFallback = env.HH_ALLOW_TEMPLATE_FALLBACK !== undefined
    ? parseBool(env.HH_ALLOW_TEMPLATE_FALLBACK, false)
    : nodeEnv === 'test';

  return {
    coreBaseUrl,
    workerSecret,
    workerId,
    hhBaseUrl,
    browserExecutablePath: resolveBrowserExecutablePath(env.HH_BROWSER_EXECUTABLE_PATH),
    headless: parseBool(env.HH_HEADLESS, true),
    llmApiUrl,
    llmApiKey,
    llmModel,
    allowTemplateFallback,
    pollIntervalMs: parseIntBound(env.HH_POLL_INTERVAL_MS, 3_000, 100, 120_000),
    heartbeatIntervalMs: parseIntBound(env.HH_HEARTBEAT_INTERVAL_MS, 20_000, 500, 60_000),
    navigationTimeoutMs: parseIntBound(env.HH_NAVIGATION_TIMEOUT_MS, 30_000, 1_000, 120_000),
    actionTimeoutMs: parseIntBound(env.HH_ACTION_TIMEOUT_MS, 15_000, 500, 60_000),
    actionDelayMs: parseIntBound(env.HH_ACTION_DELAY_MS, 1_200, 10, 30_000),
    llmTimeoutMs: parseIntBound(env.HH_LLM_TIMEOUT_MS, 25_000, 500, 120_000),
  };
}
