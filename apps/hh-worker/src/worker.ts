import { z } from 'zod';
import type { HhWorkerConfig } from './config.js';
import {
  launchHhBrowserSession,
  politeDelay,
  replyToRecruiterChats,
  searchAndApplyVacancies,
  syncOrUpdateResume,
  type HhPlaywrightSession,
} from './hh-driver.js';
import { createHhLlmClient, type HhLlmClient } from './llm.js';

const claimedJobSchema = z.object({
  job: z.object({
    id: z.string().uuid(),
    leaseToken: z.string().uuid(),
    userId: z.string().uuid(),
    jobType: z.enum(['resume_sync', 'vacancy_apply', 'chat_reply', 'full_cycle']),
    storageState: z.object({
      cookies: z.array(z.object({
        name: z.string(),
        value: z.string(),
        domain: z.string(),
        path: z.string(),
        expires: z.number().optional(),
        httpOnly: z.boolean().optional(),
        secure: z.boolean().optional(),
        sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
      })),
      origins: z.array(z.object({
        origin: z.string(),
        localStorage: z.array(z.object({
          name: z.string(),
          value: z.string(),
        })),
      })).optional(),
    }),
    settings: z.object({
      autopilotEnabled: z.boolean(),
      targetRole: z.string(),
      searchQuery: z.string(),
      desiredSalary: z.number().nullable(),
      profileText: z.string(),
      excludedTerms: z.array(z.string()),
      dailyApplyLimit: z.number().int(),
      dailyChatReplyLimit: z.number().int(),
      dailyResumeLimit: z.number().int(),
    }),
    budgets: z.object({
      remainingResumes: z.number().int().nonnegative(),
      remainingApplies: z.number().int().nonnegative(),
      remainingChatReplies: z.number().int().nonnegative(),
    }),
    appliedVacancyIds: z.array(z.string()),
    repliedChatKeys: z.array(z.string()),
  }).nullable(),
});

export type ClaimedWorkerJob = NonNullable<z.output<typeof claimedJobSchema>['job']>;

export interface RecordActionRequest {
  jobId: string;
  leaseToken: string;
  actionKind: 'resume_create' | 'resume_update' | 'resume_sync' | 'vacancy_apply' | 'chat_reply';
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

export class HhCoreClient {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { coreBaseUrl: string; workerSecret: string; fetchFn?: typeof fetch }) {
    this.baseUrl = opts.coreBaseUrl.replace(/\/+$/, '');
    this.secret = opts.workerSecret;
    this.fetchImpl = opts.fetchFn ?? globalThis.fetch;
  }

  private async postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/internal/hh-worker${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hh-Worker-Secret': this.secret,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Core internal API ${path} failed with HTTP ${response.status}`);
      }
      return await response.json() as T;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async claim(workerId: string, signal?: AbortSignal): Promise<ClaimedWorkerJob | null> {
    const raw = await this.postJson<unknown>('/claim', { workerId }, signal);
    return claimedJobSchema.parse(raw).job;
  }

  async heartbeat(jobId: string, leaseToken: string, workerId: string, signal?: AbortSignal) {
    return this.postJson<{ accepted: boolean; shouldStop: boolean }>(
      '/heartbeat',
      { jobId, leaseToken, workerId },
      signal,
    );
  }

  async recordAction(input: RecordActionRequest, signal?: AbortSignal) {
    return this.postJson<{ accepted: boolean; shouldStop: boolean; budgetExhausted: boolean; duplicate: boolean }>(
      '/record-action',
      input,
      signal,
    );
  }

  async pauseUserAction(
    input: {
      jobId: string;
      leaseToken: string;
      reason: 'captcha_required' | 'login_required' | 'two_factor_required';
      message: string;
      targetUrl?: string | null;
    },
    signal?: AbortSignal,
  ) {
    return this.postJson<{ accepted: boolean }>('/pause-user-action', input, signal);
  }

  async complete(
    input: { jobId: string; leaseToken: string; storageState?: unknown },
    signal?: AbortSignal,
  ) {
    return this.postJson<{ accepted: boolean }>('/complete', input, signal);
  }

  async fail(
    input: { jobId: string; leaseToken: string; errorCode: string; errorMessage: string },
    signal?: AbortSignal,
  ) {
    return this.postJson<{ accepted: boolean }>('/fail', input, signal);
  }
}

