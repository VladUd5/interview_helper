import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import pino, { type Logger } from 'pino';

const DEFAULT_MAX_STREAMS_PER_KEY = 8;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_RELOAD_INTERVAL_MS = 2_000;
const DEFAULT_BUDGET_MINUTES = 120;
const DEFAULT_REALTIME_RATE_PER_SEC = 0.01;
const DEFAULT_MIN_REMAINING_RUB = 1;
const DEFAULT_REALTIME_RATE_MULTIPLIER = 5 / 3; // Realtime streaming costs 0.010 RUB/s vs 0.006 RUB/s batch rate in /view_account
const DEFAULT_BILLING_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const HARD_MIN_BILLING_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_BILLING_BASE_URL = 'https://api.nexara.ru';
const CALIBRATION_TIMEOUT_MS = 10_000;
const CALIBRATION_FAILURE_BACKOFF_MS = 15 * 60 * 1000;

const LOGIN_LINE_RE = /^(?:login|email)\s*[:=]\s*["']?(.+?)["']?$/i;
const PASSWORD_LINE_RE = /^(?:password|pass)\s*[:=]\s*["']?(.+?)["']?$/i;
const KEY_PREFIX_RE = /^(?:api_key|api|key)\s*[:=]\s*["']?([^\s"']+)["']?$/i;
const NEXARA_TOKEN_RE = /\bnx-[A-Za-z0-9_-]+/g;
const BILLING_REASON_RE = /(?:402|4402|insufficient_balance|payment_required|billing_exhausted)/i;

export interface ParsedNexaraKeyEntry {
  key: string;
  email?: string;
  password?: string;
}

export interface NexaraKeyLease {
  readonly key: string;
  readonly keyId: string;
  release(): void;
  recordUsage(ms: number): void;
  reportAuthOrBillingFailure(reason: string): void;
  reportRateLimitFailure(reason: string): void;
}

export interface NexaraKeySummaryItem {
  keyId: string;
  status: 'healthy' | 'cooldown' | 'dead';
  activated: boolean;
  activeStreams: number;
  remainingMinutes: number;
  usedMinutes: number;
  lastCalibratedAt?: number;
}

export interface NexaraKeyPoolSummary {
  totalKeys: number;
  activatedKeys: number;
  healthyKeys: number;
  deadKeys: number;
  reserveKeys: number;
  totalRemainingMinutes: number;
  activatedRemainingMinutes: number;
  keys: NexaraKeySummaryItem[];
}

export interface NexaraKeyPoolOptions {
  apiKey?: string;
  apiKeys?: readonly string[];
  keysFile?: string;
  maxStreamsPerKey?: number;
  cooldownMs?: number;
  reloadIntervalMs?: number;
  defaultBudgetMinutes?: number;
  realtimeRatePerSec?: number;
  minRemainingRub?: number;
  stateFile?: string;
  billingSyncEnabled?: boolean;
  billingSyncIntervalMs?: number;
  /** Test-only override for the minimum billing calibration interval. */
  minBillingSyncIntervalMs?: number;
  billingBaseUrl?: string;
  fetchImpl?: typeof fetch;
  log?: Logger;
  now?: () => number;
}

interface PersistedKeyState {
  activated: boolean;
  usedMs: number;
  remainingMs: number;
  lastCalibratedAt?: number;
  calibratedRatePerSec?: number;
  nextCalibrationAt?: number;
  lastUsedAt?: number;
  dead?: boolean;
  deadReason?: string;
}

interface PersistedPoolState {
  version: 1;
  updatedAt: number;
  keys: Record<string, PersistedKeyState>;
}

interface KeyEntry {
  readonly key: string;
  readonly keyId: string;
  email?: string;
  password?: string;
  activated: boolean;
  usedMs: number;
  remainingMs: number;
  lastCalibratedAt?: number;
  calibratedRatePerSec?: number;
  nextCalibrationAt?: number;
  lastUsedAt?: number;
  calibrating: boolean;
  activeStreams: number;
  status: 'healthy' | 'cooldown' | 'dead';
  deadReason?: string;
  cooldownUntil: number;
  removed: boolean;
}

/** Short non-reversible tag for logging without exposing any part of the secret. */
export function nexaraKeyId(key: string): string {
  return `key_${createHash('sha256').update(key).digest('hex').slice(0, 6)}`;
}

function roundMinutes1(ms: number): number {
  return Math.round((Math.max(0, ms) / 60_000) * 10) / 10;
}

function addUniqueEntry(
  out: ParsedNexaraKeyEntry[],
  seen: Map<string, ParsedNexaraKeyEntry>,
  candidate: string,
  email?: string,
  password?: string,
): void {
  const value = candidate.trim();
  if (!value) return;
  const existing = seen.get(value);
  if (existing) {
    if (!existing.email && email) existing.email = email;
    if (!existing.password && password) existing.password = password;
    return;
  }
  const entry: ParsedNexaraKeyEntry = {
    key: value,
    ...(email ? { email } : {}),
    ...(password ? { password } : {}),
  };
  seen.set(value, entry);
  out.push(entry);
}

function extractFromJsonItem(
  item: unknown,
  out: ParsedNexaraKeyEntry[],
  seen: Map<string, ParsedNexaraKeyEntry>,
): void {
  if (typeof item === 'string') {
    addUniqueEntry(out, seen, item);
    return;
  }
  if (!item || typeof item !== 'object') return;
  const record = item as Record<string, unknown>;
  const rawEmail = typeof record.email === 'string'
    ? record.email.trim()
    : typeof record.login === 'string'
      ? record.login.trim()
      : '';
  const rawPassword = typeof record.password === 'string'
    ? record.password.trim()
    : typeof record.pass === 'string'
      ? record.pass.trim()
      : '';
  const email = rawEmail || undefined;
  const password = rawPassword || undefined;

  if (Array.isArray(record.api_keys)) {
    for (const k of record.api_keys) {
      if (typeof k === 'string') addUniqueEntry(out, seen, k, email, password);
    }
  }
  if (typeof record.apiKey === 'string') addUniqueEntry(out, seen, record.apiKey, email, password);
  if (typeof record.api_key === 'string') addUniqueEntry(out, seen, record.api_key, email, password);
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parses Nexara API keys together with optional account credentials (`email`, `password`)
 * from multiple supported file formats while deduplicating and preserving first-seen order:
 * - `api_keys_nexara` (`login:<email>`, `password:<pass>`, `api:nx-...`; bare `nx-...` without credentials)
 * - `accounts.json` (JSON array of strings or objects with `email`, `password`, `api_keys` / `apiKey` / `api_key`)
 * - `accounts.csv` (header with `email`, `password`, `api_key`/`api_keys` or arbitrary lines containing `nx-...`)
 * - plain test files with one key per line (no whitespace or commas)
 */
export function parseNexaraKeyEntries(raw: string): ParsedNexaraKeyEntry[] {
  const out: ParsedNexaraKeyEntry[] = [];
  const seen = new Map<string, ParsedNexaraKeyEntry>();
  const trimmedWhole = raw.trim();
  if (!trimmedWhole) return out;

  if (trimmedWhole.startsWith('[') || trimmedWhole.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmedWhole);
      if (Array.isArray(parsed)) {
        for (const item of parsed) extractFromJsonItem(item, out, seen);
        return out;
      }
      if (parsed && typeof parsed === 'object') {
        extractFromJsonItem(parsed, out, seen);
        return out;
      }
    } catch {
      // Fall through to line-based parsing if not valid JSON.
    }
  }

  const lines = raw.split(/\r?\n/);

  // Detect structured CSV header (e.g. email,password,api_key or email,password,api_keys).
  let firstContentIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t && !t.startsWith('#')) {
      firstContentIdx = i;
      break;
    }
  }
  if (firstContentIdx >= 0 && lines[firstContentIdx]!.includes(',')) {
    const headerCells = parseCsvLine(lines[firstContentIdx]!).map((h) => h.toLowerCase());
    const emailIdx = headerCells.findIndex((h) => h === 'email' || h === 'login');
    const passIdx = headerCells.findIndex((h) => h === 'password' || h === 'pass');
    const keyIdx = headerCells.findIndex((h) => h === 'api_key' || h === 'api_keys' || h === 'apikey' || h === 'key');
    if (keyIdx >= 0) {
      for (let i = firstContentIdx + 1; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const cells = parseCsvLine(trimmed);
        const email = emailIdx >= 0 ? (cells[emailIdx]?.trim() || undefined) : undefined;
        const password = passIdx >= 0 ? (cells[passIdx]?.trim() || undefined) : undefined;
        const keyCell = cells[keyIdx]?.trim() || '';
        const tokens = keyCell.match(NEXARA_TOKEN_RE);
        if (tokens && tokens.length > 0) {
          for (const token of tokens) addUniqueEntry(out, seen, token, email, password);
        } else if (keyCell && !/[\s,]/.test(keyCell)) {
          addUniqueEntry(out, seen, keyCell, email, password);
        }
      }
      return out;
    }
  }

  let pendingEmail: string | undefined;
  let pendingPassword: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const loginMatch = trimmed.match(LOGIN_LINE_RE);
    if (loginMatch && loginMatch[1]) {
      pendingEmail = loginMatch[1].trim() || undefined;
      continue;
    }

    const passMatch = trimmed.match(PASSWORD_LINE_RE);
    if (passMatch && passMatch[1]) {
      pendingPassword = passMatch[1].trim() || undefined;
      continue;
    }

    const prefixed = trimmed.match(KEY_PREFIX_RE);
    if (prefixed && prefixed[1]) {
      addUniqueEntry(out, seen, prefixed[1], pendingEmail, pendingPassword);
      pendingEmail = undefined;
      pendingPassword = undefined;
      continue;
    }

    // Bare keys without api:/key: prefix do not bind pending credentials.
    pendingEmail = undefined;
    pendingPassword = undefined;

    const tokens = trimmed.match(NEXARA_TOKEN_RE);
    if (tokens && tokens.length > 0) {
      for (const token of tokens) addUniqueEntry(out, seen, token);
      continue;
    }

    if (!/[\s,]/.test(trimmed)) {
      addUniqueEntry(out, seen, trimmed);
    }
  }

  return out;
}

