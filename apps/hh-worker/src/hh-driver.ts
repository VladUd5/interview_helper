import { createHash } from 'node:crypto';
import { chromium, type Browser, type BrowserContext, type Frame, type Page, type Request as PwRequest } from 'playwright-core';
import { resolveBrowserExecutablePath } from './config.js';
import type { HhLlmClient } from './llm.js';

export type HhUserActionReason = 'captcha_required' | 'login_required' | 'two_factor_required';

export interface HhUserActionRequired {
  required: true;
  reason: HhUserActionReason;
  message: string;
  url: string;
}

export interface HhNoUserAction {
  required: false;
}

export type HhUserActionCheck = HhUserActionRequired | HhNoUserAction;

export interface HhDriverProfileSettings {
  targetRole: string;
  searchQuery: string;
  desiredSalary: number | null;
  profileText: string;
  excludedTerms: string[];
  dailyApplyLimit: number;
  dailyChatReplyLimit: number;
  dailyResumeLimit: number;
}

export interface HhPlaywrightSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

export interface HhInputStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path?: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  }>;
  origins?: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

export interface LaunchHhBrowserOptions {
  executablePath?: string;
  headless?: boolean;
  storageState: HhInputStorageState;
  navigationTimeoutMs?: number;
  actionTimeoutMs?: number;
}

function normalizePlaywrightStorageState(
  state: HhInputStorageState,
): NonNullable<Parameters<Browser['newContext']>[0]>['storageState'] {
  return {
    cookies: state.cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      expires: typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1,
      httpOnly: c.httpOnly ?? false,
      secure: c.secure ?? false,
      sameSite: c.sameSite ?? 'Lax',
    })),
    origins: (state.origins ?? []).map((o) => ({
      origin: o.origin,
      localStorage: o.localStorage.map((item) => ({ name: item.name, value: item.value })),
    })),
  };
}

