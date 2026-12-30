import { readFile } from 'node:fs/promises';
import { loadHhWorkerConfig } from './config.js';
import {
  launchHhBrowserSession,
  replyToRecruiterChats,
  searchAndApplyVacancies,
  syncOrUpdateResume,
  type HhDriverProfileSettings,
} from './hh-driver.js';
import { createHhLlmClient } from './llm.js';

interface LiveE2eReport {
  status: 'completed' | 'needs_user_action' | 'failed';
  baseUrl: string;
  userAction?: {
    reason: string;
    message: string;
    url: string;
  };
  steps: {
    resume?: {
      actionKind: string;
      resumeId: string;
      title: string;
      url: string;
    };
    vacancyApply?: {
      appliedCount: number;
      skippedCount: number;
      appliedVacancies: Array<{ vacancyId: string; title: string; companyName: string; url: string }>;
    };
    chatReply?: {
      repliedCount: number;
      skippedCount: number;
      repliedNegotiations: Array<{ negotiationId: string; vacancyTitle: string; companyName: string; url: string }>;
    };
  };
  error?: string;
}

async function runLiveE2e(): Promise<void> {
  const storageStatePath = process.env.HH_STORAGE_STATE_PATH?.trim();
  if (!storageStatePath) {
    process.stderr.write('Укажите путь к файлу сессии в HH_STORAGE_STATE_PATH.\n');
    process.exitCode = 1;
    return;
  }

  const config = loadHhWorkerConfig(process.env);
  if (!config.llmApiKey && !config.allowTemplateFallback) {
    process.stderr.write('Укажите HH_LLM_API_KEY или PROVIDER_OPENROUTER_KEY для живого запуска.\n');
    process.exitCode = 1;
    return;
  }

  const rawStorage = JSON.parse(await readFile(storageStatePath, 'utf8')) as Parameters<typeof launchHhBrowserSession>[0]['storageState'];
  const rawSalary = process.env.HH_DESIRED_SALARY?.trim();
  const parsedSalary = rawSalary ? Number(rawSalary) : NaN;
  const desiredSalary = Number.isFinite(parsedSalary) && parsedSalary >= 0 && parsedSalary <= 100_000_000
    ? Math.floor(parsedSalary)
    : null;
  const parsedApplyLimit = Number(process.env.HH_DAILY_APPLY_LIMIT || '3');
  const parsedChatLimit = Number(process.env.HH_DAILY_CHAT_LIMIT || '3');
  const settings: HhDriverProfileSettings = {
    targetRole: process.env.HH_TARGET_ROLE?.trim() || 'Backend TypeScript Developer',
    searchQuery: process.env.HH_SEARCH_QUERY?.trim() || 'TypeScript Node.js',
    desiredSalary,
    profileText: process.env.HH_PROFILE_TEXT?.trim()
      || 'Коммерческая разработка на TypeScript, Node.js, PostgreSQL, проектирование отказоустойчивых API и автотестов.',
    excludedTerms: (process.env.HH_EXCLUDED_TERMS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    dailyApplyLimit: Number.isFinite(parsedApplyLimit) && parsedApplyLimit >= 1 ? Math.min(100, Math.floor(parsedApplyLimit)) : 3,
    dailyChatReplyLimit: Number.isFinite(parsedChatLimit) && parsedChatLimit >= 1 ? Math.min(100, Math.floor(parsedChatLimit)) : 3,
    dailyResumeLimit: 1,
  };

  const llm = createHhLlmClient({
    apiUrl: config.llmApiUrl,
    apiKey: config.llmApiKey,
    model: config.llmModel,
    timeoutMs: config.llmTimeoutMs,
    allowTemplateFallback: config.allowTemplateFallback,
  });

  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

  const report: LiveE2eReport = {
    status: 'completed',
    baseUrl: config.hhBaseUrl,
    steps: {},
  };

  let session: Awaited<ReturnType<typeof launchHhBrowserSession>> | undefined;
  try {
    session = await launchHhBrowserSession({
      executablePath: config.browserExecutablePath,
      headless: config.headless,
      storageState: rawStorage,
      navigationTimeoutMs: config.navigationTimeoutMs,
      actionTimeoutMs: config.actionTimeoutMs,
    });

    const resumeOutcome = await syncOrUpdateResume(session.page, settings, llm, {
      baseUrl: config.hhBaseUrl,
      actionDelayMs: config.actionDelayMs,
      signal: stop.signal,
    });
    if (resumeOutcome.status === 'needs_user_action') {
      report.status = 'needs_user_action';
      report.userAction = {
        reason: resumeOutcome.userAction.reason,
        message: resumeOutcome.userAction.message,
        url: resumeOutcome.userAction.url,
      };
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = 2;
      return;
    }
    if (resumeOutcome.status === 'stopped') {
      report.status = 'failed';
      report.error = 'Остановлено сигналом завершения';
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    report.steps.resume = {
      actionKind: resumeOutcome.actionKind,
      resumeId: resumeOutcome.resumeId,
      title: resumeOutcome.title,
      url: resumeOutcome.url,
    };

    const applyOutcome = await searchAndApplyVacancies(
      session.page,
      settings,
      [],
      settings.dailyApplyLimit,
      llm,
      {
        baseUrl: config.hhBaseUrl,
        actionDelayMs: config.actionDelayMs,
        resumeId: resumeOutcome.resumeId,
        signal: stop.signal,
      },
    );
    report.steps.vacancyApply = {
      appliedCount: applyOutcome.applied.length,
      skippedCount: applyOutcome.skipped,
      appliedVacancies: applyOutcome.applied.map((a) => ({
        vacancyId: a.vacancyId,
        title: a.title,
        companyName: a.companyName,
        url: a.url,
      })),
    };
    if (applyOutcome.status === 'needs_user_action') {
      report.status = 'needs_user_action';
      report.userAction = {
        reason: applyOutcome.userAction.reason,
        message: applyOutcome.userAction.message,
        url: applyOutcome.userAction.url,
      };
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = 2;
      return;
    }

    const chatOutcome = await replyToRecruiterChats(
      session.page,
      settings,
      [],
      settings.dailyChatReplyLimit,
      llm,
      {
        baseUrl: config.hhBaseUrl,
        actionDelayMs: config.actionDelayMs,
        signal: stop.signal,
      },
    );
    report.steps.chatReply = {
      repliedCount: chatOutcome.replied.length,
      skippedCount: chatOutcome.skipped,
      repliedNegotiations: chatOutcome.replied.map((r) => ({
        negotiationId: r.negotiationId,
        vacancyTitle: r.vacancyTitle,
        companyName: r.companyName,
        url: r.url,
      })),
    };
    if (chatOutcome.status === 'needs_user_action') {
      report.status = 'needs_user_action';
      report.userAction = {
        reason: chatOutcome.userAction.reason,
        message: chatOutcome.userAction.message,
        url: chatOutcome.userAction.url,
      };
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = 2;
      return;
    }

    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch {
    report.status = 'failed';
    report.error = 'Ошибка выполнения браузерного сценария hh.ru';
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    await session?.close();
  }
}

await runLiveE2e();