/**
 * Parses Nexara API keys from multiple supported file formats while deduplicating
 * and preserving first-seen order.
 */
export function parseNexaraKeysContent(raw: string): string[] {
  return parseNexaraKeyEntries(raw).map((e) => e.key);
}

export class NexaraKeyPool {
  private readonly keysFile: string | undefined;
  private readonly staticKeys: ParsedNexaraKeyEntry[];
  private readonly maxStreamsPerKey: number;
  private readonly cooldownMs: number;
  private readonly reloadIntervalMs: number;
  private readonly defaultBudgetMs: number;
  private readonly realtimeRatePerSec: number | undefined;
  private readonly minRemainingRub: number;
  private readonly minRemainingMs: number;
  private readonly stateFile: string | undefined;
  private readonly billingSyncEnabled: boolean;
  private readonly billingSyncIntervalMs: number;
  private readonly billingBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly lifecycle = new AbortController();

  private readonly entries = new Map<string, KeyEntry>();
  private readonly persistedByKeyId = new Map<string, PersistedKeyState>();
  private fileKeys: ParsedNexaraKeyEntry[] = [];
  private lastStatAt = 0;
  private lastFileSig: string | undefined;

  constructor(opts: NexaraKeyPoolOptions) {
    if (
      opts.maxStreamsPerKey !== undefined
      && (!Number.isSafeInteger(opts.maxStreamsPerKey) || opts.maxStreamsPerKey < 1 || opts.maxStreamsPerKey > 8)
    ) {
      throw new RangeError('maxStreamsPerKey must be an integer from 1 to 8');
    }
    const budgetMin = opts.defaultBudgetMinutes ?? DEFAULT_BUDGET_MINUTES;
    if (!Number.isFinite(budgetMin) || budgetMin <= 0) {
      throw new RangeError('defaultBudgetMinutes must be a positive number');
    }
    if (opts.realtimeRatePerSec !== undefined && (!Number.isFinite(opts.realtimeRatePerSec) || opts.realtimeRatePerSec <= 0)) {
      throw new RangeError('realtimeRatePerSec must be a positive number');
    }
    const minRub = opts.minRemainingRub ?? DEFAULT_MIN_REMAINING_RUB;
    if (!Number.isFinite(minRub) || minRub < 0) {
      throw new RangeError('minRemainingRub must be a non-negative number');
    }
    this.maxStreamsPerKey = opts.maxStreamsPerKey ?? DEFAULT_MAX_STREAMS_PER_KEY;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.reloadIntervalMs = opts.reloadIntervalMs ?? DEFAULT_RELOAD_INTERVAL_MS;
    this.defaultBudgetMs = Math.round(budgetMin * 60_000);
    this.realtimeRatePerSec = opts.realtimeRatePerSec;
    this.minRemainingRub = minRub;
    this.minRemainingMs = this.computeMinRemainingMs(this.realtimeRatePerSec ?? DEFAULT_REALTIME_RATE_PER_SEC);
    this.stateFile = opts.stateFile?.trim() || undefined;
    this.billingSyncEnabled = opts.billingSyncEnabled ?? false;
    const minInterval = opts.minBillingSyncIntervalMs ?? HARD_MIN_BILLING_SYNC_INTERVAL_MS;
    const requestedInterval = opts.billingSyncIntervalMs ?? DEFAULT_BILLING_SYNC_INTERVAL_MS;
    this.billingSyncIntervalMs = Math.max(minInterval, requestedInterval);
    this.billingBaseUrl = (opts.billingBaseUrl?.trim() || DEFAULT_BILLING_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log ?? pino({ level: 'silent' });
    this.now = opts.now ?? Date.now;
    this.keysFile = opts.keysFile?.trim() || undefined;

    const staticList: ParsedNexaraKeyEntry[] = [];
    const seen = new Map<string, ParsedNexaraKeyEntry>();
    if (opts.apiKeys) {
      for (const k of opts.apiKeys) addUniqueEntry(staticList, seen, k);
    }
    if (opts.apiKey) addUniqueEntry(staticList, seen, opts.apiKey);
    this.staticKeys = staticList;

    this.loadState();

    if (this.keysFile) {
      this.reloadFromFile(true);
    } else {
      this.syncEntries();
    }
  }

  shutdown(): void {
    this.lifecycle.abort();
  }

  hasKeys(): boolean {
    this.reloadFromFile(false);
    for (const entry of this.entries.values()) {
      if (!entry.removed) return true;
    }
    return false;
  }

  get capacity(): { active: number; max: number; available: number } {
    this.reloadFromFile(false);
    this.refreshCooldowns();
    let active = 0;
    let max = 0;
    let available = 0;
    let configuredCount = 0;
    for (const entry of this.entries.values()) {
      active += entry.activeStreams;
      if (!entry.removed) {
        configuredCount++;
        if (entry.status !== 'dead') {
          max += this.maxStreamsPerKey;
        }
        if (entry.status === 'healthy') {
          available += Math.max(0, this.maxStreamsPerKey - entry.activeStreams);
        }
      }
    }
    if (configuredCount === 0) {
      max = this.maxStreamsPerKey;
    }
    return { active, max, available };
  }

  canOpenLanes(count: number): boolean {
    if (!Number.isSafeInteger(count) || count < 0) return false;
    if (!this.hasKeys()) return true;
    return this.capacity.available >= count;
  }

  summary(): NexaraKeyPoolSummary {
    this.reloadFromFile(false);
    this.refreshCooldowns();
    let totalKeys = 0;
    let activatedKeys = 0;
    let healthyKeys = 0;
    let deadKeys = 0;
    let reserveKeys = 0;
    let totalRemainingMs = 0;
    let activatedRemainingMs = 0;
    const keys: NexaraKeySummaryItem[] = [];

    for (const entry of this.entries.values()) {
      if (entry.removed) continue;
      totalKeys++;
      const aliveRemaining = entry.status === 'dead' ? 0 : entry.remainingMs;
      totalRemainingMs += aliveRemaining;
      if (entry.activated) {
        activatedKeys++;
        activatedRemainingMs += aliveRemaining;
      } else if (entry.status !== 'dead') {
        reserveKeys++;
      }
      if (entry.status === 'healthy') healthyKeys++;
      if (entry.status === 'dead') deadKeys++;
      keys.push({
        keyId: entry.keyId,
        status: entry.status,
        activated: entry.activated,
        activeStreams: entry.activeStreams,
        remainingMinutes: roundMinutes1(entry.remainingMs),
        usedMinutes: roundMinutes1(entry.usedMs),
        ...(entry.lastCalibratedAt !== undefined ? { lastCalibratedAt: entry.lastCalibratedAt } : {}),
      });
    }

    return {
      totalKeys,
      activatedKeys,
      healthyKeys,
      deadKeys,
      reserveKeys,
      totalRemainingMinutes: roundMinutes1(totalRemainingMs),
      activatedRemainingMinutes: roundMinutes1(activatedRemainingMs),
      keys,
    };
  }

  acquire(excludeKeys?: ReadonlySet<string>): NexaraKeyLease | undefined {
    this.reloadFromFile(false);
    this.refreshCooldowns();

    let chosen = this.pickKey(excludeKeys);
    if (!chosen && this.keysFile) {
      this.reloadFromFile(true);
      this.refreshCooldowns();
      chosen = this.pickKey(excludeKeys);
    }
    if (!chosen) return undefined;

    if (!chosen.activated) {
      chosen.activated = true;
      this.saveState();
    }
    this.maybeCalibrateKey(chosen);

    chosen.activeStreams++;
    let released = false;
    const entry = chosen;
    return {
      key: entry.key,
      keyId: entry.keyId,
      release: () => {
        if (released) return;
        released = true;
        entry.activeStreams = Math.max(0, entry.activeStreams - 1);
        if (entry.removed && entry.activeStreams === 0) {
          this.entries.delete(entry.key);
        }
      },
      recordUsage: (ms: number) => {
        if (!Number.isFinite(ms) || ms <= 0) return;
        const delta = Math.round(ms);
        entry.usedMs += delta;
        entry.remainingMs = Math.max(0, entry.remainingMs - delta);
        entry.lastUsedAt = this.now();
        this.enforceMinBalance(entry);
        this.saveState();
        this.maybeCalibrateKey(entry);
      },
      reportAuthOrBillingFailure: (reason: string) => {
        entry.status = 'dead';
        entry.cooldownUntil = 0;
        entry.deadReason = reason;
        if (BILLING_REASON_RE.test(reason)) {
          entry.remainingMs = 0;
        }
        this.saveState();
        this.log.warn({ keyId: entry.keyId, reason }, 'nexara api key marked dead');
        this.reloadFromFile(true);
      },
      reportRateLimitFailure: (reason: string) => {
        if (entry.status === 'dead') return;
        entry.status = 'cooldown';
        entry.cooldownUntil = this.now() + this.cooldownMs;
        this.log.warn({ keyId: entry.keyId, reason, cooldownMs: this.cooldownMs }, 'nexara api key entered cooldown');
      },
    };
  }

  /**
   * Lazy activation picker:
   * 1. Prefer already-activated healthy keys (least activeStreams, then largest remainingMs).
   * 2. Only if no activated key is available, pick the first healthy reserve key.
   */
  private pickKey(excludeKeys?: ReadonlySet<string>): KeyEntry | undefined {
    let bestActivated: KeyEntry | undefined;
    for (const entry of this.entries.values()) {
      if (!entry.activated || entry.removed || entry.status !== 'healthy') continue;
      if (entry.activeStreams >= this.maxStreamsPerKey) continue;
      if (excludeKeys?.has(entry.key)) continue;
      if (
        !bestActivated
        || entry.activeStreams < bestActivated.activeStreams
        || (entry.activeStreams === bestActivated.activeStreams && entry.remainingMs > bestActivated.remainingMs)
      ) {
        bestActivated = entry;
      }
    }
    if (bestActivated) return bestActivated;

    for (const entry of this.entries.values()) {
      if (entry.activated || entry.removed || entry.status !== 'healthy') continue;
      if (entry.activeStreams >= this.maxStreamsPerKey) continue;
      if (excludeKeys?.has(entry.key)) continue;
      return entry;
    }
    return undefined;
  }

  private maybeCalibrateKey(entry: KeyEntry): void {
    if (!this.billingSyncEnabled) return;
    if (this.lifecycle.signal.aborted) return;
    if (!entry.activated || entry.removed || entry.status === 'dead') return;
    if (!entry.email || !entry.password) return;
    if (entry.calibrating) return;
    const current = this.now();
    if (entry.nextCalibrationAt !== undefined && current < entry.nextCalibrationAt) {
      return;
    }
    if (entry.lastCalibratedAt !== undefined && current - entry.lastCalibratedAt < this.billingSyncIntervalMs) {
      return;
    }

    entry.calibrating = true;
    const email = entry.email;
    const password = entry.password;
    const usedMsAtStart = entry.usedMs;

    void (async () => {
      try {
        const signal = AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(CALIBRATION_TIMEOUT_MS)]);
        const loginRes = await this.fetchImpl(`${this.billingBaseUrl}/auth/jwt/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ username: email, password }),
          signal,
        });
        if (!loginRes.ok) {
          throw new Error(`login HTTP ${loginRes.status}`);
        }
        const loginJson = await loginRes.json() as { access_token?: unknown };
        if (typeof loginJson?.access_token !== 'string' || !loginJson.access_token) {
          throw new Error('login response missing access_token');
        }

        const viewRes = await this.fetchImpl(`${this.billingBaseUrl}/view_account`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${loginJson.access_token}` },
          signal,
        });
        if (!viewRes.ok) {
          throw new Error(`view_account HTTP ${viewRes.status}`);
        }
        const account = await viewRes.json() as { credits?: unknown; rate?: unknown };
        const effectiveRate = this.realtimeRatePerSec
          ?? (typeof account?.rate === 'number' && Number.isFinite(account.rate) && account.rate > 0
            ? account.rate * DEFAULT_REALTIME_RATE_MULTIPLIER
            : 0);
        if (typeof account?.credits === 'number' && Number.isFinite(account.credits) && effectiveRate > 0) {
          const apiRemainingMs = Math.max(0, Math.round((account.credits / effectiveRate) * 1000));
          const spentDuringCalibration = Math.max(0, entry.usedMs - usedMsAtStart);
          entry.remainingMs = Math.max(0, apiRemainingMs - spentDuringCalibration);
          entry.lastCalibratedAt = this.now();
          entry.calibratedRatePerSec = effectiveRate;
          entry.nextCalibrationAt = undefined;
          this.enforceMinBalance(entry, effectiveRate);
          this.saveState();
        }
      } catch (error) {
        entry.nextCalibrationAt = this.now() + Math.min(this.billingSyncIntervalMs, CALIBRATION_FAILURE_BACKOFF_MS);
        if (!this.lifecycle.signal.aborted) {
          this.log.warn(
            { keyId: entry.keyId, err: error instanceof Error ? error.message : String(error) },
            'nexara billing calibration failed',
          );
        }
      } finally {
        entry.calibrating = false;
      }
    })();
  }

  private loadState(): void {
    if (!this.stateFile) return;
    if (!fs.existsSync(this.stateFile)) return;
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedPoolState>;
      if (!parsed || typeof parsed !== 'object' || !parsed.keys || typeof parsed.keys !== 'object') return;
      for (const [keyId, st] of Object.entries(parsed.keys)) {
        if (!st || typeof st !== 'object') continue;
        if (typeof st.usedMs !== 'number' || !Number.isFinite(st.usedMs)) continue;
        if (typeof st.remainingMs !== 'number' || !Number.isFinite(st.remainingMs)) continue;
        this.persistedByKeyId.set(keyId, {
          activated: Boolean(st.activated),
          usedMs: Math.max(0, st.usedMs),
          remainingMs: Math.max(0, st.remainingMs),
          ...(typeof st.lastCalibratedAt === 'number' && Number.isFinite(st.lastCalibratedAt) ? { lastCalibratedAt: st.lastCalibratedAt } : {}),
          ...(typeof st.lastUsedAt === 'number' && Number.isFinite(st.lastUsedAt) ? { lastUsedAt: st.lastUsedAt } : {}),
          ...(st.dead ? { dead: true } : {}),
          ...(typeof st.deadReason === 'string' ? { deadReason: st.deadReason } : {}),
        });
      }
    } catch (error) {
      this.log.warn(
        { stateFile: this.stateFile, err: error instanceof Error ? error.message : String(error) },
        'failed to load nexara key pool state',
      );
    }
  }

  private saveState(): void {
    if (!this.stateFile) return;
    try {
      const keysRecord: Record<string, PersistedKeyState> = {};
      for (const [keyId, prev] of this.persistedByKeyId) {
        keysRecord[keyId] = prev;
      }
      for (const entry of this.entries.values()) {
        const snapshot: PersistedKeyState = {
          activated: entry.activated,
          usedMs: entry.usedMs,
          remainingMs: entry.remainingMs,
          ...(entry.lastCalibratedAt !== undefined ? { lastCalibratedAt: entry.lastCalibratedAt } : {}),
          ...(entry.lastUsedAt !== undefined ? { lastUsedAt: entry.lastUsedAt } : {}),
          ...(entry.status === 'dead' ? { dead: true } : {}),
          ...(entry.deadReason !== undefined ? { deadReason: entry.deadReason } : {}),
        };
        this.persistedByKeyId.set(entry.keyId, snapshot);
        keysRecord[entry.keyId] = snapshot;
      }
      const payload: PersistedPoolState = {
        version: 1,
        updatedAt: this.now(),
        keys: keysRecord,
      };
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (error) {
      this.log.warn(
        { stateFile: this.stateFile, err: error instanceof Error ? error.message : String(error) },
        'failed to persist nexara key pool state',
      );
    }
  }

  private refreshCooldowns(): void {
    const current = this.now();
    for (const entry of this.entries.values()) {
      if (entry.status === 'cooldown' && current >= entry.cooldownUntil) {
        entry.status = 'healthy';
        entry.cooldownUntil = 0;
      }
    }
  }

  private reloadFromFile(force: boolean): void {
    if (!this.keysFile) return;
    const current = this.now();
    if (!force && this.lastStatAt > 0 && current - this.lastStatAt < this.reloadIntervalMs) {
      return;
    }
    this.lastStatAt = current;
    try {
      const stat = fs.statSync(this.keysFile);
      const sig = `${stat.mtimeMs}:${stat.size}`;
      if (sig === this.lastFileSig) return;
      const content = fs.readFileSync(this.keysFile, 'utf8');
      this.fileKeys = parseNexaraKeyEntries(content);
      this.lastFileSig = sig;
      this.syncEntries();
    } catch (error) {
      this.log.warn(
        { keysFile: this.keysFile, err: error instanceof Error ? error.message : String(error) },
        'failed to reload nexara keys file',
      );
      if (this.entries.size === 0 && this.staticKeys.length > 0) {
        this.syncEntries();
      }
    }
  }

  private syncEntries(): void {
    const combined: ParsedNexaraKeyEntry[] = [];
    const seen = new Map<string, ParsedNexaraKeyEntry>();
    for (const item of this.fileKeys) addUniqueEntry(combined, seen, item.key, item.email, item.password);
    for (const item of this.staticKeys) addUniqueEntry(combined, seen, item.key, item.email, item.password);

    const desired = new Set(combined.map((e) => e.key));
    const nextMap = new Map<string, KeyEntry>();

    let stateChanged = false;
    for (const item of combined) {
      const existing = this.entries.get(item.key);
      if (existing) {
        if (item.email) existing.email = item.email;
        if (item.password) existing.password = item.password;
        if (existing.removed) {
          existing.removed = false;
          existing.status = 'healthy';
          existing.deadReason = undefined;
          existing.cooldownUntil = 0;
        }
        if (existing.activated && this.enforceMinBalance(existing)) {
          stateChanged = true;
        }
        nextMap.set(item.key, existing);
      } else {
        const keyId = nexaraKeyId(item.key);
        const persisted = this.persistedByKeyId.get(keyId);
        const entry: KeyEntry = {
          key: item.key,
          keyId,
          ...(item.email ? { email: item.email } : {}),
          ...(item.password ? { password: item.password } : {}),
          activated: persisted?.activated ?? false,
          usedMs: persisted?.usedMs ?? 0,
          remainingMs: persisted?.remainingMs ?? this.defaultBudgetMs,
          ...(persisted?.lastCalibratedAt !== undefined ? { lastCalibratedAt: persisted.lastCalibratedAt } : {}),
          ...(persisted?.lastUsedAt !== undefined ? { lastUsedAt: persisted.lastUsedAt } : {}),
          calibrating: false,
          activeStreams: 0,
          status: persisted?.dead ? 'dead' : 'healthy',
          ...(persisted?.deadReason !== undefined ? { deadReason: persisted.deadReason } : {}),
          cooldownUntil: 0,
          removed: false,
        };
        if (entry.activated && this.enforceMinBalance(entry)) {
          stateChanged = true;
        }
        nextMap.set(item.key, entry);
      }
    }

    for (const [key, entry] of this.entries) {
      if (!desired.has(key)) {
        entry.removed = true;
        if (entry.activeStreams > 0) {
          nextMap.set(key, entry);
        }
      }
    }

    this.entries.clear();
    for (const [key, entry] of nextMap) {
      this.entries.set(key, entry);
    }
    if (stateChanged) {
      this.saveState();
    }
  }

  private computeMinRemainingMs(effectiveRatePerSec: number): number {
    if (this.minRemainingRub <= 0) return 0;
    return Math.round((this.minRemainingRub / effectiveRatePerSec) * 1000);
  }

  private enforceMinBalance(entry: KeyEntry, effectiveRatePerSec?: number): boolean {
    if (entry.status === 'dead') return false;
    const rate = effectiveRatePerSec ?? entry.calibratedRatePerSec;
    const thresholdMs = rate !== undefined && Number.isFinite(rate) && rate > 0
      ? this.computeMinRemainingMs(rate)
      : this.minRemainingMs;
    if ((this.minRemainingRub > 0 && entry.remainingMs < thresholdMs) || entry.remainingMs === 0) {
      entry.status = 'dead';
      entry.cooldownUntil = 0;
      entry.deadReason = entry.remainingMs === 0 ? 'insufficient_balance' : 'below_min_balance';
      this.log.warn(
        { keyId: entry.keyId, reason: entry.deadReason, remainingMs: entry.remainingMs, minRemainingMs: thresholdMs },
        'nexara api key marked dead due to low balance',
      );
      return true;
    }
    return false;
  }
}
