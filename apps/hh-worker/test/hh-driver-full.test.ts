import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadHhWorkerConfig } from '../src/config.js';
import { isAllowedNavigationUrl } from '../src/hh-driver.js';
import { classifyWorkerError, HhWorker, type ClaimedWorkerJob, type RecordActionRequest } from '../src/worker.js';

interface FakeHhStandState {
  requiredCookieValue: string;
  postDelayMs: number;
  ssrfTrapUrl: string;
  captchaArmedOnApply: boolean;
  captchaArmedOnApplyPost: boolean;
  twoFactorArmedOnChats: boolean;
  captchaPageTouches: number;
  resumes: Array<{ id: string; title: string; summary: string; skills: string }>;
  vacancies: Array<{ id: string; title: string; company: string; snippet: string; applied: boolean }>;
  submittedResponses: Array<{ vacancyId: string; resumeId: string; letter: string }>;
  chats: Array<{
    negotiationId: string;
    vacancyTitle: string;
    companyName: string;
    unread: boolean;
    messages: Array<{ role: 'employer' | 'applicant'; text: string }>;
  }>;
}

function readFormBody(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function startFakeHhServer(state: FakeHhStandState) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cookieHeader = req.headers.cookie ?? '';
    const isAuthenticated = cookieHeader.includes(`hhtoken=${state.requiredCookieValue}`);

    if (req.method === 'POST' && state.postDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.postDelayMs));
    }

    if (!isAuthenticated && url.pathname !== '/account/login') {
      res.writeHead(302, { Location: '/account/login' }).end();
      return;
    }

    if (url.pathname === '/account/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Вход в личный кабинет</h1>
          <form action="/account/login" method="post">
            <input name="username" type="text">
            <input name="password" type="password">
            <button data-qa="account-login-submit" type="submit">Войти</button>
          </form>
        </body></html>`);
      return;
    }

    if (url.pathname === '/captcha') {
      if (req.method === 'POST') {
        state.captchaPageTouches++;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Подтвердите, что вы не робот</h1>
          <div data-qa="captcha-widget" data-sitekey="test-sitekey-001">CAPTCHA challenge</div>
          <form action="/captcha" method="post">
            <button id="captcha-submit" type="submit">Отправить капчу</button>
          </form>
        </body></html>`);
      return;
    }

    // 1. Resumes list
    if (url.pathname === '/applicant/resumes' && req.method === 'GET') {
      const cards = state.resumes.map((r) => `
        <div data-qa="resume" data-resume-id="${escapeHtml(r.id)}">
          <a data-qa="resume-title" href="/resume/${escapeHtml(r.id)}">${escapeHtml(r.title)}</a>
          <p data-qa="resume-summary">${escapeHtml(r.summary)}</p>
        </div>
      `).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Мои резюме</h1>
          ${cards}
          <a data-qa="create-resume" href="/applicant/resumes/new">Создать резюме</a>
        </body></html>`);
      return;
    }

    // Create new resume
    if (url.pathname === '/applicant/resumes/new') {
      if (req.method === 'POST') {
        const form = await readFormBody(req);
        const newId = `res-${state.resumes.length + 101}`;
        state.resumes.push({
          id: newId,
          title: form.get('title') ?? 'Без названия',
          summary: form.get('summary') ?? '',
          skills: form.get('skills') ?? '',
        });
        res.writeHead(302, { Location: `/resume/${newId}` }).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Новое резюме</h1>
          <form method="post" action="/applicant/resumes/new">
            <input name="title" data-qa="resume-title-input" value="">
            <textarea name="summary" data-qa="resume-about-input"></textarea>
            <input name="skills" data-qa="resume-skills-input" value="">
            <input name="salary" data-qa="resume-salary-input" value="">
            <button data-qa="resume-submit" type="submit">Сохранить резюме</button>
          </form>
        </body></html>`);
      return;
    }

    // View / Edit resume
    const resumeMatch = url.pathname.match(/^\/resume\/([A-Za-z0-9_-]+)$/);
    if (resumeMatch) {
      const resumeId = resumeMatch[1]!;
      const existing = state.resumes.find((r) => r.id === resumeId);
      if (!existing) {
        res.writeHead(404).end('Not found');
        return;
      }
      if (req.method === 'POST') {
        const form = await readFormBody(req);
        existing.title = form.get('title') || existing.title;
        existing.summary = form.get('summary') || existing.summary;
        existing.skills = form.get('skills') || existing.skills;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Редактирование резюме</h1>
          <form data-qa="resume-edit-form" method="post" action="/resume/${escapeHtml(existing.id)}">
            <input name="title" data-qa="resume-title-input" value="${escapeHtml(existing.title)}">
            <textarea name="summary" data-qa="resume-about-input">${escapeHtml(existing.summary)}</textarea>
            <input name="skills" data-qa="resume-skills-input" value="${escapeHtml(existing.skills)}">
            <button data-qa="resume-submit" type="submit">Сохранить</button>
          </form>
        </body></html>`);
      return;
    }

    // 2. Search vacancies
    if (url.pathname === '/search/vacancy' && req.method === 'GET') {
      const cards = state.vacancies.map((v) => `
        <div data-qa="vacancy-serp__vacancy">
          <a data-qa="serp-item__title" href="/vacancy/${escapeHtml(v.id)}">${escapeHtml(v.title)}</a>
          <span data-qa="vacancy-serp__vacancy-employer">${escapeHtml(v.company)}</span>
          <div data-qa="vacancy-serp__vacancy_snippet_requirement">${escapeHtml(v.snippet)}</div>
          ${v.applied ? '<span data-qa="vacancy-serp__vacancy_aquainted">Вы откликнулись</span>' : ''}
        </div>
      `).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Поиск вакансий</h1>
          ${cards}
        </body></html>`);
      return;
    }

    // Vacancy response
    if (url.pathname === '/applicant/vacancy_response') {
      if (state.captchaArmedOnApply) {
        res.writeHead(302, { Location: '/captcha' }).end();
        return;
      }
      const vacancyId = url.searchParams.get('vacancyId') ?? '';
      if (req.method === 'POST') {
        if (state.captchaArmedOnApplyPost) {
          res.writeHead(302, { Location: '/captcha' }).end();
          return;
        }
        const form = await readFormBody(req);
        const targetVacancy = state.vacancies.find((v) => v.id === vacancyId);
        if (targetVacancy) targetVacancy.applied = true;
        state.submittedResponses.push({
          vacancyId,
          resumeId: form.get('resumeId') ?? '',
          letter: form.get('letter') ?? '',
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
          <html><body>
            <main>
              <p data-qa="vacancy-response-success">Отклик отправлен</p>
            </main>
          </body></html>`);
        return;
      }

      const options = state.resumes.map(
        (r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title)}</option>`,
      ).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <main>
            <h1>Отклик на вакансию</h1>
            <form method="post" action="/applicant/vacancy_response?vacancyId=${escapeHtml(vacancyId)}">
              <select name="resumeId" data-qa="resume-select">${options}</select>
              <textarea name="letter" data-qa="vacancy-response-popup-form-letter-input"></textarea>
              <button data-qa="vacancy-response-submit-popup" type="submit">Откликнуться</button>
            </form>
          </main>
        </body></html>`);
      return;
    }

    // 3. Negotiations list
    if (url.pathname === '/applicant/negotiations' && req.method === 'GET') {
      if (state.twoFactorArmedOnChats) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
          <html><body>
            <h1>Двухфакторная проверка</h1>
            <input data-qa="otp-code-input" name="otpCode" placeholder="Код из SMS">
          </body></html>`);
        return;
      }
      const items = state.chats.map((c) => `
        <div data-qa="negotiations-item" data-negotiation-id="${escapeHtml(c.negotiationId)}" data-unread="${c.unread ? 'true' : 'false'}">
          <a href="/applicant/negotiations/item/${escapeHtml(c.negotiationId)}">
            <span data-qa="negotiations-item-vacancy">${escapeHtml(c.vacancyTitle)}</span>
          </a>
          <span data-qa="negotiations-item-company">${escapeHtml(c.companyName)}</span>
          ${c.unread ? '<span data-qa="negotiations-item-unread">1</span>' : ''}
        </div>
      `).join('\n');
      const ssrfItem = state.ssrfTrapUrl ? `
        <div data-qa="negotiations-item" data-negotiation-id="neg-ssrf-trap" data-unread="true">
          <a href="${escapeHtml(state.ssrfTrapUrl)}">
            <span data-qa="negotiations-item-vacancy">Malicious Cross-Origin Chat</span>
          </a>
          <span data-qa="negotiations-item-company">EvilOrigin</span>
          <span data-qa="negotiations-item-unread">1</span>
        </div>
      ` : '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Отклики и приглашения</h1>
          ${ssrfItem}
          ${items}
        </body></html>`);
      return;
    }

    // Chat thread
    const chatMatch = url.pathname.match(/^\/applicant\/negotiations\/item\/([A-Za-z0-9_-]+)$/);
    if (chatMatch) {
      const negId = chatMatch[1]!;
      const chat = state.chats.find((c) => c.negotiationId === negId);
      if (!chat) {
        res.writeHead(404).end('Chat not found');
        return;
      }
      if (req.method === 'POST') {
        const form = await readFormBody(req);
        const text = (form.get('message') ?? '').trim();
        if (text) {
          chat.messages.push({ role: 'applicant', text });
          chat.unread = false;
        }
      }
      const bubbles = chat.messages.map((m) => `
        <div data-qa="chatik-message" data-author="${m.role}">
          <span data-qa="chat-message-text">${escapeHtml(m.text)}</span>
        </div>
      `).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <html><body>
          <h1>Чат по вакансии ${escapeHtml(chat.vacancyTitle)}</h1>
          <div id="messages">${bubbles}</div>
          <form method="post" action="/applicant/negotiations/item/${escapeHtml(chat.negotiationId)}">
            <textarea name="message" data-qa="chatik-new-message-text"></textarea>
            <button data-qa="chatik-do-send" type="submit">Отправить</button>
          </form>
        </body></html>`);
      return;
    }

    res.writeHead(404).end('Not found');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake HH stand');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startFakeLlmServer() {
  const calls: Array<{ system: string; user: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const auth = req.headers.authorization ?? '';
    if (auth !== 'Bearer test-llm-key') {
      res.writeHead(401).end();
      return;
    }
    const body = await readJsonBody(req);
    const messages = (body.messages as Array<{ role: string; content: string }>) ?? [];
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const userRaw = messages.find((m) => m.role === 'user')?.content ?? '{}';
    const user = JSON.parse(userRaw) as Record<string, unknown>;
    calls.push({ system, user });

    let replyContent: string;
    if (system.includes('JSON-объект вида')) {
      replyContent = JSON.stringify({
        title: String(user.targetRole || 'Senior TypeScript Backend Engineer'),
        summary: `Адаптированное LLM-резюме: ${String(user.profileText || '')}`,
        skills: ['TypeScript', 'Node.js', 'PostgreSQL', 'Playwright'],
      });
    } else if (system.includes('сопроводительное письмо')) {
      replyContent = `Здравствуйте, ${String(user.companyName)}! Откликаюсь на позицию «${String(user.vacancyTitle)}». Опыт: TypeScript, Node.js, PostgreSQL.`;
    } else {
      replyContent = `Добрый день, ${String(user.companyName)}! Спасибо за приглашение по вакансии «${String(user.vacancyTitle)}». Готов созвониться завтра в 15:00 МСК.`;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: replyContent } }],
    }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake LLM server');
  return {
    apiUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface FakeCoreHubState {
  workerSecret: string;
  userId: string;
  storageState: ClaimedWorkerJob['storageState'];
  settings: ClaimedWorkerJob['settings'];
  resumesUsed: number;
  appliesUsed: number;
  chatRepliesUsed: number;
  appliedVacancyIds: Set<string>;
  repliedChatKeys: Set<string>;
  queuedJobType: ClaimedWorkerJob['jobType'] | null;
  activeJob: { id: string; leaseToken: string; jobType: ClaimedWorkerJob['jobType'] } | null;
  lastOutcome:
    | { status: 'completed' }
    | { status: 'needs_user_action'; reason: string; message: string; targetUrl?: string | null }
    | { status: 'failed'; errorCode: string; errorMessage: string }
    | null;
  recordedActions: RecordActionRequest[];
}

async function startFakeCoreInternalServer(hub: FakeCoreHubState) {
  const server = createServer(async (req, res) => {
    if (req.headers['x-hh-worker-secret'] !== hub.workerSecret) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const body = await readJsonBody(req);
    const send = (payload: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    };

    if (req.url === '/internal/hh-worker/claim') {
      if (!hub.queuedJobType) {
        send({ job: null });
        return;
      }
      const jobType = hub.queuedJobType;
      hub.queuedJobType = null;
      const id = randomUUID();
      const leaseToken = randomUUID();
      hub.activeJob = { id, leaseToken, jobType };
      const job: ClaimedWorkerJob = {
        id,
        leaseToken,
        userId: hub.userId,
        jobType,
        storageState: hub.storageState,
        settings: hub.settings,
        budgets: {
          remainingResumes: Math.max(0, hub.settings.dailyResumeLimit - hub.resumesUsed),
          remainingApplies: Math.max(0, hub.settings.dailyApplyLimit - hub.appliesUsed),
          remainingChatReplies: Math.max(0, hub.settings.dailyChatReplyLimit - hub.chatRepliesUsed),
        },
        appliedVacancyIds: [...hub.appliedVacancyIds],
        repliedChatKeys: [...hub.repliedChatKeys],
      };
      send({ job });
      return;
    }

    if (req.url === '/internal/hh-worker/heartbeat') {
      const ok = Boolean(hub.activeJob && hub.activeJob.id === body.jobId && hub.activeJob.leaseToken === body.leaseToken);
      send({ accepted: ok, shouldStop: !ok });
      return;
    }

    if (req.url === '/internal/hh-worker/record-action') {
      const action = body as unknown as RecordActionRequest;
      hub.recordedActions.push(action);

      if (action.actionKind === 'vacancy_apply') {
        if (hub.appliesUsed >= hub.settings.dailyApplyLimit) {
          send({ accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false });
          return;
        }
        if (action.vacancyId && hub.appliedVacancyIds.has(action.vacancyId)) {
          send({ accepted: false, shouldStop: false, budgetExhausted: false, duplicate: true });
          return;
        }
        if (action.vacancyId) hub.appliedVacancyIds.add(action.vacancyId);
        hub.appliesUsed++;
      } else if (action.actionKind === 'chat_reply') {
        if (hub.chatRepliesUsed >= hub.settings.dailyChatReplyLimit) {
          send({ accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false });
          return;
        }
        const key = `${action.negotiationId ?? ''}:${action.lastMessageHash ?? ''}`;
        if (hub.repliedChatKeys.has(key)) {
          send({ accepted: false, shouldStop: false, budgetExhausted: false, duplicate: true });
          return;
        }
        hub.repliedChatKeys.add(key);
        hub.chatRepliesUsed++;
      } else {
        if (hub.resumesUsed >= hub.settings.dailyResumeLimit) {
          send({ accepted: false, shouldStop: false, budgetExhausted: true, duplicate: false });
          return;
        }
        hub.resumesUsed++;
      }

      send({ accepted: true, shouldStop: false, budgetExhausted: false, duplicate: false });
      return;
    }

    if (req.url === '/internal/hh-worker/pause-user-action') {
      hub.activeJob = null;
      hub.lastOutcome = {
        status: 'needs_user_action',
        reason: String(body.reason),
        message: String(body.message),
        targetUrl: (body.targetUrl as string | null | undefined) ?? null,
      };
      send({ accepted: true });
      return;
    }

    if (req.url === '/internal/hh-worker/complete') {
      hub.activeJob = null;
      hub.lastOutcome = { status: 'completed' };
      send({ accepted: true });
      return;
    }

    if (req.url === '/internal/hh-worker/fail') {
      hub.activeJob = null;
      hub.lastOutcome = {
        status: 'failed',
        errorCode: String(body.errorCode),
        errorMessage: String(body.errorMessage),
      };
      send({ accepted: true });
      return;
    }

    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake Core internal server');
  return {
    coreOrigin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Real Playwright HH full-chain autopilot (resume -> apply -> recruiter chat -> CAPTCHA/Login/2FA stop)', () => {
  let llmServer: Awaited<ReturnType<typeof startFakeLlmServer>>;

  beforeAll(async () => {
    llmServer = await startFakeLlmServer();
  });

  afterAll(async () => {
    await llmServer?.close();
  });

  it('validates navigation URLs against SSRF and classifies worker errors without leaking paths, env names, or internal URLs', () => {
    expect(isAllowedNavigationUrl('/applicant/negotiations/item/123', 'https://hh.ru')).toBe(true);
    expect(isAllowedNavigationUrl('https://spb.hh.ru/applicant/negotiations/item/123', 'https://hh.ru')).toBe(true);
    expect(isAllowedNavigationUrl('http://hh.ru/applicant/negotiations/item/123', 'https://hh.ru')).toBe(false);
    expect(isAllowedNavigationUrl('https://evil.example/chat/123', 'https://hh.ru')).toBe(false);
    expect(isAllowedNavigationUrl('http://127.0.0.1:8090/internal/hh-worker/claim?/chat/1', 'https://hh.ru')).toBe(false);
    expect(isAllowedNavigationUrl('http://169.254.169.254/latest/meta-data/chat/1', 'http://127.0.0.1:4321')).toBe(false);

    const pathErr = classifyWorkerError(new Error('Configured HH_BROWSER_EXECUTABLE_PATH does not exist: /home/secret/.cache/chrome'));
    expect(pathErr.errorCode).toBe('browser_unavailable');
    expect(pathErr.errorMessage).not.toMatch(/HH_BROWSER_EXECUTABLE_PATH|\/home\/secret/);

    const llmErr = classifyWorkerError(new Error('HH_LLM_API_KEY / PROVIDER_OPENROUTER_KEY is not configured for http://10.0.0.5:8000'));
    expect(llmErr.errorCode).toBe('llm_unavailable');
    expect(llmErr.errorMessage).not.toMatch(/HH_LLM_API_KEY|PROVIDER_OPENROUTER_KEY|10\.0\.0\.5/);
  });

  it('executes full_cycle in real headless Chromium with delayed POST responses, SSRF blocking, daily limits, exclusions, deduplication, and zero-bypass CAPTCHA/Login/2FA detection', async () => {
    let ssrfTrapHits = 0;
    const ssrfTrapServer = createServer((_req, res) => {
      ssrfTrapHits++;
      res.writeHead(200).end('SSRF HIT');
    });
    ssrfTrapServer.listen(0, '127.0.0.1');
    await once(ssrfTrapServer, 'listening');
    const ssrfPort = (ssrfTrapServer.address() as { port: number }).port;

    const standState: FakeHhStandState = {
      requiredCookieValue: 'LIVE_SESSION_COOKIE_SECRET_42',
      postDelayMs: 60,
      ssrfTrapUrl: `http://127.0.0.1:${ssrfPort}/applicant/negotiations/item/neg-ssrf-trap`,
      captchaArmedOnApply: false,
      captchaArmedOnApplyPost: false,
      twoFactorArmedOnChats: false,
      captchaPageTouches: 0,
      resumes: [], // Empty initially -> tests resume creation first, then update!
      vacancies: [
        { id: '1001', title: 'Senior TypeScript Engineer', company: 'AlphaTech', snippet: 'Node.js PostgreSQL', applied: false },
        { id: '1002', title: 'Backend Developer', company: 'BadCorp', snippet: 'Excluded company', applied: false },
        { id: '1003', title: 'Platform Node.js Engineer', company: 'BetaCloud', snippet: 'Fastify TypeScript', applied: false },
        { id: '1004', title: 'Lead Backend Developer', company: 'GammaSystems', snippet: 'Over daily limit', applied: false },
      ],
      submittedResponses: [],
      chats: [
        {
          negotiationId: 'neg-already-answered',
          vacancyTitle: 'Old Role',
          companyName: 'OldCo',
          unread: false,
          messages: [
            { role: 'employer', text: 'Здравствуйте!' },
            { role: 'applicant', text: 'Уже ответил ранее.' },
          ],
        },
        {
          negotiationId: 'neg-recruiter-1',
          vacancyTitle: 'Senior TypeScript Engineer',
          companyName: 'AlphaTech',
          unread: true,
          messages: [
            { role: 'employer', text: 'Здравствуйте! Понравился ваш опыт с Node.js. Когда удобно созвониться?' },
          ],
        },
        {
          negotiationId: 'neg-recruiter-2',
          vacancyTitle: 'Platform Node.js Engineer',
          companyName: 'BetaCloud',
          unread: true,
          messages: [
            { role: 'employer', text: 'Добрый день! Актуален ли поиск работы?' },
          ],
        },
      ],
    };

    const hhStand = await startFakeHhServer(standState);
    const workerSecret = 'hh-worker-e2e-secret';

    const hubState: FakeCoreHubState = {
      workerSecret,
      userId: randomUUID(),
      storageState: {
        cookies: [
          {
            name: 'hhtoken',
            value: standState.requiredCookieValue,
            domain: '127.0.0.1',
            path: '/',
          },
        ],
      },
      settings: {
        autopilotEnabled: true,
        targetRole: 'Senior TypeScript Developer',
        searchQuery: 'TypeScript Node.js',
        desiredSalary: 400000,
        profileText: '7 лет опыта разработки высоконагруженных backend-сервисов на TypeScript, Node.js и PostgreSQL.',
        excludedTerms: ['BadCorp'],
        dailyApplyLimit: 2,
        dailyChatReplyLimit: 1,
        dailyResumeLimit: 4,
      },
      resumesUsed: 0,
      appliesUsed: 0,
      chatRepliesUsed: 0,
      appliedVacancyIds: new Set(),
      repliedChatKeys: new Set(),
      queuedJobType: 'full_cycle',
      activeJob: null,
      lastOutcome: null,
      recordedActions: [],
    };

    const coreServer = await startFakeCoreInternalServer(hubState);

    try {
      const workerConfig = loadHhWorkerConfig({
        NODE_ENV: 'test',
        CORE_BASE_URL: coreServer.coreOrigin,
        HH_WORKER_SECRET: workerSecret,
        HH_BASE_URL: hhStand.baseUrl,
        HH_HEADLESS: 'true',
        HH_LLM_API_URL: llmServer.apiUrl,
        HH_LLM_API_KEY: 'test-llm-key',
        HH_LLM_MODEL: 'test-gpt',
        HH_ACTION_DELAY_MS: '20',
      });
      const worker = new HhWorker({ config: workerConfig });

      // 1. Run full_cycle in real headless Chromium
      expect(await worker.processOne()).toBe(true);
      expect(hubState.lastOutcome).toEqual({ status: 'completed' });

      // Verify Step 1 (Resume created on stand)
      expect(standState.resumes).toHaveLength(1);
      expect(standState.resumes[0]).toMatchObject({
        id: 'res-101',
        title: 'Senior TypeScript Developer',
      });
      expect(standState.resumes[0]!.summary).toContain('Адаптированное LLM-резюме');

      // Verify Step 2 (BadCorp excluded, dailyApplyLimit = 2 respected -> applied to 1001 & 1003, NOT 1002 or 1004)
      expect(standState.submittedResponses.map((r) => r.vacancyId)).toEqual(['1001', '1003']);
      expect(standState.submittedResponses[0]!.resumeId).toBe('res-101');
      expect(standState.submittedResponses[0]!.letter).toContain('AlphaTech');
      expect(standState.submittedResponses[1]!.letter).toContain('BetaCloud');

      // Verify Step 3 (SSRF cross-origin link ignored with 0 hits, skipped already-answered thread, replied to 1 recruiter thread respecting dailyChatReplyLimit = 1)
      expect(ssrfTrapHits).toBe(0);
      const chat1 = standState.chats.find((c) => c.negotiationId === 'neg-recruiter-1')!;
      const chat2 = standState.chats.find((c) => c.negotiationId === 'neg-recruiter-2')!;
      expect(chat1.messages).toHaveLength(2);
      expect(chat1.messages[1]).toMatchObject({ role: 'applicant' });
      expect(chat1.messages[1]!.text).toContain('AlphaTech');
      expect(chat2.messages).toHaveLength(1); // untouched due to dailyChatReplyLimit = 1

      // 2. Raise daily limits and arm CAPTCHA on delayed POST /applicant/vacancy_response (302 /captcha after 60ms) -> verify immediate needs_user_action WITHOUT bypass!
      hubState.settings = {
        ...hubState.settings,
        targetRole: 'Principal TypeScript Architect',
        dailyApplyLimit: 5,
        dailyChatReplyLimit: 5,
      };
      standState.captchaArmedOnApplyPost = true;
      hubState.queuedJobType = 'full_cycle';

      expect(await worker.processOne()).toBe(true);

      // Existing resume was updated before vacancy POST hit 302 /captcha, CAPTCHA was NEVER submitted/bypassed, and unconfirmed 1004 apply was NOT recorded!
      expect(standState.resumes[0]!.title).toBe('Principal TypeScript Architect');
      expect(standState.captchaPageTouches).toBe(0);
      expect(standState.submittedResponses).toHaveLength(2);
      expect(hubState.appliesUsed).toBe(2);
      expect(hubState.lastOutcome).toMatchObject({
        status: 'needs_user_action',
        reason: 'captcha_required',
      });

      // 3. Disarm CAPTCHA, arm 2FA on chats -> verify 1004 applied, then 2FA detected cleanly with two_factor_required
      standState.captchaArmedOnApplyPost = false;
      standState.twoFactorArmedOnChats = true;
      hubState.queuedJobType = 'full_cycle';

      expect(await worker.processOne()).toBe(true);
      expect(standState.submittedResponses.map((r) => r.vacancyId)).toEqual(['1001', '1003', '1004']);
      expect(hubState.lastOutcome).toMatchObject({
        status: 'needs_user_action',
        reason: 'two_factor_required',
      });

      // 4. Disarm 2FA and resume -> neg-recruiter-2 is answered, neg-recruiter-1 is NOT duplicated!
      standState.twoFactorArmedOnChats = false;
      hubState.queuedJobType = 'chat_reply';

      expect(await worker.processOne()).toBe(true);
      expect(hubState.lastOutcome).toEqual({ status: 'completed' });
      expect(chat1.messages).toHaveLength(2);
      expect(chat2.messages).toHaveLength(2);
      expect(chat2.messages[1]!.text).toContain('BetaCloud');

      // 5. Expired cookie -> redirected to /account/login -> immediate login_required pause without login attempt!
      hubState.storageState = {
        cookies: [{ name: 'hhtoken', value: 'EXPIRED_COOKIE', domain: '127.0.0.1', path: '/' }],
      };
      hubState.queuedJobType = 'resume_sync';
      expect(await worker.processOne()).toBe(true);
      expect(hubState.lastOutcome).toMatchObject({
        status: 'needs_user_action',
        reason: 'login_required',
      });
    } finally {
      await new Promise<void>((resolve) => ssrfTrapServer.close(() => resolve()));
      await coreServer.close();
      await hhStand.close();
    }
  }, 45_000);
});
