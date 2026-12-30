import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { Db } from '../db.js';
import { stripNul } from '../nul.js';
import {
  decryptHhStorageState,
  encryptHhStorageState,
  validateHhStorageState,
  type HhStorageState,
} from './crypto.js';

export class HhAutomationError extends Error {
  constructor(
    public readonly code: 'conflict' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'HhAutomationError';
  }
}

export type HhSessionStatus = 'active' | 'needs_user_action' | 'paused' | 'invalid';
export type HhPauseReason = 'captcha_required' | 'login_required' | 'two_factor_required' | 'user_paused';
export type HhJobType = 'resume_sync' | 'vacancy_apply' | 'chat_reply' | 'full_cycle';
export type HhJobStatus = 'queued' | 'running' | 'needs_user_action' | 'completed' | 'failed' | 'cancelled';
export type HhActionKind =
  | 'resume_create'
  | 'resume_update'
  | 'resume_sync'
  | 'vacancy_apply'
  | 'chat_reply'
  | 'pause_user_action';
export type HhActionStatus = 'completed' | 'skipped' | 'blocked' | 'failed';

export const DEFAULT_DAILY_APPLY_LIMIT = 20;
export const DEFAULT_DAILY_CHAT_REPLY_LIMIT = 30;
export const DEFAULT_DAILY_RESUME_LIMIT = 3;
export const HH_JOB_LEASE_MS = 90_000;
export const HH_MAX_JOB_ATTEMPTS = 3;
export const HH_AUTOPILOT_INTERVAL_MS = 30 * 60_000;

export interface HhSessionMetaDto {
  id: string;
  domain: string;
  cookieCount: number;
  status: HhSessionStatus;
  pauseReason: HhPauseReason | null;
  pauseMessage: string | null;
  updatedAt: string;
}

export interface HhAutopilotSettingsDto {
  autopilotEnabled: boolean;
  targetRole: string;
  searchQuery: string;
  desiredSalary: number | null;
  profileText: string;
  excludedTerms: string[];
  dailyApplyLimit: number;
  dailyChatReplyLimit: number;
  dailyResumeLimit: number;
  updatedAt: string | null;
}

export interface HhDailyCountersDto {
  dayUtc: string;
  resumesUsed: number;
  resumesLimit: number;
  appliesUsed: number;
  appliesLimit: number;
  chatRepliesUsed: number;
  chatRepliesLimit: number;
}