export interface HhWorkerDependencies {
  config: HhWorkerConfig;
  client?: HhCoreClient;
  llm?: HhLlmClient;
  launchSession?: (storageState: ClaimedWorkerJob['storageState']) => Promise<HhPlaywrightSession>;
}

export function classifyWorkerError(error: unknown): { errorCode: string; errorMessage: string } {
  const raw = error instanceof Error ? error.message : '';
  if (/HH_BROWSER_EXECUTABLE_PATH|browserType\.launch|executable doesn't exist|Failed to launch/i.test(raw)) {
    return {
      errorCode: 'browser_unavailable',
      errorMessage: 'Браузерное окружение воркера временно недоступно.',
    };
  }
  if (/HH_LLM_API_KEY|PROVIDER_OPENROUTER_KEY|LLM provider|JSON object/i.test(raw)) {
    return {
      errorCode: 'llm_unavailable',
      errorMessage: 'Не удалось сгенерировать текст через языковую модель. Повторите попытку позже.',
    };
  }
  if (/Timeout|timed out|net::ERR_|Navigation failed/i.test(raw)) {
    return {
      errorCode: 'navigation_timeout',
      errorMessage: 'Превышено время ожидания ответа от hh.ru. Попробуйте позже.',
    };
  }
  return {
    errorCode: 'driver_execution_failed',
    errorMessage: 'Не удалось выполнить браузерный сценарий hh.ru. Попробуйте позже.',
  };
}

export class HhWorker {
  private readonly config: HhWorkerConfig;
  private readonly client: HhCoreClient;
  private readonly llm: HhLlmClient;
  private readonly launchSession: (storageState: ClaimedWorkerJob['storageState']) => Promise<HhPlaywrightSession>;

  constructor(deps: HhWorkerDependencies) {
    this.config = deps.config;
    this.client = deps.client ?? new HhCoreClient({
      coreBaseUrl: deps.config.coreBaseUrl,
      workerSecret: deps.config.workerSecret,
    });
    this.llm = deps.llm ?? createHhLlmClient({
      apiUrl: deps.config.llmApiUrl,
      apiKey: deps.config.llmApiKey,
      model: deps.config.llmModel,
      timeoutMs: deps.config.llmTimeoutMs,
      allowTemplateFallback: deps.config.allowTemplateFallback,
    });
    this.launchSession = deps.launchSession ?? ((storageState) => launchHhBrowserSession({
      executablePath: deps.config.browserExecutablePath,
      headless: deps.config.headless,
      storageState,
      navigationTimeoutMs: deps.config.navigationTimeoutMs,
      actionTimeoutMs: deps.config.actionTimeoutMs,
    }));
  }