export async function launchHhBrowserSession(options: LaunchHhBrowserOptions): Promise<HhPlaywrightSession> {
  const executablePath = resolveBrowserExecutablePath(options.executablePath);
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: options.headless ?? true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  try {
    const context = await browser.newContext({
      storageState: normalizePlaywrightStorageState(options.storageState),
      locale: 'ru-RU',
      viewport: { width: 1366, height: 900 },
    });
    context.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? 30_000);
    context.setDefaultTimeout(options.actionTimeoutMs ?? 15_000);
    const page = await context.newPage();

    return {
      browser,
      context,
      page,
      async close() {
        await page.close().catch(() => undefined);
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

export function hashRecruiterMessage(negotiationId: string, messageText: string): string {
  const normalized = messageText.normalize('NFC').trim().replace(/\s+/gu, ' ');
  return createHash('sha256').update(`${negotiationId}:${normalized}`, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Validates that a link extracted from DOM stays on the configured HH origin
 * (or official https://*.hh.ru subdomains when baseUrl is hh.ru), preventing SSRF.
 */
export function isAllowedNavigationUrl(candidate: string, baseUrl: string): boolean {
  try {
    const base = new URL(baseUrl);
    const target = new URL(candidate, baseUrl);
    if (target.username || target.password) return false;
    if (target.origin === base.origin) return true;
    const baseHost = base.hostname.toLowerCase();
    const targetHost = target.hostname.toLowerCase();
    const baseIsHh = base.protocol === 'https:' && (baseHost === 'hh.ru' || baseHost.endsWith('.hh.ru'));
    const targetIsHh = target.protocol === 'https:' && (targetHost === 'hh.ru' || targetHost.endsWith('.hh.ru'));
    return baseIsHh && targetIsHh;
  } catch {
    return false;
  }
}

export async function politeDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isTransientContextDestroyedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /Execution context was destroyed|Cannot find context with specified id|navigation/i.test(error.message);
}

async function evaluateOnStableDom<R>(
  page: Page,
  evalAction: () => Promise<R>,
): Promise<R> {
  try {
    return await evalAction();
  } catch (error) {
    if (!isTransientContextDestroyedError(error)) throw error;
    await page.waitForLoadState('domcontentloaded');
    return await evalAction();
  }
}

/**
 * Checks cancellation before clicking a mutating control, then reliably awaits
 * any resulting main-frame navigation (including 302 redirects over high-RTT links)
 * or in-flight XHR/fetch responses before inspecting the updated DOM.
 */
async function clickAndSettle(
  page: Page,
  clickAction: () => Promise<void>,
  options?: {
    signal?: AbortSignal;
    shouldStop?: () => Promise<boolean> | boolean;
    settleTimeoutMs?: number;
  },
): Promise<boolean> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (options?.shouldStop && await options.shouldStop()) {
    return false;
  }

  const settleTimeoutMs = options?.settleTimeoutMs ?? 15_000;
  let sawMainFrameNavigation = false;
  const pendingResponses: Array<Promise<void>> = [];

  let resolveNavigated: (() => void) | undefined;
  const navigatedPromise = new Promise<void>((resolve) => {
    resolveNavigated = resolve;
  });

  const onFrameNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) {
      sawMainFrameNavigation = true;
      resolveNavigated?.();
    }
  };

  const onRequest = (req: PwRequest) => {
    if (req.frame() === page.mainFrame() && req.isNavigationRequest()) {
      sawMainFrameNavigation = true;
    }
    const done = req.response()
      .then((res) => res?.finished().catch(() => undefined))
      .then(() => undefined)
      .catch(() => undefined);
    pendingResponses.push(done);
  };

  const waitWithTimeout = async (promise: Promise<unknown>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  page.on('framenavigated', onFrameNavigated);
  page.on('request', onRequest);
  try {
    await clickAction();

    // Allow microtasks / async submit handlers to dispatch fetch or navigation requests.
    if (!sawMainFrameNavigation && pendingResponses.length === 0) {
      await politeDelay(40, signal);
    }

    if (sawMainFrameNavigation) {
      await waitWithTimeout(navigatedPromise, settleTimeoutMs);
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    } else if (pendingResponses.length > 0) {
      await waitWithTimeout(Promise.allSettled([...pendingResponses]), settleTimeoutMs);
      // Give SPA XHR callbacks a brief window in case they trigger location.href redirect
      await politeDelay(40, signal);
      if (sawMainFrameNavigation) {
        await waitWithTimeout(navigatedPromise, settleTimeoutMs);
        await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      }
    }
    return true;
  } finally {
    page.off('framenavigated', onFrameNavigated);
    page.off('request', onRequest);
  }
}

/**
 * Strictly read-only detector for CAPTCHA, 2FA, and login gates on hh.ru.
 * Never clicks, solves, waits out, or bypasses any anti-bot or authentication challenge.
 */
export async function detectUserActionRequired(page: Page): Promise<HhUserActionCheck> {
  const checkUrl = (currentUrl: string): HhUserActionCheck | null => {
    let pathname = '/';
    let search = '';
    try {
      const parsed = new URL(currentUrl);
      pathname = parsed.pathname;
      search = parsed.search;
    } catch {
      return null;
    }

    if (/^\/(?:captcha|checkcaptcha)(?:\/|$)/i.test(pathname) || /[?&]captcha=/i.test(search)) {
      return {
        required: true,
        reason: 'captcha_required',
        message: 'На hh.ru появилась проверка CAPTCHA. Пройдите её вручную в браузере, обновите storageState и нажмите «Продолжить».',
        url: currentUrl,
      };
    }

    if (/^\/(?:account\/login|account\/signup|applicant\/login)(?:\/|$)/i.test(pathname)) {
      return {
        required: true,
        reason: 'login_required',
        message: 'Сессия hh.ru истекла (открыта страница входа). Войдите на hh.ru вручную и загрузите обновлённый storageState.json.',
        url: currentUrl,
      };
    }
    return null;
  };

  const initialUrlGate = checkUrl(page.url());
  if (initialUrlGate) return initialUrlGate;

  const domGate = await evaluateOnStableDom(page, () => page.evaluate((): { reason: 'captcha_required' | 'two_factor_required' | 'login_required' } | null => {
    const isVisible = (el: Element | null): boolean => {
      if (!el || !(el instanceof HTMLElement)) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      return el.getClientRects().length > 0;
    };
    const anyVisible = (selector: string): boolean =>
      Array.from(document.querySelectorAll(selector)).some(isVisible);

    if (anyVisible([
      '[data-qa*="captcha"]',
      'iframe[src*="captcha"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="turnstile"]',
      'iframe[src*="smartcaptcha"]',
      '[data-sitekey]',
      '.g-recaptcha',
      '.h-captcha',
      'form[action*="captcha"]',
    ].join(', '))) {
      return { reason: 'captcha_required' };
    }

    if (anyVisible([
      '[data-qa="otp-code-input"]',
      '[data-qa*="totp"]',
      '[data-qa*="two-factor"]',
      '[data-qa="account-signup-code"]',
      'input[name="otpCode"]',
    ].join(', '))) {
      return { reason: 'two_factor_required' };
    }

    if (anyVisible([
      '[data-qa="account-login-submit"]',
      '[data-qa="expand-login-by-password"]',
      '[data-qa="account-login"]',
      'form[action*="/account/login"]',
      'input[type="password"]',
    ].join(', '))) {
      return { reason: 'login_required' };
    }

    return null;
  }));

  const currentUrl = page.url();
  const postEvalUrlGate = checkUrl(currentUrl);
  if (postEvalUrlGate) return postEvalUrlGate;

  if (domGate?.reason === 'captcha_required') {
    return {
      required: true,
      reason: 'captcha_required',
      message: 'Обнаружен виджет CAPTCHA на странице hh.ru. Автоматический обход запрещён — пройдите проверку вручную.',
      url: currentUrl,
    };
  }
  if (domGate?.reason === 'two_factor_required') {
    return {
      required: true,
      reason: 'two_factor_required',
      message: 'Требуется код двухфакторной проверки (2FA) на hh.ru. Подтвердите вход вручную и обновите storageState.',
      url: currentUrl,
    };
  }
  if (domGate?.reason === 'login_required') {
    return {
      required: true,
      reason: 'login_required',
      message: 'На странице hh.ru запрошена авторизация. Войдите в аккаунт и обновите storageState.json.',
      url: currentUrl,
    };
  }

  return { required: false };
}

export interface ResumeSyncOutcomeCompleted {
  status: 'completed';
  actionKind: 'resume_create' | 'resume_update' | 'resume_sync';
  resumeId: string;
  title: string;
  url: string;
  summary: string;
}

export interface StepNeedsUserActionOutcome {
  status: 'needs_user_action';
  userAction: HhUserActionRequired;
}

export interface StepStoppedOutcome {
  status: 'stopped';
}

export type ResumeSyncOutcome = ResumeSyncOutcomeCompleted | StepNeedsUserActionOutcome | StepStoppedOutcome;

export interface DriverCommonOptions {
  baseUrl?: string;
  actionDelayMs?: number;
  signal?: AbortSignal;
  shouldStop?: () => Promise<boolean> | boolean;
}

export async function syncOrUpdateResume(
  page: Page,
  profile: Pick<HhDriverProfileSettings, 'targetRole' | 'profileText' | 'desiredSalary'>,
  llm: HhLlmClient,
  options?: DriverCommonOptions,
): Promise<ResumeSyncOutcome> {
  const baseUrl = (options?.baseUrl ?? 'https://hh.ru').replace(/\/+$/, '');
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (options?.shouldStop && await options.shouldStop()) {
    return { status: 'stopped' };
  }

  await page.goto(`${baseUrl}/applicant/resumes`, { waitUntil: 'domcontentloaded' });
  const gate1 = await detectUserActionRequired(page);
  if (gate1.required) return { status: 'needs_user_action', userAction: gate1 };

  const existingResumes = await evaluateOnStableDom(page, () => page.evaluate(() => {
    const items: Array<{ id: string; title: string; summary: string }> = [];
    const seen = new Set<string>();

    const cards = Array.from(document.querySelectorAll('[data-qa="resume"], [data-qa="resume-card"], .resume-card'));
    for (const card of cards) {
      const link = card.querySelector('a[href*="/resume/"]') as HTMLAnchorElement | null;
      const href = link?.getAttribute('href') || card.getAttribute('data-resume-id') || '';
      const idMatch = href.match(/\/resume\/([A-Za-z0-9_-]{1,128})/) ?? (card.getAttribute('data-resume-id') ? [null, card.getAttribute('data-resume-id')] : null);
      const id = idMatch?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const titleEl = card.querySelector('[data-qa="resume-title"]') ?? link;
      const summaryEl = card.querySelector('[data-qa="resume-summary"], .resume-summary');
      items.push({
        id,
        title: (titleEl?.textContent ?? '').trim() || `Резюме ${id}`,
        summary: (summaryEl?.textContent ?? '').trim(),
      });
    }

    if (items.length === 0) {
      for (const link of Array.from(document.querySelectorAll('a[href*="/resume/"]'))) {
        const href = link.getAttribute('href') || '';
        const id = href.match(/\/resume\/([A-Za-z0-9_-]{1,128})/)?.[1];
        if (!id || id === 'new' || seen.has(id)) continue;
        seen.add(id);
        items.push({
          id,
          title: (link.textContent ?? '').trim() || `Резюме ${id}`,
          summary: '',
        });
      }
    }
    return items;
  }));

  const targetLower = profile.targetRole.trim().toLowerCase();
  const matched = (targetLower
    ? existingResumes.find((r) => r.title.toLowerCase().includes(targetLower))
    : undefined) ?? existingResumes[0];

  const generated = await llm.generateOrAdaptResume(
    {
      targetRole: profile.targetRole,
      profileText: profile.profileText,
      desiredSalary: profile.desiredSalary,
      existingResumeTitle: matched?.title,
      existingResumeSummary: matched?.summary,
    },
    signal,
  );

  if (options?.shouldStop && await options.shouldStop()) {
    return { status: 'stopped' };
  }

  if (matched) {
    await politeDelay(options?.actionDelayMs ?? 300, signal);
    await page.goto(`${baseUrl}/resume/${encodeURIComponent(matched.id)}`, { waitUntil: 'domcontentloaded' });
    const gate2 = await detectUserActionRequired(page);
    if (gate2.required) return { status: 'needs_user_action', userAction: gate2 };

    const titleInput = page.locator('input[name="title"], [data-qa="resume-title-input"]').first();
    const summaryInput = page.locator('textarea[name="summary"], [data-qa="resume-about-input"], textarea[name="skills_description"]').first();
    const skillsInput = page.locator('input[name="skills"], [data-qa="resume-skills-input"]').first();
    const submitBtn = page.locator('button[data-qa="resume-submit"], form[data-qa="resume-edit-form"] button[type="submit"], form button[type="submit"]').first();

    let edited = false;
    if (await titleInput.isVisible().catch(() => false)) {
      await titleInput.fill(generated.title);
      edited = true;
    }
    if (await summaryInput.isVisible().catch(() => false)) {
      await summaryInput.fill(generated.summary);
      edited = true;
    }
    if (await skillsInput.isVisible().catch(() => false)) {
      await skillsInput.fill(generated.skills.join(', '));
      edited = true;
    }

    if (edited && await submitBtn.isVisible().catch(() => false)) {
      const clicked = await clickAndSettle(page, () => submitBtn.click(), {
        signal,
        shouldStop: options?.shouldStop,
      });
      if (!clicked) return { status: 'stopped' };

      const gateAfterSave = await detectUserActionRequired(page);
      if (gateAfterSave.required) return { status: 'needs_user_action', userAction: gateAfterSave };
      return {
        status: 'completed',
        actionKind: 'resume_update',
        resumeId: matched.id,
        title: generated.title,
        url: `${baseUrl}/resume/${matched.id}`,
        summary: `Резюме «${generated.title}» адаптировано и обновлено (${generated.skills.slice(0, 5).join(', ')})`,
      };
    }

    const refreshBtn = page.locator('button[data-qa="resume-update-button"], [data-qa="resume-refresh-button"]').first();
    if (await refreshBtn.isVisible().catch(() => false)) {
      const clicked = await clickAndSettle(page, () => refreshBtn.click(), {
        signal,
        shouldStop: options?.shouldStop,
      });
      if (!clicked) return { status: 'stopped' };

      const gateAfterRefresh = await detectUserActionRequired(page);
      if (gateAfterRefresh.required) return { status: 'needs_user_action', userAction: gateAfterRefresh };
      return {
        status: 'completed',
        actionKind: 'resume_update',
        resumeId: matched.id,
        title: matched.title,
        url: `${baseUrl}/resume/${matched.id}`,
        summary: `Дата публикации резюме «${matched.title}» поднята в поиске`,
      };
    }

    return {
      status: 'completed',
      actionKind: 'resume_sync',
      resumeId: matched.id,
      title: matched.title,
      url: `${baseUrl}/resume/${matched.id}`,
      summary: `Резюме «${matched.title}» синхронизировано`,
    };
  }

  // No existing resume found -> create a new resume
  await politeDelay(options?.actionDelayMs ?? 300, signal);
  await page.goto(`${baseUrl}/applicant/resumes/new`, { waitUntil: 'domcontentloaded' });
  const gateCreate = await detectUserActionRequired(page);
  if (gateCreate.required) return { status: 'needs_user_action', userAction: gateCreate };

  const titleInput = page.locator('input[name="title"], [data-qa="resume-title-input"]').first();
  const summaryInput = page.locator('textarea[name="summary"], [data-qa="resume-about-input"]').first();
  const skillsInput = page.locator('input[name="skills"], [data-qa="resume-skills-input"]').first();
  const salaryInput = page.locator('input[name="salary"], [data-qa="resume-salary-input"]').first();
  const submitBtn = page.locator('button[data-qa="resume-submit"], form button[type="submit"]').first();

  if (await titleInput.isVisible().catch(() => false)) {
    await titleInput.fill(generated.title);
  }
  if (await summaryInput.isVisible().catch(() => false)) {
    await summaryInput.fill(generated.summary);
  }
  if (await skillsInput.isVisible().catch(() => false)) {
    await skillsInput.fill(generated.skills.join(', '));
  }
  if (profile.desiredSalary !== null && await salaryInput.isVisible().catch(() => false)) {
    await salaryInput.fill(String(profile.desiredSalary));
  }

  if (await submitBtn.isVisible().catch(() => false)) {
    const clicked = await clickAndSettle(page, () => submitBtn.click(), {
      signal,
      shouldStop: options?.shouldStop,
    });
    if (!clicked) return { status: 'stopped' };
  }

  const gateAfterCreate = await detectUserActionRequired(page);
  if (gateAfterCreate.required) return { status: 'needs_user_action', userAction: gateAfterCreate };

  const createdId = page.url().match(/\/resume\/([A-Za-z0-9_-]{1,128})/)?.[1]
    ?? await page.locator('[data-qa="resume-id"]').first().getAttribute('data-resume-id').catch(() => null)
    ?? 'created-resume';

  return {
    status: 'completed',
    actionKind: 'resume_create',
    resumeId: createdId,
    title: generated.title,
    url: `${baseUrl}/resume/${createdId}`,
    summary: `Создано резюме «${generated.title}» (${generated.skills.slice(0, 5).join(', ')})`,
  };
}

export interface AppliedVacancyRecord {
  vacancyId: string;
  title: string;
  companyName: string;
  url: string;
  coverLetter: string;
}

export interface SearchAndApplyOptions extends DriverCommonOptions {
  resumeId?: string;
  onApplied?: (record: AppliedVacancyRecord) => Promise<{ accepted: boolean; shouldStop?: boolean; budgetExhausted?: boolean }>;
}

export type SearchAndApplyOutcome =
  | {
    status: 'completed';
    applied: AppliedVacancyRecord[];
    skipped: number;
    budgetExhausted: boolean;
  }
  | {
    status: 'needs_user_action';
    applied: AppliedVacancyRecord[];
    skipped: number;
    userAction: HhUserActionRequired;
  };

export async function searchAndApplyVacancies(
  page: Page,
  settings: HhDriverProfileSettings,
  alreadyAppliedIds: ReadonlySet<string> | readonly string[],
  remainingBudget: number,
  llm: HhLlmClient,
  options?: SearchAndApplyOptions,
): Promise<SearchAndApplyOutcome> {
  const applied: AppliedVacancyRecord[] = [];
  let skipped = 0;
  if (remainingBudget <= 0) {
    return { status: 'completed', applied, skipped, budgetExhausted: true };
  }

  const baseUrl = (options?.baseUrl ?? 'https://hh.ru').replace(/\/+$/, '');
  const signal = options?.signal;
  const appliedSet = new Set<string>(alreadyAppliedIds);
  const query = (settings.searchQuery.trim() || settings.targetRole.trim() || 'Разработчик').slice(0, 200);
  const excludedLower = settings.excludedTerms.map((t) => t.trim().toLowerCase()).filter(Boolean);

  const searchUrl = new URL(`${baseUrl}/search/vacancy`);
  searchUrl.searchParams.set('text', query);
  if (settings.desiredSalary !== null && settings.desiredSalary > 0) {
    searchUrl.searchParams.set('salary', String(settings.desiredSalary));
  }

  signal?.throwIfAborted();
  await page.goto(searchUrl.toString(), { waitUntil: 'domcontentloaded' });
  const gateSearch = await detectUserActionRequired(page);
  if (gateSearch.required) {
    return { status: 'needs_user_action', applied, skipped, userAction: gateSearch };
  }

  const rawCandidates = await evaluateOnStableDom(page, () => page.evaluate((originBase: string) => {
    const cards = Array.from(document.querySelectorAll('[data-qa="vacancy-serp__vacancy"]'));
    return cards.slice(0, 50).map((card) => {
      const titleLink = card.querySelector(
        'a[data-qa="serp-item__title"], a[data-qa="vacancy-serp__vacancy-title"], a[href*="/vacancy/"]',
      ) as HTMLAnchorElement | null;
      const href = titleLink?.getAttribute('href') ?? '';
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(href, originBase);
      } catch {
        parsedUrl = null;
      }
      const id = parsedUrl?.pathname.match(/^\/vacancy\/([0-9A-Za-z_-]{1,32})/)?.[1] ?? '';
      const title = (titleLink?.textContent ?? '').trim();
      const company = (card.querySelector('[data-qa="vacancy-serp__vacancy-employer"]')?.textContent ?? '').trim();
      const snippet = [
        card.querySelector('[data-qa="vacancy-serp__vacancy_snippet_responsibility"]')?.textContent ?? '',
        card.querySelector('[data-qa="vacancy-serp__vacancy_snippet_requirement"]')?.textContent ?? '',
      ].join(' ').trim();
      const alreadyResponded = Boolean(
        card.querySelector('[data-qa="vacancy-serp__vacancy_aquainted"], [data-qa="vacancy-response-link-view-topic"]')
        || /вы откликнулись/i.test(card.textContent ?? ''),
      );
      return {
        id,
        rawHref: parsedUrl?.toString() ?? '',
        title,
        company: company || 'Работодатель',
        snippet,
        alreadyResponded,
        url: id ? `${originBase}/vacancy/${id}` : '',
      };
    }).filter((item) => Boolean(item.id && item.title));
  }, baseUrl));

  const candidates = rawCandidates.filter((item) => isAllowedNavigationUrl(item.rawHref, baseUrl));
  let budgetLeft = remainingBudget;

  for (const vacancy of candidates) {
    signal?.throwIfAborted();
    if (budgetLeft <= 0) {
      return { status: 'completed', applied, skipped, budgetExhausted: true };
    }
    if (options?.shouldStop && await options.shouldStop()) {
      return { status: 'completed', applied, skipped, budgetExhausted: false };
    }

    if (vacancy.alreadyResponded || appliedSet.has(vacancy.id)) {
      skipped++;
      continue;
    }

    const combinedText = `${vacancy.title} ${vacancy.company} ${vacancy.snippet}`.toLowerCase();
    if (excludedLower.some((term) => combinedText.includes(term))) {
      skipped++;
      continue;
    }

    await politeDelay(options?.actionDelayMs ?? 300, signal);

    const coverLetter = await llm.generateCoverLetter(
      {
        targetRole: settings.targetRole || query,
        profileText: settings.profileText,
        vacancyTitle: vacancy.title,
        companyName: vacancy.company,
        vacancySnippet: vacancy.snippet,
      },
      signal,
    );

    if (options?.shouldStop && await options.shouldStop()) {
      return { status: 'completed', applied, skipped, budgetExhausted: false };
    }

    const responseUrl = `${baseUrl}/applicant/vacancy_response?vacancyId=${encodeURIComponent(vacancy.id)}`;
    await page.goto(responseUrl, { waitUntil: 'domcontentloaded' });

    const gateResponse = await detectUserActionRequired(page);
    if (gateResponse.required) {
      return { status: 'needs_user_action', applied, skipped, userAction: gateResponse };
    }

    const hasEmployerQuestions = await page.locator(
      '[data-qa="vacancy-response-question"], [data-qa="vacancy-response-test"]',
    ).first().isVisible().catch(() => false);
    if (hasEmployerQuestions) {
      skipped++;
      continue;
    }

    const resumeSelect = page.locator('select[name="resumeId"], [data-qa="resume-select"]').first();
    if (options?.resumeId && await resumeSelect.isVisible().catch(() => false)) {
      await resumeSelect.selectOption(options.resumeId).catch(() => undefined);
    }

    const letterToggle = page.locator(
      '[data-qa="vacancy-response-letter-toggle"], button:has-text("Сопроводительное письмо")',
    ).first();
    const letterTextarea = page.locator(
      'textarea[name="letter"], [data-qa="vacancy-response-popup-form-letter-input"], form textarea',
    ).first();

    if (!(await letterTextarea.isVisible().catch(() => false)) && await letterToggle.isVisible().catch(() => false)) {
      await letterToggle.click();
    }

    if (await letterTextarea.isVisible().catch(() => false)) {
      await letterTextarea.fill(coverLetter);
    }

    const submitButton = page.locator(
      'button[data-qa="vacancy-response-submit-popup"], button[data-qa="vacancy-response-letter-submit"], form button[type="submit"]',
    ).first();

    if (!(await submitButton.isVisible().catch(() => false))) {
      skipped++;
      continue;
    }

    const clicked = await clickAndSettle(page, () => submitButton.click(), {
      signal,
      shouldStop: options?.shouldStop,
    });
    if (!clicked) {
      return { status: 'completed', applied, skipped, budgetExhausted: false };
    }

    const gateAfterSubmit = await detectUserActionRequired(page);
    if (gateAfterSubmit.required) {
      return { status: 'needs_user_action', applied, skipped, userAction: gateAfterSubmit };
    }

    const confirmed = await evaluateOnStableDom(page, () => page.evaluate(() => {
      const successMarker = document.querySelector('[data-qa="vacancy-response-success"]');
      if (successMarker && /отклик отправлен|вы откликнулись|ваш отклик отправлен/i.test(successMarker.textContent ?? '')) {
        return true;
      }
      return /отклик отправлен|вы откликнулись/i.test(document.body?.innerText ?? '');
    }));

    if (!confirmed) {
      skipped++;
      continue;
    }

    const record: AppliedVacancyRecord = {
      vacancyId: vacancy.id,
      title: vacancy.title,
      companyName: vacancy.company,
      url: vacancy.url,
      coverLetter,
    };

    if (options?.onApplied) {
      const persisted = await options.onApplied(record);
      if (persisted.shouldStop) {
        return { status: 'completed', applied, skipped, budgetExhausted: false };
      }
      if (persisted.budgetExhausted) {
        return { status: 'completed', applied, skipped, budgetExhausted: true };
      }
      if (!persisted.accepted) {
        skipped++;
        continue;
      }
    }

    applied.push(record);
    appliedSet.add(vacancy.id);
    budgetLeft--;
  }

  return {
    status: 'completed',
    applied,
    skipped,
    budgetExhausted: budgetLeft <= 0,
  };
}

export interface RepliedChatRecord {
  negotiationId: string;
  lastMessageHash: string;
  vacancyTitle: string;
  companyName: string;
  url: string;
  replyText: string;
}

export interface ReplyToChatsOptions extends DriverCommonOptions {
  onReplied?: (record: RepliedChatRecord) => Promise<{ accepted: boolean; shouldStop?: boolean; budgetExhausted?: boolean }>;
}

export type ReplyToChatsOutcome =
  | {
    status: 'completed';
    replied: RepliedChatRecord[];
    skipped: number;
    budgetExhausted: boolean;
  }
  | {
    status: 'needs_user_action';
    replied: RepliedChatRecord[];
    skipped: number;
    userAction: HhUserActionRequired;
  };

export async function replyToRecruiterChats(
  page: Page,
  settings: HhDriverProfileSettings,
  repliedKeys: ReadonlySet<string> | readonly string[],
  remainingBudget: number,
  llm: HhLlmClient,
  options?: ReplyToChatsOptions,
): Promise<ReplyToChatsOutcome> {
  const replied: RepliedChatRecord[] = [];
  let skipped = 0;
  if (remainingBudget <= 0) {
    return { status: 'completed', replied, skipped, budgetExhausted: true };
  }

  const baseUrl = (options?.baseUrl ?? 'https://hh.ru').replace(/\/+$/, '');
  const signal = options?.signal;
  const seenKeys = new Set<string>(repliedKeys);

  signal?.throwIfAborted();
  await page.goto(`${baseUrl}/applicant/negotiations`, { waitUntil: 'domcontentloaded' });
  const gateList = await detectUserActionRequired(page);
  if (gateList.required) {
    return { status: 'needs_user_action', replied, skipped, userAction: gateList };
  }

  const rawThreads = await evaluateOnStableDom(page, () => page.evaluate((originBase: string) => {
    const rows = Array.from(document.querySelectorAll(
      '[data-qa="negotiations-item"], [data-qa="chatik-chat-item"], .negotiation-item',
    ));
    return rows.slice(0, 40).map((row) => {
      const link = (row.querySelector('a[href*="/negotiations/"], a[href*="/chat/"]') ?? (row.tagName === 'A' ? row : null)) as HTMLAnchorElement | null;
      const href = link?.getAttribute('href') ?? '';
      let fullUrl = '';
      try {
        fullUrl = href ? new URL(href, originBase).toString() : '';
      } catch {
        fullUrl = '';
      }
      const idAttr = row.getAttribute('data-negotiation-id')
        || fullUrl.match(/(?:negotiations\/item\/|chat\/|topicId=)([A-Za-z0-9_-]{1,128})/)?.[1]
        || '';
      const vacancyTitle = (
        row.querySelector('[data-qa="negotiations-item-vacancy"], [data-qa="chatik-chat-vacancy"]')?.textContent
        ?? link?.textContent
        ?? ''
      ).trim();
      const companyName = (
        row.querySelector('[data-qa="negotiations-item-company"], [data-qa="chatik-chat-employer"]')?.textContent
        ?? ''
      ).trim() || 'Работодатель';
      const unread = Boolean(
        row.getAttribute('data-unread') === 'true'
        || row.querySelector('[data-qa="negotiations-item-unread"], [data-qa="chatik-unread-badge"], .unread-badge'),
      );
      return {
        negotiationId: idAttr,
        vacancyTitle: vacancyTitle || 'Вакансия',
        companyName,
        url: fullUrl,
        unread,
      };
    }).filter((t) => Boolean(t.negotiationId && t.url));
  }, baseUrl));

  // Enforce strict origin check to block cross-origin / internal SSRF links
  const threads = rawThreads.filter((t) => isAllowedNavigationUrl(t.url, baseUrl));
  skipped += rawThreads.length - threads.length;

  // Prioritize unread chats first
  threads.sort((a, b) => Number(b.unread) - Number(a.unread));

  let budgetLeft = remainingBudget;

  for (const thread of threads) {
    signal?.throwIfAborted();
    if (budgetLeft <= 0) {
      return { status: 'completed', replied, skipped, budgetExhausted: true };
    }
    if (options?.shouldStop && await options.shouldStop()) {
      return { status: 'completed', replied, skipped, budgetExhausted: false };
    }
    if (!isAllowedNavigationUrl(thread.url, baseUrl)) {
      skipped++;
      continue;
    }

    await politeDelay(options?.actionDelayMs ?? 300, signal);
    await page.goto(thread.url, { waitUntil: 'domcontentloaded' });

    const gateChat = await detectUserActionRequired(page);
    if (gateChat.required) {
      return { status: 'needs_user_action', replied, skipped, userAction: gateChat };
    }

    const messages = await evaluateOnStableDom(page, () => page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll(
        '[data-qa="chatik-message"], [data-qa="negotiation-message"], .chat-message',
      ));
      return nodes.map((node) => {
        const authorAttr = node.getAttribute('data-author') || node.getAttribute('data-qa') || '';
        const isApplicant = authorAttr.includes('applicant')
          || authorAttr.includes('mine')
          || node.classList.contains('message-applicant');
        const text = (node.querySelector('[data-qa="chat-message-text"], .message-text')?.textContent ?? node.textContent ?? '').trim();
        return {
          role: isApplicant ? 'applicant' as const : 'employer' as const,
          text,
        };
      }).filter((m) => m.text.length > 0);
    }));

    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== 'employer') {
      skipped++;
      continue;
    }

    const lastMessageHash = hashRecruiterMessage(thread.negotiationId, lastMessage.text);
    const dedupKey = `${thread.negotiationId}:${lastMessageHash}`;
    if (seenKeys.has(dedupKey)) {
      skipped++;
      continue;
    }

    const recruiterMessages = messages.filter((m) => m.role === 'employer').map((m) => m.text);
    const replyText = await llm.generateChatReply(
      {
        targetRole: settings.targetRole,
        profileText: settings.profileText,
        vacancyTitle: thread.vacancyTitle,
        companyName: thread.companyName,
        recruiterMessages,
      },
      signal,
    );

    if (options?.shouldStop && await options.shouldStop()) {
      return { status: 'completed', replied, skipped, budgetExhausted: false };
    }

    const chatInput = page.locator(
      'textarea[data-qa="chatik-new-message-text"], textarea[name="message"], [data-qa="chat-input"], form textarea',
    ).first();
    const sendBtn = page.locator(
      'button[data-qa="chatik-do-send"], button[data-qa="chat-send"], form button[type="submit"]',
    ).first();

    if (!(await chatInput.isVisible().catch(() => false)) || !(await sendBtn.isVisible().catch(() => false))) {
      skipped++;
      continue;
    }

    await chatInput.fill(replyText);
    const clicked = await clickAndSettle(page, () => sendBtn.click(), {
      signal,
      shouldStop: options?.shouldStop,
    });
    if (!clicked) {
      return { status: 'completed', replied, skipped, budgetExhausted: false };
    }

    const gateAfterSend = await detectUserActionRequired(page);
    if (gateAfterSend.required) {
      return { status: 'needs_user_action', replied, skipped, userAction: gateAfterSend };
    }

    const record: RepliedChatRecord = {
      negotiationId: thread.negotiationId,
      lastMessageHash,
      vacancyTitle: thread.vacancyTitle,
      companyName: thread.companyName,
      url: thread.url,
      replyText,
    };

    if (options?.onReplied) {
      const persisted = await options.onReplied(record);
      if (persisted.shouldStop) {
        return { status: 'completed', replied, skipped, budgetExhausted: false };
      }
      if (persisted.budgetExhausted) {
        return { status: 'completed', replied, skipped, budgetExhausted: true };
      }
      if (!persisted.accepted) {
        skipped++;
        continue;
      }
    }

    replied.push(record);
    seenKeys.add(dedupKey);
    budgetLeft--;
  }

  return {
    status: 'completed',
    replied,
    skipped,
    budgetExhausted: budgetLeft <= 0,
  };
}