export interface HhJobDto {
  id: string;
  jobType: HhJobType;
  status: HhJobStatus;
  pauseReason: HhPauseReason | null;
  pauseMessage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  resumesSynced: number;
  vacanciesApplied: number;
  chatsReplied: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface HhActionLogDto {
  id: string;
  jobId: string | null;
  actionKind: HhActionKind;
  status: HhActionStatus;
  resumeId: string | null;
  vacancyId: string | null;
  negotiationId: string | null;
  targetTitle: string | null;
  companyName: string | null;
  targetUrl: string | null;
  summary: string | null;
  createdAt: string;
}

export interface HhCabinetStateDto {
  configured: boolean;
  encryptionConfigured: boolean;
  workerConfigured: boolean;
  session: HhSessionMetaDto | null;
  settings: HhAutopilotSettingsDto;
  dailyCounters: HhDailyCountersDto;
  activeJob: HhJobDto | null;
  recentJobs: HhJobDto[];
  actions: HhActionLogDto[];
}

export interface ClaimedHhJobPayload {
  id: string;
  leaseToken: string;
  userId: string;
  jobType: HhJobType;
  storageState: HhStorageState;
  settings: HhAutopilotSettingsDto;
  budgets: {
    remainingResumes: number;
    remainingApplies: number;
    remainingChatReplies: number;
  };
  appliedVacancyIds: string[];
  repliedChatKeys: string[];
}

function utcDayString(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function cleanText(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const trimmed = stripNul(value).trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function defaultSettings(): HhAutopilotSettingsDto {
  return {
    autopilotEnabled: false,
    targetRole: '',
    searchQuery: '',
    desiredSalary: null,
    profileText: '',
    excludedTerms: [],
    dailyApplyLimit: DEFAULT_DAILY_APPLY_LIMIT,
    dailyChatReplyLimit: DEFAULT_DAILY_CHAT_REPLY_LIMIT,
    dailyResumeLimit: DEFAULT_DAILY_RESUME_LIMIT,
    updatedAt: null,
  };
}

interface SessionRow {
  id: string;
  domain: string;
  cookie_count: number;
  status: HhSessionStatus;
  pause_reason: HhPauseReason | null;
  pause_message: string | null;
  updated_at: Date;
}

interface SettingsRow {
  autopilot_enabled: boolean;
  target_role: string;
  search_query: string;
  desired_salary: number | null;
  profile_text: string;
  excluded_terms: string[];
  daily_apply_limit: number;
  daily_chat_reply_limit: number;
  daily_resume_limit: number;
  updated_at: Date;
}

interface JobRow {
  id: string;
  job_type: HhJobType;
  status: HhJobStatus;
  pause_reason: HhPauseReason | null;
  pause_message: string | null;
  error_code: string | null;
  error_message: string | null;
  resumes_synced: number;
  vacancies_applied: number;
  chats_replied: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;
}

interface ActionRow {
  id: string;
  job_id: string | null;
  action_kind: HhActionKind;
  status: HhActionStatus;
  resume_id: string | null;
  vacancy_id: string | null;
  negotiation_id: string | null;
  target_title: string | null;
  company_name: string | null;
  target_url: string | null;
  summary: string | null;
  created_at: Date;
}

function mapSessionMeta(row: SessionRow): HhSessionMetaDto {
  return {
    id: row.id,
    domain: row.domain,
    cookieCount: row.cookie_count,
    status: row.status,
    pauseReason: row.pause_reason,
    pauseMessage: row.pause_message,
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapSettings(row: SettingsRow | undefined): HhAutopilotSettingsDto {
  if (!row) return defaultSettings();
  return {
    autopilotEnabled: row.autopilot_enabled,
    targetRole: row.target_role,
    searchQuery: row.search_query,
    desiredSalary: row.desired_salary,
    profileText: row.profile_text,
    excludedTerms: row.excluded_terms ?? [],
    dailyApplyLimit: row.daily_apply_limit,
    dailyChatReplyLimit: row.daily_chat_reply_limit,
    dailyResumeLimit: row.daily_resume_limit,
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapJob(row: JobRow): HhJobDto {
  return {
    id: row.id,
    jobType: row.job_type,
    status: row.status,
    pauseReason: row.pause_reason,
    pauseMessage: row.pause_message,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    resumesSynced: row.resumes_synced,
    vacanciesApplied: row.vacancies_applied,
    chatsReplied: row.chats_replied,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapAction(row: ActionRow): HhActionLogDto {
  return {
    id: row.id,
    jobId: row.job_id,
    actionKind: row.action_kind,
    status: row.status,
    resumeId: row.resume_id,
    vacancyId: row.vacancy_id,
    negotiationId: row.negotiation_id,
    targetTitle: row.target_title,
    companyName: row.company_name,
    targetUrl: row.target_url,
    summary: row.summary,
    createdAt: row.created_at.toISOString(),
  };
}

export async function getHhCabinetState(
  db: Db,
  userId: string,
  opts: { encryptionConfigured: boolean; workerConfigured: boolean; now?: Date },
): Promise<HhCabinetStateDto> {
  const now = opts.now ?? new Date();
  const dayUtc = utcDayString(now);

  const [sessionRes, settingsRes, counterRes, jobsRes, actionsRes] = await Promise.all([
    db.query<SessionRow>(
      `select id, domain, cookie_count, status, pause_reason, pause_message, updated_at
       from hh_sessions where user_id = $1`,
      [userId],
    ),
    db.query<SettingsRow>(
      `select autopilot_enabled, target_role, search_query, desired_salary, profile_text,
              excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at
       from hh_autopilot_settings where user_id = $1`,
      [userId],
    ),
    db.query<{ resumes_count: number; applies_count: number; chat_replies_count: number }>(
      `select resumes_count, applies_count, chat_replies_count
       from hh_daily_counters where user_id = $1 and day_utc = $2::date`,
      [userId, dayUtc],
    ),
    db.query<JobRow>(
      `select id, job_type, status, pause_reason, pause_message, error_code, error_message,
              resumes_synced, vacancies_applied, chats_replied, created_at, started_at, finished_at, updated_at
       from hh_jobs where user_id = $1
       order by created_at desc, id desc limit 10`,
      [userId],
    ),
    db.query<ActionRow>(
      `select id, job_id, action_kind, status, resume_id, vacancy_id, negotiation_id,
              target_title, company_name, target_url, summary, created_at
       from hh_actions_log where user_id = $1
       order by created_at desc, id desc limit 50`,
      [userId],
    ),
  ]);

  const settings = mapSettings(settingsRes.rows[0]);
  const counters = counterRes.rows[0];
  const recentJobs = jobsRes.rows.map(mapJob);
  const activeJob = recentJobs.find((j) =>
    j.status === 'running' || j.status === 'queued' || j.status === 'needs_user_action',
  ) ?? recentJobs[0] ?? null;

  return {
    configured: opts.encryptionConfigured && opts.workerConfigured,
    encryptionConfigured: opts.encryptionConfigured,
    workerConfigured: opts.workerConfigured,
    session: sessionRes.rows[0] ? mapSessionMeta(sessionRes.rows[0]) : null,
    settings,
    dailyCounters: {
      dayUtc,
      resumesUsed: counters?.resumes_count ?? 0,
      resumesLimit: settings.dailyResumeLimit,
      appliesUsed: counters?.applies_count ?? 0,
      appliesLimit: settings.dailyApplyLimit,
      chatRepliesUsed: counters?.chat_replies_count ?? 0,
      chatRepliesLimit: settings.dailyChatReplyLimit,
    },
    activeJob,
    recentJobs,
    actions: actionsRes.rows.map(mapAction),
  };
}

export async function saveHhSession(
  db: Db,
  userId: string,
  rawStorageState: unknown,
  encryptionKey: Buffer | null,
  opts?: { allowLoopback?: boolean; now?: Date },
): Promise<HhSessionMetaDto> {
  if (!encryptionKey) {
    throw new HhAutomationError('unavailable', 'Шифрование сессий hh.ru не настроено на сервере');
  }
  const now = opts?.now ?? new Date();
  const validated = validateHhStorageState(rawStorageState, { allowLoopback: opts?.allowLoopback });
  const sessionId = randomUUID();
  const encrypted = encryptHhStorageState(validated.state, encryptionKey, { userId, sessionId });

  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [saved] } = await client.query<SessionRow>(
      `insert into hh_sessions (
         id, user_id, storage_state_enc, iv, auth_tag, domain, cookie_count,
         status, pause_reason, pause_message, created_at, updated_at
       )
       values ($1, $2, $3, $4, $5, $6, $7, 'active', null, null, $8, $8)
       on conflict (user_id) do update set
         id = excluded.id,
         storage_state_enc = excluded.storage_state_enc,
         iv = excluded.iv,
         auth_tag = excluded.auth_tag,
         domain = excluded.domain,
         cookie_count = excluded.cookie_count,
         status = 'active',
         pause_reason = null,
         pause_message = null,
         updated_at = excluded.updated_at
       returning id, domain, cookie_count, status, pause_reason, pause_message, updated_at`,
      [
        sessionId,
        userId,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.authTag,
        validated.domain,
        validated.cookieCount,
        now,
      ],
    );
    await client.query(
      `update hh_jobs
       set status = 'cancelled', lease_token = null, lease_until = null, finished_at = $2, updated_at = $2
       where user_id = $1 and status = 'needs_user_action'`,
      [userId, now],
    );
    await client.query('commit');
    return mapSessionMeta(saved!);
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function deleteHhSession(db: Db, userId: string, now = new Date()): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query('delete from hh_sessions where user_id = $1', [userId]);
    await client.query(
      'update hh_autopilot_settings set autopilot_enabled = false, updated_at = $2 where user_id = $1',
      [userId, now],
    );
    await client.query(
      `update hh_jobs
       set status = 'cancelled', lease_token = null, lease_until = null, finished_at = $2, updated_at = $2
       where user_id = $1 and status in ('queued', 'running', 'needs_user_action')`,
      [userId, now],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface SaveHhAutopilotSettingsInput {
  autopilotEnabled: boolean;
  targetRole: string;
  searchQuery: string;
  desiredSalary: number | null;
  profileText: string;
  excludedTerms: string[];
  dailyApplyLimit: number;
  dailyChatReplyLimit: number;
  dailyResumeLimit: number;
}

export async function saveHhAutopilotSettings(
  db: Db,
  userId: string,
  input: SaveHhAutopilotSettingsInput,
  now = new Date(),
): Promise<HhAutopilotSettingsDto> {
  const targetRole = stripNul(input.targetRole).trim().slice(0, 200);
  const searchQuery = stripNul(input.searchQuery).trim().slice(0, 300);
  const profileText = stripNul(input.profileText).trim().slice(0, 20_000);
  const seen = new Set<string>();
  const excludedTerms: string[] = [];
  for (const term of input.excludedTerms) {
    const cleaned = stripNul(term).trim().slice(0, 120);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      excludedTerms.push(cleaned);
    }
    if (excludedTerms.length >= 50) break;
  }

  const { rows: [saved] } = await db.query<SettingsRow>(
    `insert into hh_autopilot_settings (
       user_id, autopilot_enabled, target_role, search_query, desired_salary, profile_text,
       excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at
     )
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (user_id) do update set
       autopilot_enabled = excluded.autopilot_enabled,
       target_role = excluded.target_role,
       search_query = excluded.search_query,
       desired_salary = excluded.desired_salary,
       profile_text = excluded.profile_text,
       excluded_terms = excluded.excluded_terms,
       daily_apply_limit = excluded.daily_apply_limit,
       daily_chat_reply_limit = excluded.daily_chat_reply_limit,
       daily_resume_limit = excluded.daily_resume_limit,
       updated_at = excluded.updated_at
     returning autopilot_enabled, target_role, search_query, desired_salary, profile_text,
               excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at`,
    [
      userId,
      input.autopilotEnabled,
      targetRole,
      searchQuery,
      input.desiredSalary,
      profileText,
      excludedTerms,
      input.dailyApplyLimit,
      input.dailyChatReplyLimit,
      input.dailyResumeLimit,
      now,
    ],
  );
  return mapSettings(saved);
}

export async function enqueueHhJob(
  db: Db,
  userId: string,
  jobType: HhJobType,
  opts: { encryptionConfigured: boolean; now?: Date },
): Promise<HhJobDto> {
  if (!opts.encryptionConfigured) {
    throw new HhAutomationError('unavailable', 'Автоматизация hh.ru не настроена на сервере');
  }
  const now = opts.now ?? new Date();
  const dayUtc = utcDayString(now);

  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [session] } = await client.query<SessionRow>(
      `select id, domain, cookie_count, status, pause_reason, pause_message, updated_at
       from hh_sessions where user_id = $1 for update`,
      [userId],
    );
    if (!session) {
      throw new CoreError('invalid', 'Сначала загрузите storageState сессии hh.ru');
    }
    if (session.status === 'needs_user_action') {
      throw new HhAutomationError(
        'conflict',
        'Сессия hh.ru ожидает ручного действия (CAPTCHA или вход). Пройдите проверку, обновите storageState и нажмите «Продолжить».',
      );
    }
    if (session.status === 'invalid') {
      throw new CoreError('invalid', 'Сессия hh.ru недействительна. Загрузите свежий storageState.json.');
    }
    if (session.status === 'paused') {
      await client.query(
        `update hh_sessions set status = 'active', pause_reason = null, pause_message = null, updated_at = $2 where user_id = $1`,
        [userId, now],
      );
    }

    const { rows: [existing] } = await client.query<JobRow>(
      `select id, job_type, status, pause_reason, pause_message, error_code, error_message,
              resumes_synced, vacancies_applied, chats_replied, created_at, started_at, finished_at, updated_at
       from hh_jobs where user_id = $1 and status in ('queued', 'running') limit 1`,
      [userId],
    );
    if (existing) {
      throw new HhAutomationError('conflict', 'Задача автоматизации hh.ru уже выполняется или стоит в очереди');
    }

    const { rows: [settingsRow] } = await client.query<SettingsRow>(
      `select autopilot_enabled, target_role, search_query, desired_salary, profile_text,
              excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at
       from hh_autopilot_settings where user_id = $1`,
      [userId],
    );
    const settings = mapSettings(settingsRow);
    const { rows: [counters] } = await client.query<{
      resumes_count: number;
      applies_count: number;
      chat_replies_count: number;
    }>(
      `select resumes_count, applies_count, chat_replies_count
       from hh_daily_counters where user_id = $1 and day_utc = $2::date`,
      [userId, dayUtc],
    );

    const remResumes = Math.max(0, settings.dailyResumeLimit - (counters?.resumes_count ?? 0));
    const remApplies = Math.max(0, settings.dailyApplyLimit - (counters?.applies_count ?? 0));
    const remChats = Math.max(0, settings.dailyChatReplyLimit - (counters?.chat_replies_count ?? 0));

    if (jobType === 'resume_sync' && remResumes <= 0) {
      throw new HhAutomationError('conflict', 'Дневной лимит обновлений резюме исчерпан');
    }
    if (jobType === 'vacancy_apply' && remApplies <= 0) {
      throw new HhAutomationError('conflict', 'Дневной лимит откликов на вакансии исчерпан');
    }
    if (jobType === 'chat_reply' && remChats <= 0) {
      throw new HhAutomationError('conflict', 'Дневной лимит ответов в чатах исчерпан');
    }
    if (jobType === 'full_cycle' && remResumes <= 0 && remApplies <= 0 && remChats <= 0) {
      throw new HhAutomationError('conflict', 'Все дневные лимиты автопилота на сегодня исчерпаны');
    }

    // Resolve any stale needs_user_action job rows before queueing fresh run
    await client.query(
      `update hh_jobs set status = 'cancelled', finished_at = $2, updated_at = $2
       where user_id = $1 and status = 'needs_user_action'`,
      [userId, now],
    );

    const jobId = randomUUID();
    const { rows: [created] } = await client.query<JobRow>(
      `insert into hh_jobs (id, user_id, job_type, status, created_at, updated_at)
       values ($1, $2, $3, 'queued', $4, $4)
       on conflict (user_id) where status in ('queued', 'running') do nothing
       returning id, job_type, status, pause_reason, pause_message, error_code, error_message,
                 resumes_synced, vacancies_applied, chats_replied, created_at, started_at, finished_at, updated_at`,
      [jobId, userId, jobType, now],
    );
    if (!created) {
      throw new HhAutomationError('conflict', 'Задача автоматизации hh.ru уже выполняется или стоит в очереди');
    }
    await client.query('commit');
    return mapJob(created);
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function stopHhAutopilot(db: Db, userId: string, now = new Date()): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query(
      `update hh_autopilot_settings set autopilot_enabled = false, updated_at = $2 where user_id = $1`,
      [userId, now],
    );
    await client.query(
      `update hh_sessions
       set status = case when status = 'active' then 'paused' else status end,
           pause_reason = case when status = 'active' then 'user_paused' else pause_reason end,
           pause_message = case when status = 'active' then 'Остановлено пользователем' else pause_message end,
           updated_at = $2
       where user_id = $1`,
      [userId, now],
    );
    await client.query(
      `update hh_jobs
       set status = 'cancelled', lease_token = null, lease_until = null, finished_at = $2, updated_at = $2
       where user_id = $1 and status in ('queued', 'running', 'needs_user_action')`,
      [userId, now],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function resumeHhAfterUserAction(
  db: Db,
  userId: string,
  opts: { encryptionConfigured: boolean; now?: Date },
): Promise<HhJobDto> {
  if (!opts.encryptionConfigured) {
    throw new HhAutomationError('unavailable', 'Автоматизация hh.ru не настроена на сервере');
  }
  const now = opts.now ?? new Date();

  let resumeJobType: HhJobType = 'full_cycle';
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [session] } = await client.query<{ id: string; status: HhSessionStatus }>(
      'select id, status from hh_sessions where user_id = $1 for update',
      [userId],
    );
    if (!session) {
      throw new CoreError('invalid', 'Сначала загрузите storageState сессии hh.ru');
    }
    if (session.status === 'invalid') {
      throw new CoreError('invalid', 'Сессия hh.ru повреждена. Загрузите свежий storageState.json.');
    }

    const { rows: [pausedJob] } = await client.query<{ job_type: HhJobType }>(
      `select job_type from hh_jobs
       where user_id = $1 and status = 'needs_user_action'
       order by updated_at desc limit 1`,
      [userId],
    );
    if (pausedJob) {
      resumeJobType = pausedJob.job_type;
    }

    await client.query(
      `update hh_sessions
       set status = 'active', pause_reason = null, pause_message = null, updated_at = $2
       where user_id = $1`,
      [userId, now],
    );
    await client.query(
      `update hh_jobs
       set status = 'cancelled', finished_at = $2, updated_at = $2
       where user_id = $1 and status = 'needs_user_action'`,
      [userId, now],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  return enqueueHhJob(db, userId, resumeJobType, opts);
}

export async function claimNextHhJob(
  db: Db,
  workerId: string,
  encryptionKey: Buffer | null,
  opts?: { allowLoopback?: boolean; leaseMs?: number; now?: Date },
): Promise<ClaimedHhJobPayload | null> {
  if (!encryptionKey) return null;
  const now = opts?.now ?? new Date();
  const leaseMs = opts?.leaseMs ?? HH_JOB_LEASE_MS;
  const leaseUntil = new Date(+now + leaseMs);
  const dayUtc = utcDayString(now);

  const client = await db.connect();
  try {
    await client.query('begin');

    // 1. Reclaim expired running leases
    await client.query(
      `update hh_jobs
       set status = case when attempts < $2 then 'queued' else 'failed' end,
           error_code = case when attempts < $2 then error_code else 'lease_expired' end,
           error_message = case when attempts < $2 then error_message else 'Превышено время ожидания воркера' end,
           finished_at = case when attempts < $2 then null else $1 end,
           lease_token = null,
           lease_until = null,
           updated_at = $1
       where status = 'running' and lease_until <= $1`,
      [now, HH_MAX_JOB_ATTEMPTS],
    );

    // 2. Auto-enqueue periodic full_cycle jobs for users with autopilot_enabled = true
    const autopilotCutoff = new Date(+now - HH_AUTOPILOT_INTERVAL_MS);
    await client.query(
      `insert into hh_jobs (id, user_id, job_type, status, created_at, updated_at)
       select gen_random_uuid(), s.user_id, 'full_cycle', 'queued', $1, $1
       from hh_autopilot_settings p
       join hh_sessions s on s.user_id = p.user_id and s.status = 'active'
       left join hh_daily_counters c on c.user_id = p.user_id and c.day_utc = $2::date
       where p.autopilot_enabled = true
         and (
           coalesce(c.resumes_count, 0) < p.daily_resume_limit
           or coalesce(c.applies_count, 0) < p.daily_apply_limit
           or coalesce(c.chat_replies_count, 0) < p.daily_chat_reply_limit
         )
         and not exists (
           select 1 from hh_jobs j
           where j.user_id = p.user_id
             and (j.status in ('queued', 'running', 'needs_user_action') or j.created_at > $3)
         )
       limit 5
       on conflict do nothing`,
      [now, dayUtc, autopilotCutoff],
    );

    // 3. Claim oldest queued job
    const { rows: [job] } = await client.query<{
      id: string;
      user_id: string;
      job_type: HhJobType;
    }>(
      `select id, user_id, job_type
       from hh_jobs
       where status = 'queued'
       order by created_at asc, id asc
       limit 1
       for update skip locked`,
    );

    if (!job) {
      await client.query('commit');
      return null;
    }

    const { rows: [sessionRow] } = await client.query<{
      id: string;
      storage_state_enc: Buffer;
      iv: Buffer;
      auth_tag: Buffer;
      status: HhSessionStatus;
    }>(
      `select id, storage_state_enc, iv, auth_tag, status
       from hh_sessions where user_id = $1 for update`,
      [job.user_id],
    );

    if (!sessionRow || sessionRow.status !== 'active') {
      await client.query(
        `update hh_jobs
         set status = 'cancelled', error_code = 'session_inactive',
             error_message = 'Сессия hh.ru неактивна', finished_at = $2, updated_at = $2
         where id = $1`,
        [job.id, now],
      );
      await client.query('commit');
      return null;
    }

    let storageState: HhStorageState;
    try {
      storageState = decryptHhStorageState(
        {
          ciphertext: sessionRow.storage_state_enc,
          iv: sessionRow.iv,
          authTag: sessionRow.auth_tag,
        },
        encryptionKey,
        { userId: job.user_id, sessionId: sessionRow.id },
        { allowLoopback: opts?.allowLoopback },
      );
    } catch {
      await client.query(
        `update hh_sessions set status = 'invalid', updated_at = $2 where user_id = $1`,
        [job.user_id, now],
      );
      await client.query(
        `update hh_jobs
         set status = 'failed', error_code = 'session_decrypt_failed',
             error_message = 'Не удалось расшифровать storageState. Загрузите сессию заново.',
             finished_at = $2, updated_at = $2
         where id = $1`,
        [job.id, now],
      );
      await client.query('commit');
      return null;
    }

    const settingsRes = await client.query<SettingsRow>(
      `select autopilot_enabled, target_role, search_query, desired_salary, profile_text,
              excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at
       from hh_autopilot_settings where user_id = $1`,
      [job.user_id],
    );
    const counterRes = await client.query<{ resumes_count: number; applies_count: number; chat_replies_count: number }>(
      `select resumes_count, applies_count, chat_replies_count
       from hh_daily_counters where user_id = $1 and day_utc = $2::date`,
      [job.user_id, dayUtc],
    );
    const appliedRes = await client.query<{ vacancy_id: string }>(
      `select vacancy_id from hh_actions_log
       where user_id = $1 and action_kind = 'vacancy_apply' and status = 'completed' and vacancy_id is not null
       order by created_at desc limit 500`,
      [job.user_id],
    );
    const repliedRes = await client.query<{ negotiation_id: string; last_message_hash: string }>(
      `select negotiation_id, last_message_hash from hh_actions_log
       where user_id = $1 and action_kind = 'chat_reply' and status = 'completed'
         and negotiation_id is not null and last_message_hash is not null
       order by created_at desc limit 500`,
      [job.user_id],
    );

    const settings = mapSettings(settingsRes.rows[0]);
    const counters = counterRes.rows[0];
    const leaseToken = randomUUID();

    await client.query(
      `update hh_jobs
       set status = 'running',
           lease_token = $2,
           lease_until = $3,
           worker_id = $4,
           heartbeat_at = $5,
           attempts = attempts + 1,
           started_at = coalesce(started_at, $5),
           updated_at = $5
       where id = $1`,
      [job.id, leaseToken, leaseUntil, workerId, now],
    );

    await client.query('commit');

    return {
      id: job.id,
      leaseToken,
      userId: job.user_id,
      jobType: job.job_type,
      storageState,
      settings,
      budgets: {
        remainingResumes: Math.max(0, settings.dailyResumeLimit - (counters?.resumes_count ?? 0)),
        remainingApplies: Math.max(0, settings.dailyApplyLimit - (counters?.applies_count ?? 0)),
        remainingChatReplies: Math.max(0, settings.dailyChatReplyLimit - (counters?.chat_replies_count ?? 0)),
      },
      appliedVacancyIds: appliedRes.rows.map((r) => r.vacancy_id),
      repliedChatKeys: repliedRes.rows.map((r) => `${r.negotiation_id}:${r.last_message_hash}`),
    };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function heartbeatHhJob(
  db: Db,
  input: { jobId: string; leaseToken: string; workerId: string },
  opts?: { leaseMs?: number; now?: Date },
): Promise<{ accepted: boolean; shouldStop: boolean }> {
  const now = opts?.now ?? new Date();
  const leaseUntil = new Date(+now + (opts?.leaseMs ?? HH_JOB_LEASE_MS));
  const res = await db.query(
    `update hh_jobs
     set lease_until = $3, heartbeat_at = $4, worker_id = $5, updated_at = $4
     where id = $1 and status = 'running' and lease_token = $2`,
    [input.jobId, input.leaseToken, leaseUntil, now, input.workerId],
  );
  const accepted = (res.rowCount ?? 0) === 1;
  return { accepted, shouldStop: !accepted };
}

export interface RecordHhActionInput {
  jobId: string;
  leaseToken: string;
  actionKind: Exclude<HhActionKind, 'pause_user_action'>;
  status: 'completed' | 'skipped' | 'failed';
  resumeId?: string | null;
  vacancyId?: string | null;
  negotiationId?: string | null;
  lastMessageHash?: string | null;
  targetTitle?: string | null;
  companyName?: string | null;
  targetUrl?: string | null;
  summary?: string | null;
}

export async function recordHhAction(
  db: Db,
  input: RecordHhActionInput,
  opts?: { leaseMs?: number; now?: Date },
): Promise<{ accepted: boolean; shouldStop: boolean; budgetExhausted: boolean; duplicate: boolean }> {
  const now = opts?.now ?? new Date();
  const leaseUntil = new Date(+now + (opts?.leaseMs ?? HH_JOB_LEASE_MS));
  const dayUtc = utcDayString(now);

  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [job] } = await client.query<{ user_id: string }>(
      `select user_id from hh_jobs
       where id = $1 and status = 'running' and lease_token = $2
       for update`,
      [input.jobId, input.leaseToken],
    );
    if (!job) {
      await client.query('commit');
      return { accepted: false, shouldStop: true, budgetExhausted: false, duplicate: false };
    }

    const { rows: [settingsRow] } = await client.query<SettingsRow>(
      `select autopilot_enabled, target_role, search_query, desired_salary, profile_text,
              excluded_terms, daily_apply_limit, daily_chat_reply_limit, daily_resume_limit, updated_at
       from hh_autopilot_settings where user_id = $1`,
      [job.user_id],
    );
    const settings = mapSettings(settingsRow);

    await client.query(
      `insert into hh_daily_counters (user_id, day_utc, updated_at)
       values ($1, $2::date, $3)
       on conflict (user_id, day_utc) do nothing`,
      [job.user_id, dayUtc, now],
    );

    const { rows: [counters] } = await client.query<{
      resumes_count: number;
      applies_count: number;
      chat_replies_count: number;
    }>(
      `select resumes_count, applies_count, chat_replies_count
       from hh_daily_counters where user_id = $1 and day_utc = $2::date for update`,
      [job.user_id, dayUtc],
    );

    const isResume = input.actionKind === 'resume_create' || input.actionKind === 'resume_update' || input.actionKind === 'resume_sync';
    const isApply = input.actionKind === 'vacancy_apply';
    const isChat = input.actionKind === 'chat_reply';

    if (input.status === 'completed') {
      if (isResume && (counters?.resumes_count ?? 0) >= settings.dailyResumeLimit) {
        await client.query('commit');
        return { accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false };
      }
      if (isApply && (counters?.applies_count ?? 0) >= settings.dailyApplyLimit) {
        await client.query('commit');
        return { accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false };
      }
      if (isChat && (counters?.chat_replies_count ?? 0) >= settings.dailyChatReplyLimit) {
        await client.query('commit');
        return { accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false };
      }
    }

    const insertRes = await client.query(
      `insert into hh_actions_log (
         id, user_id, job_id, action_kind, status, resume_id, vacancy_id,
         negotiation_id, last_message_hash, target_title, company_name, target_url, summary, created_at
       )
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       on conflict do nothing`,
      [
        randomUUID(),
        job.user_id,
        input.jobId,
        input.actionKind,
        input.status,
        cleanText(input.resumeId, 128),
        cleanText(input.vacancyId, 64),
        cleanText(input.negotiationId, 128),
        cleanText(input.lastMessageHash, 128),
        cleanText(input.targetTitle, 300),
        cleanText(input.companyName, 300),
        cleanText(input.targetUrl, 500),
        cleanText(input.summary, 1000),
        now,
      ],
    );

    if ((insertRes.rowCount ?? 0) === 0) {
      await client.query('commit');
      return { accepted: false, shouldStop: false, budgetExhausted: false, duplicate: true };
    }

    if (input.status === 'completed') {
      await client.query(
        `update hh_daily_counters
         set resumes_count = resumes_count + $3,
             applies_count = applies_count + $4,
             chat_replies_count = chat_replies_count + $5,
             updated_at = $6
         where user_id = $1 and day_utc = $2::date`,
        [
          job.user_id,
          dayUtc,
          isResume ? 1 : 0,
          isApply ? 1 : 0,
          isChat ? 1 : 0,
          now,
        ],
      );
      await client.query(
        `update hh_jobs
         set resumes_synced = resumes_synced + $2,
             vacancies_applied = vacancies_applied + $3,
             chats_replied = chats_replied + $4,
             lease_until = $5,
             heartbeat_at = $6,
             updated_at = $6
         where id = $1`,
        [
          input.jobId,
          isResume ? 1 : 0,
          isApply ? 1 : 0,
          isChat ? 1 : 0,
          leaseUntil,
          now,
        ],
      );
    } else {
      await client.query(
        `update hh_jobs set lease_until = $2, heartbeat_at = $3, updated_at = $3 where id = $1`,
        [input.jobId, leaseUntil, now],
      );
    }

    await client.query('commit');
    return { accepted: true, shouldStop: false, budgetExhausted: false, duplicate: false };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function pauseHhJobForUserAction(
  db: Db,
  input: {
    jobId: string;
    leaseToken: string;
    reason: 'captcha_required' | 'login_required' | 'two_factor_required';
    message: string;
    targetUrl?: string | null;
  },
  now = new Date(),
): Promise<{ accepted: boolean }> {
  const safeMessage = cleanText(input.message, 500) ?? 'Требуется подтверждение входа или прохождение CAPTCHA на hh.ru';

  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [job] } = await client.query<{ user_id: string }>(
      `update hh_jobs
       set status = 'needs_user_action',
           pause_reason = $3,
           pause_message = $4,
           lease_token = null,
           lease_until = null,
           finished_at = $5,
           updated_at = $5
       where id = $1 and status = 'running' and lease_token = $2
       returning user_id`,
      [input.jobId, input.leaseToken, input.reason, safeMessage, now],
    );
    if (!job) {
      await client.query('commit');
      return { accepted: false };
    }

    await client.query(
      `update hh_sessions
       set status = 'needs_user_action',
           pause_reason = $2,
           pause_message = $3,
           updated_at = $4
       where user_id = $1`,
      [job.user_id, input.reason, safeMessage, now],
    );

    await client.query(
      `insert into hh_actions_log (
         id, user_id, job_id, action_kind, status, target_url, summary, created_at
       )
       values ($1, $2, $3, 'pause_user_action', 'blocked', $4, $5, $6)`,
      [
        randomUUID(),
        job.user_id,
        input.jobId,
        cleanText(input.targetUrl, 500),
        safeMessage,
        now,
      ],
    );

    await client.query('commit');
    return { accepted: true };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function completeHhJob(
  db: Db,
  input: { jobId: string; leaseToken: string; storageState?: unknown },
  opts?: { encryptionKey?: Buffer | null; allowLoopback?: boolean; now?: Date },
): Promise<{ accepted: boolean }> {
  const now = opts?.now ?? new Date();
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [job] } = await client.query<{ user_id: string }>(
      `update hh_jobs
       set status = 'completed',
           lease_token = null,
           lease_until = null,
           finished_at = $3,
           updated_at = $3
       where id = $1 and status = 'running' and lease_token = $2
       returning user_id`,
      [input.jobId, input.leaseToken, now],
    );
    if (!job) {
      await client.query('commit');
      return { accepted: false };
    }

    if (input.storageState !== undefined && opts?.encryptionKey) {
      try {
        const validated = validateHhStorageState(input.storageState, { allowLoopback: opts.allowLoopback });
        const sessionId = randomUUID();
        const encrypted = encryptHhStorageState(validated.state, opts.encryptionKey, {
          userId: job.user_id,
          sessionId,
        });
        await client.query(
          `update hh_sessions
           set id = $2,
               storage_state_enc = $3,
               iv = $4,
               auth_tag = $5,
               domain = $6,
               cookie_count = $7,
               updated_at = $8
           where user_id = $1 and status = 'active'`,
          [
            job.user_id,
            sessionId,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.authTag,
            validated.domain,
            validated.cookieCount,
            now,
          ],
        );
      } catch {
        // Ignore invalid storageState refresh and preserve existing valid session.
      }
    }

    await client.query('commit');
    return { accepted: true };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function failHhJob(
  db: Db,
  input: { jobId: string; leaseToken: string; errorCode: string; errorMessage: string },
  now = new Date(),
): Promise<{ accepted: boolean }> {
  const safeCode = cleanText(input.errorCode, 64) ?? 'worker_error';
  const safeMessage = cleanText(input.errorMessage, 500) ?? 'Ошибка выполнения задачи hh.ru';
  const res = await db.query(
    `update hh_jobs
     set status = 'failed',
         error_code = $3,
         error_message = $4,
         lease_token = null,
         lease_until = null,
         finished_at = $5,
         updated_at = $5
     where id = $1 and status = 'running' and lease_token = $2`,
    [input.jobId, input.leaseToken, safeCode, safeMessage, now],
  );
  return { accepted: (res.rowCount ?? 0) === 1 };
}