  async processOne(outerSignal?: AbortSignal): Promise<boolean> {
    const job = await this.client.claim(this.config.workerId, outerSignal);
    if (!job) return false;

    const jobAbort = new AbortController();
    let cancelledByCore = false;
    const onOuterAbort = () => jobAbort.abort();
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    const heartbeatTimer = setInterval(() => {
      void this.client.heartbeat(job.id, job.leaseToken, this.config.workerId).then((res) => {
        if (res.shouldStop) {
          cancelledByCore = true;
          jobAbort.abort();
        }
      }).catch(() => undefined);
    }, this.config.heartbeatIntervalMs);

    let session: HhPlaywrightSession | undefined;
    try {
      session = await this.launchSession(job.storageState);
      const { page, context } = session;
      let activeResumeId: string | undefined;

      const runResume = job.jobType === 'resume_sync' || job.jobType === 'full_cycle';
      const runApply = job.jobType === 'vacancy_apply' || job.jobType === 'full_cycle';
      const runChat = job.jobType === 'chat_reply' || job.jobType === 'full_cycle';

      if (runResume && job.budgets.remainingResumes > 0 && !cancelledByCore) {
        const resumeResult = await syncOrUpdateResume(page, job.settings, this.llm, {
          baseUrl: this.config.hhBaseUrl,
          actionDelayMs: this.config.actionDelayMs,
          signal: jobAbort.signal,
          shouldStop: () => cancelledByCore,
        });

        if (resumeResult.status === 'needs_user_action') {
          await this.client.pauseUserAction({
            jobId: job.id,
            leaseToken: job.leaseToken,
            reason: resumeResult.userAction.reason,
            message: resumeResult.userAction.message,
            targetUrl: resumeResult.userAction.url,
          });
          return true;
        }

        if (resumeResult.status === 'stopped') {
          cancelledByCore = true;
        } else {
          activeResumeId = resumeResult.resumeId;
          const recorded = await this.client.recordAction({
            jobId: job.id,
            leaseToken: job.leaseToken,
            actionKind: resumeResult.actionKind,
            status: 'completed',
            resumeId: resumeResult.resumeId,
            targetTitle: resumeResult.title,
            targetUrl: resumeResult.url,
            summary: resumeResult.summary,
          });
          if (recorded.shouldStop) cancelledByCore = true;
        }
      }

      if (runApply && job.budgets.remainingApplies > 0 && !cancelledByCore) {
        const applyResult = await searchAndApplyVacancies(
          page,
          job.settings,
          job.appliedVacancyIds,
          job.budgets.remainingApplies,
          this.llm,
          {
            baseUrl: this.config.hhBaseUrl,
            actionDelayMs: this.config.actionDelayMs,
            resumeId: activeResumeId,
            signal: jobAbort.signal,
            shouldStop: () => cancelledByCore,
            onApplied: async (appliedItem) => {
              const res = await this.client.recordAction({
                jobId: job.id,
                leaseToken: job.leaseToken,
                actionKind: 'vacancy_apply',
                status: 'completed',
                vacancyId: appliedItem.vacancyId,
                targetTitle: appliedItem.title,
                companyName: appliedItem.companyName,
                targetUrl: appliedItem.url,
                summary: `Отклик отправлен (${appliedItem.coverLetter.slice(0, 140)}…)`,
              });
              if (res.shouldStop) cancelledByCore = true;
              return res;
            },
          },
        );

        if (applyResult.status === 'needs_user_action') {
          await this.client.pauseUserAction({
            jobId: job.id,
            leaseToken: job.leaseToken,
            reason: applyResult.userAction.reason,
            message: applyResult.userAction.message,
            targetUrl: applyResult.userAction.url,
          });
          return true;
        }
      }

      if (runChat && job.budgets.remainingChatReplies > 0 && !cancelledByCore) {
        const chatResult = await replyToRecruiterChats(
          page,
          job.settings,
          job.repliedChatKeys,
          job.budgets.remainingChatReplies,
          this.llm,
          {
            baseUrl: this.config.hhBaseUrl,
            actionDelayMs: this.config.actionDelayMs,
            signal: jobAbort.signal,
            shouldStop: () => cancelledByCore,
            onReplied: async (repliedItem) => {
              const res = await this.client.recordAction({
                jobId: job.id,
                leaseToken: job.leaseToken,
                actionKind: 'chat_reply',
                status: 'completed',
                negotiationId: repliedItem.negotiationId,
                lastMessageHash: repliedItem.lastMessageHash,
                targetTitle: repliedItem.vacancyTitle,
                companyName: repliedItem.companyName,
                targetUrl: repliedItem.url,
                summary: `Отправлен ответ рекрутеру (${repliedItem.replyText.slice(0, 140)}…)`,
              });
              if (res.shouldStop) cancelledByCore = true;
              return res;
            },
          },
        );

        if (chatResult.status === 'needs_user_action') {
          await this.client.pauseUserAction({
            jobId: job.id,
            leaseToken: job.leaseToken,
            reason: chatResult.userAction.reason,
            message: chatResult.userAction.message,
            targetUrl: chatResult.userAction.url,
          });
          return true;
        }
      }

      if (!cancelledByCore && !outerSignal?.aborted) {
        const refreshedState = await context.storageState().catch(() => undefined);
        await this.client.complete({
          jobId: job.id,
          leaseToken: job.leaseToken,
          ...(refreshedState ? { storageState: refreshedState } : {}),
        });
      }
      return true;
    } catch (error) {
      if (!cancelledByCore && !outerSignal?.aborted) {
        const classified = classifyWorkerError(error);
        await this.client.fail({
          jobId: job.id,
          leaseToken: job.leaseToken,
          errorCode: classified.errorCode,
          errorMessage: classified.errorMessage,
        }).catch(() => undefined);
      }
      return true;
    } finally {
      clearInterval(heartbeatTimer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
      await session?.close();
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let worked = false;
      try {
        worked = await this.processOne(signal);
      } catch {
        // Back off quietly on transient core connectivity errors without leaking payloads
      }
      if (!worked && !signal.aborted) {
        await politeDelay(this.config.pollIntervalMs, signal).catch(() => undefined);
      }
    }
  }
}
