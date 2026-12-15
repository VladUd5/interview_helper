import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface EngineConfig {
  pauseMs: number; utteranceEndMs: number; watchdogMs: number; confirmTimerMs: number;
  announceTtlMs: number; readerGraceMs: number; earlyStart: boolean;
  classifierEnabled: boolean; classifierTimeoutMs: number; raceOnDeadline: boolean;
  transcriptChars: number; qaPairs: number; qaAnswerChars: number; shortMaxTokens: number;
  audioBufferMs: number; maxChunkBytes: number; maxImageBytes: number; maxImages: number;
  maxMeetings: number; asksPerMinute: number; maxMeetingMs: number; noStreamCloseMs: number;
  aliveMs: number; outboxFlushMs: number; outboxBatch: number; outboxMax: number;
  probeIntervalMs: number; showTracker: boolean;
  documentSearchMs: number;
  llmBudget?: { softMs: number; hardMs: number };
  llmBreaker?: { failureThreshold: number; cooldownMs: number };
  desktopDocumentChars: number;
}

const num = (env: NodeJS.ProcessEnv, name: string, def: number): number => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const v = Number(raw);
  return Number.isFinite(v) ? v : def;
};
const flag = (env: NodeJS.ProcessEnv, name: string, def: boolean): boolean => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase());
};

export function loadEngineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const useBudget = env.SPEECH_PROVIDER?.trim() === 'nexara' || Boolean(env.LLM_FIRST_TOKEN_HARD_MS);
  const hardMs = Math.max(250, Math.min(60_000, num(env, 'LLM_FIRST_TOKEN_HARD_MS', 5000)));
  return {
    ...(useBudget ? { llmBudget: { hardMs, softMs: Math.min(hardMs, Math.max(100, num(env, 'LLM_FIRST_TOKEN_SOFT_MS', 1500))) } } : {}),
    llmBreaker: {
      failureThreshold: Math.max(1, Math.min(20, Math.floor(num(env, 'LLM_BREAKER_FAILURE_THRESHOLD', 3)))),
      cooldownMs: Math.max(1_000, Math.min(300_000, Math.floor(num(env, 'LLM_BREAKER_COOLDOWN_MS', 30_000)))),
    },
    pauseMs: num(env, 'PAUSE_MS', 200),
    utteranceEndMs: num(env, 'UTTERANCE_END_MS', 1000),
    watchdogMs: num(env, 'WATCHDOG_MS', 2000),
    confirmTimerMs: num(env, 'CONFIRM_TIMER_MS', 1000),
    announceTtlMs: num(env, 'ANNOUNCE_TTL_MS', 5000),
    readerGraceMs: num(env, 'READER_GRACE_MS', 1000),
    earlyStart: flag(env, 'EARLY_START', true),
    classifierEnabled: flag(env, 'CLASSIFIER', true),
    classifierTimeoutMs: num(env, 'CLASSIFIER_TIMEOUT_MS', 400),
    raceOnDeadline: flag(env, 'RACE_ON_DEADLINE', true),
    transcriptChars: num(env, 'TRANSCRIPT_CHARS', 6000),
    qaPairs: num(env, 'QA_PAIRS', 2),
    qaAnswerChars: num(env, 'QA_ANSWER_CHARS', 600),
    shortMaxTokens: num(env, 'SHORT_MAX_TOKENS', 120),
    audioBufferMs: num(env, 'AUDIO_BUFFER_MS', 5000),
    maxChunkBytes: 1_048_576,
    maxImageBytes: 10_485_760,
    maxImages: 5,
    maxMeetings: num(env, 'MAX_MEETINGS', 40),
    asksPerMinute: num(env, 'ASKS_PER_MINUTE', 30),
    maxMeetingMs: num(env, 'MAX_MEETING_MS', 14_400_000),
    noStreamCloseMs: num(env, 'NO_STREAM_CLOSE_MS', 600_000),
    aliveMs: 60_000,
    outboxFlushMs: 1000,
    outboxBatch: 50,
    outboxMax: num(env, 'OUTBOX_MAX', 10_000),
    probeIntervalMs: num(env, 'PROBE_INTERVAL_MS', 1_800_000),
    showTracker: flag(env, 'SHOW_TRACKER', true),
    documentSearchMs: Math.max(1, Math.min(150, num(env, 'DOCUMENT_SEARCH_MS', 80))),
    desktopDocumentChars: Math.max(0, Math.min(9600, num(env, 'DESKTOP_DOCUMENT_CHARS', 4800))),
  };
}

export interface NodeConfig {
  engine: EngineConfig;
  grpcPort: number;
  httpPort: number;
  logLevel: string;
  quickActionsFile: string;
}

/** Repository root: the nearest parent directory holding proto/interview.proto. */
export function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'proto', 'interview.proto'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
  return {
    engine: loadEngineConfig(env),
    grpcPort: num(env, 'GRPC_PORT', 50051),
    httpPort: num(env, 'HTTP_PORT', 8080),
    logLevel: env.LOG_LEVEL?.trim() || 'info',
    quickActionsFile: path.resolve(repoRoot(), env.QUICK_ACTIONS_FILE?.trim() || 'config/quick-actions.yaml'),
  };
}

export function accessMode(env: NodeJS.ProcessEnv): 'beta' | 'commercial' {
  const mode = env.ACCESS_MODE?.trim() || 'beta';
  if (mode !== 'beta' && mode !== 'commercial') throw new Error('Invalid ACCESS_MODE');
  return mode;
}

/** One-line reason why the node must not start with this core setting, or undefined when it may. */
export function coreStartupError(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.CORE_URL ?? '';
  if (accessMode(env) === 'commercial' && !/^https?:\/\//.test(url)) {
    return 'Commercial Node requires an HTTP Core';
  }
  return /^https?:\/\//.test(url) && !env.NODE_SECRET
    ? 'NODE_SECRET не задан. Он нужен при CORE_URL=http, иначе ядро отклонит все запросы узла'
    : undefined;
}
