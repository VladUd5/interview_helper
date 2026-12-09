import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowserAdapter } from '../browser.js';
import { MAX_LETTER_LENGTH, parseCampaign } from '../campaign.js';
import {
  deriveOutcomeState,
  extractResumeId,
  MAX_HISTORY_ITEMS,
  OUTCOME_PREFIX,
  OUTCOME_STATES,
  sanitizeStoredOutcome,
  snapshotCurrentCampaign,
} from '../panel.js';
import {
  assertDemoApplicationWorkerAllowed,
  DEMO_APPLICATION_WORKER_ENV,
  isDemoApplicationWorkerAllowed,
} from '../../../apps/core/src/application-worker.js';
import {
  APPLICATION_MODE_HEADER,
  applicationRoutes,
  DEMO_APPLICATION_MODE,
  isDemoApplicationsAllowed,
} from '../../../apps/core/src/applications/routes.js';
import type { Db } from '../../../apps/core/src/db.js';

const EXTENSION_DIR = fileURLToPath(new URL('../', import.meta.url));
const WORKER_ENTRY = fileURLToPath(new URL('../../../apps/core/src/application-worker.ts', import.meta.url));

interface ChromeSession {
  extensionId: string;
  evalInExtension<T = unknown>(expression: string): Promise<T>;
  evalInPage<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

async function launchExtensionBrowser(): Promise<ChromeSession> {
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const rootDir = resolve(EXTENSION_DIR);
  const fixtureServer = createServer(async (req, res) => {
    try {
      const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const target = resolve(rootDir, '.' + urlPath);
      if (!target.startsWith(rootDir)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(target);
      res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  fixtureServer.listen(0, '127.0.0.1');
  await once(fixtureServer, 'listening');
  const addr = fixtureServer.address();
  if (!addr || typeof addr === 'string') throw new Error('Fixture HTTP server did not bind');
  const fixtureOrigin = `http://127.0.0.1:${addr.port}`;

  const profile = await mkdtemp(join(tmpdir(), 'ia-final02-hh-'));
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-pipe',
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

  const cdpOut = chrome.stdio[3] as Writable | null;
  const cdpIn = chrome.stdio[4] as Readable | null;
  if (!cdpOut || !cdpIn) throw new Error('Chrome debugging pipe unavailable');

  let nextId = 0;
  let buffer = '';
  const pending = new Map<number, (reply: { result?: Record<string, unknown>; error?: { message: string } }) => void>();
  const pageLoadWaiters = new Map<string, () => void>();

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    const id = ++nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15_000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
        else resolve(reply.result ?? {});
      });
      cdpOut.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  };

  cdpIn.setEncoding('utf8');
  cdpIn.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\0')) !== -1) {
      const msg = JSON.parse(buffer.slice(0, idx)) as {
        id?: number;
        method?: string;
        sessionId?: string;
        result?: Record<string, unknown>;
        error?: { message: string };
      };
      buffer = buffer.slice(idx + 1);
      if (msg.method === 'Page.loadEventFired' && msg.sessionId) {
        const waiter = pageLoadWaiters.get(msg.sessionId);
        if (waiter) {
          pageLoadWaiters.delete(msg.sessionId);
          waiter();
        }
      }
      if (msg.id !== undefined) {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    }
  });
  cdpOut.on('error', () => {});
  const exited = once(chrome, 'exit').catch(() => {});

  const { id: extensionId } = await send('Extensions.loadUnpacked', { path: EXTENSION_DIR }) as { id: string };

  const openPanelSession = async () => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' }) as { targetId: string };
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string };
    await send('Page.enable', {}, sessionId);
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Panel load timeout')), 10_000);
      pageLoadWaiters.set(sessionId, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await send('Page.navigate', { url: `chrome-extension://${extensionId}/panel.html` }, sessionId);
    await loaded;
    return { targetId, sessionId };
  };

  const evaluate = async <T>(sessionId: string, expression: string): Promise<T> => {
    const reply = await send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression,
    }, sessionId) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (reply.exceptionDetails) {
      throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || 'Eval failed');
    }
    return reply.result?.value as T;
  };

  return {
    extensionId,
    async evalInExtension<T = unknown>(expression: string): Promise<T> {
      const { targetId, sessionId } = await openPanelSession();
      try {
        return await evaluate<T>(sessionId, expression);
      } finally {
        await send('Target.closeTarget', { targetId }).catch(() => {});
      }
    },
    async evalInPage<T = unknown>(expression: string): Promise<T> {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' }) as { targetId: string };
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string };
      await send('Page.enable', {}, sessionId);
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Fixture page timeout')), 10_000);
        pageLoadWaiters.set(sessionId, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await send('Page.navigate', { url: `${fixtureOrigin}/test/page.smoke.html` }, sessionId);
      await loaded;
      try {
        return await evaluate<T>(sessionId, expression);
      } finally {
        await send('Target.closeTarget', { targetId }).catch(() => {});
      }
    },
    async close() {
      if (chrome.pid && chrome.exitCode === null) {
        chrome.kill();
        await exited;
      }
      await new Promise<void>((resolveClose) => fixtureServer.close(() => resolveClose()));
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    },
  };
}

describe('FINAL-02 HH manual application handoff & demo isolation', () => {
  describe('pure handoff helpers & state separation', () => {
    const baseCampaign = parseCampaign({
      version: 1,
      companies: ['Пример'],
      vacancyTerms: ['Инженер'],
      resumeUrl: 'https://hh.ru/resume/ResumeA1',
      letter: 'Исходное письмо из импорта',
      limit: 3,
    });

    it('snapshots the current edited letter and validates MAX_LETTER_LENGTH', () => {
      const edited = 'Отредактированное письмо для этой вакансии';
      const snap = snapshotCurrentCampaign(baseCampaign, edited);
      expect(snap.letter).toBe(edited);
      expect(baseCampaign.letter).toBe('Исходное письмо из импорта');
      expect(extractResumeId(snap.resumeUrl)).toBe('ResumeA1');

      const exactMax = 'x'.repeat(MAX_LETTER_LENGTH);
      expect(snapshotCurrentCampaign(baseCampaign, exactMax).letter).toHaveLength(MAX_LETTER_LENGTH);
      expect(() => snapshotCurrentCampaign(baseCampaign, 'x'.repeat(MAX_LETTER_LENGTH + 1))).toThrow(TypeError);
    });

    it('strictly distinguishes opened, prepared, manual_submitted, and platform_confirmed states', () => {
      expect(deriveOutcomeState({})).toBe(OUTCOME_STATES.OPENED);
      expect(deriveOutcomeState({ prepared: true })).toBe(OUTCOME_STATES.PREPARED);
      expect(deriveOutcomeState({ manual: true })).toBe(OUTCOME_STATES.MANUAL_SUBMITTED);
      expect(deriveOutcomeState({ prepared: true, manual: true })).toBe(OUTCOME_STATES.MANUAL_SUBMITTED);
      expect(deriveOutcomeState({ confirmed: true })).toBe(OUTCOME_STATES.PLATFORM_CONFIRMED);
      expect(deriveOutcomeState({ prepared: true, manual: true, confirmed: true })).toBe(OUTCOME_STATES.PLATFORM_CONFIRMED);
    });

    it('rejects spoofed outcome records and forged confirmation flags in local storage', () => {
      const key = OUTCOME_PREFIX + '123';
      // Forged state string with confirmed=false must never elevate to platform_confirmed
      const forgedState = sanitizeStoredOutcome(key, {
        vacancy: { id: '123', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/123' },
        state: 'platform_confirmed',
        confirmed: false,
        manual: false,
        prepared: false,
        updatedAt: 100,
      });
      expect(forgedState?.state).toBe(OUTCOME_STATES.OPENED);
      expect(forgedState?.confirmed).toBe(false);

      // Explicitly unverified receipt cannot be platform_confirmed
      const unverifiedReceipt = sanitizeStoredOutcome(key, {
        vacancy: { id: '123', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/123' },
        confirmed: true,
        receiptVerified: false,
        updatedAt: 100,
      });
      expect(unverifiedReceipt?.state).toBe(OUTCOME_STATES.OPENED);
      expect(unverifiedReceipt?.confirmed).toBe(false);

      // Forged vacancy URL or mismatched storage key is rejected completely
      expect(sanitizeStoredOutcome(key, {
        vacancy: { id: '123', title: 'Инженер', company: 'Пример', url: 'https://evil.example/vacancy/123' },
        confirmed: true,
        receiptVerified: true,
        updatedAt: 100,
      })).toBeNull();
      expect(sanitizeStoredOutcome(OUTCOME_PREFIX + '999', {
        vacancy: { id: '123', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/123' },
        confirmed: true,
        receiptVerified: true,
        updatedAt: 100,
      })).toBeNull();
    });
  });

  describe('browser adapter fill-only prepare, redirect, and receipt verification', () => {
    const vacancy = { id: '42', url: 'https://hh.ru/vacancy/42', company: 'Пример', title: 'Инженер' };
    const campaign = parseCampaign({
      version: 1,
      companies: ['Пример'],
      vacancyTerms: ['Инженер'],
      resumeUrl: 'https://hh.ru/resume/Res42',
      letter: 'Отредактированное письмо',
      limit: 2,
    });

    it('fill-only prepare uses edited letter, verifies exact ID, never arms submit, and rejects redirect/spoofed receipt', async () => {
      let currentUrl = 'https://hh.ru/';
      const calls: Array<{ kind: string; letter?: string; fillOnly?: boolean; resumeId?: string }> = [];
      let activated = false;

      const extension = {
        tabs: {
          async update(_id: number, opts: { url?: string; active?: boolean }) {
            if (opts.url) currentUrl = opts.url;
            if (opts.active) activated = true;
          },
          async get() {
            return { url: currentUrl, status: 'complete' };
          },
        },
        scripting: {
          async executeScript({ args: [request] }: { args: [Record<string, unknown>] }) {
            calls.push({
              kind: String(request.kind),
              letter: typeof request.letter === 'string' ? request.letter : undefined,
              fillOnly: request.fillOnly === true,
              resumeId: typeof request.resumeId === 'string' ? request.resumeId : undefined,
            });
            if (request.kind === 'submit') throw new Error('submit must never be called');
            if (request.kind === 'prepare') {
              return [{ result: { status: 'prepared', resumeVerified: true, letterFilled: true } }];
            }
            if (request.kind === 'receipt') {
              // Simulate a redirect to a wrong vacancy ID even if script tried to claim ready
              currentUrl = 'https://hh.ru/vacancy/999';
              return [{ result: { status: 'ready' } }];
            }
            return [{ result: { status: 'blocked' } }];
          },
        },
      };

      const adapter = createBrowserAdapter(7, extension as never);
      const signal = new AbortController().signal;
      const result = await adapter.prepare(vacancy, campaign, signal, { fillOnly: true });
      expect(result).toEqual({ status: 'prepared', resumeVerified: true, letterFilled: true });
      expect(activated).toBe(true);
      expect(calls).toEqual([
        { kind: 'prepare', letter: 'Отредактированное письмо', fillOnly: true, resumeId: 'Res42' },
      ]);
      // Even if someone tried calling submit after fill-only prepare, it must stay unarmed and never invoke submit script
      expect(await adapter.submit(vacancy, signal)).toBe('unknown');
      expect(calls.some((c) => c.kind === 'submit')).toBe(false);

      // Spoofed/redirected receipt to another vacancy ID must be rejected
      expect(await adapter.verifyReceipt(vacancy, signal)).toBe(false);
    });

    it('rejects foreign-origin redirect during fill-only prepare without executing page scripts', async () => {
      let scriptCalls = 0;
      const extension = {
        tabs: {
          async update() {},
          async get() {
            return { url: 'https://evil.example/applicant/vacancy_response?vacancyId=42', status: 'complete' };
          },
        },
        scripting: {
          async executeScript() {
            scriptCalls += 1;
            return [{ result: { status: 'prepared', resumeVerified: true, letterFilled: true } }];
          },
        },
      };

      const adapter = createBrowserAdapter(7, extension as never);
      const result = await adapter.prepare(vacancy, campaign, new AbortController().signal, { fillOnly: true });
      expect(result).toEqual({ status: 'blocked', resumeVerified: false, letterFilled: false });
      expect(scriptCalls).toBe(0);
    });
  });

  describe('real Chrome DOM & unpacked extension handoff verification', () => {
    let browser: ChromeSession;

    beforeAll(async () => {
      browser = await launchExtensionBrowser();
    }, 30_000);

    afterAll(async () => {
      await browser?.close();
    }, 20_000);

    it('passes existing page.smoke.html DOM contract and fill-only + anti-spoof checks in real Chrome', async () => {
      const outcome = await browser.evalInPage<{
        smokeResult: string;
        nativePrepared: Record<string, unknown>;
        nativeSubmissions: number;
        nativeResumeValue: string;
        nativeLetterValue: string;
        wrongResume: Record<string, unknown>;
        ambiguousResume: Record<string, unknown>;
        wrongVacancy: Record<string, unknown>;
        widgetVerify: Record<string, unknown>;
        widgetMismatch: Record<string, unknown>;
        widgetAmbiguous: Record<string, unknown>;
        widgetOpenLetter: Record<string, unknown>;
        widgetPrepared: Record<string, unknown>;
        widgetSubmissions: number;
        widgetLetterValue: string;
        captchaBlocked: Record<string, unknown>;
        loginBlocked: Record<string, unknown>;
        spoofedDescriptionReceipt: Record<string, unknown>;
        spoofedBaseReceipt: Record<string, unknown>;
        spoofedDisabledButtonsReceipt: Record<string, unknown>;
        isolatedFillOnly: Record<string, unknown>;
      }>(`(async () => {
        const waitSmoke = async () => {
          for (let i = 0; i < 100; i++) {
            const text = document.getElementById('result')?.textContent;
            if (text && text !== 'PENDING') return text;
            await new Promise((r) => setTimeout(r, 25));
          }
          return 'TIMEOUT';
        };
        const smokeResult = await waitSmoke();
        const { inspectHhPage } = await import('../page.js');

        const vacancy = { id: '123', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/123' };
        const responseHref = 'https://hh.ru/applicant/vacancy_response?vacancyId=123';
        const makeDoc = async (html) => {
          const frame = document.createElement('iframe');
          const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
          frame.srcdoc = html;
          document.body.append(frame);
          await loaded;
          return { doc: frame.contentDocument, cleanup: () => frame.remove() };
        };

        // 1. Native form fill-only: selects exact resume & fills latest edited letter, NEVER submits
        const nativeHtml = \`
          <form method="post" action="/applicant/vacancy_response">
            <input type="hidden" name="vacancyId" value="123">
            <select name="resumeId"><option value="resumeB">Другое</option><option value="resumeA">Нужное</option></select>
            <textarea name="letter"></textarea>
            <button type="submit">Откликнуться</button>
          </form>\`;
        const native = await makeDoc(nativeHtml);
        let nativeSubmissions = 0;
        native.doc.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); nativeSubmissions++; });
        const nativePrepared = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Свежее отредактированное письмо' },
          native.doc, responseHref,
        );
        const nativeResumeValue = native.doc.querySelector('select[name="resumeId"]').value;
        const nativeLetterValue = native.doc.querySelector('textarea[name="letter"]').value;
        const wrongResume = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeMissing', letter: 'Текст' },
          native.doc, responseHref,
        );
        native.cleanup();

        // 2. Ambiguous native select (duplicate resumeId option) & wrong vacancyId
        const dup = await makeDoc(nativeHtml.replace('</select>', '<option value="resumeA">Дубль</option></select>'));
        const ambiguousResume = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Текст' },
          dup.doc, responseHref,
        );
        dup.cleanup();

        const badVac = await makeDoc(nativeHtml.replace('value="123"', 'value="999"'));
        const wrongVacancy = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Текст' },
          badVac.doc, responseHref,
        );
        badVac.cleanup();

        // 3. Modern widget fill-only: verifies exact resume title, opens letter toggle only, fills edited letter, never submits
        const widget = await makeDoc(\`
          <main>
            <h1>Отклик на вакансию</h1>
            <form>
              <p>Резюме для отклика</p>
              <div role="button" tabindex="0">Инженер платформы</div>
              <button id="add-letter" type="button">Сопроводительное письмо Добавить</button>
              <button type="submit">Откликнуться</button>
            </form>
          </main>\`);
        let widgetSubmissions = 0;
        let widgetTextarea = null;
        widget.doc.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); widgetSubmissions++; });
        widget.doc.querySelector('#add-letter').addEventListener('click', (e) => {
          const label = widget.doc.createElement('label');
          label.textContent = 'Сопроводительное письмо';
          widgetTextarea = widget.doc.createElement('textarea');
          label.append(widgetTextarea);
          e.currentTarget.replaceWith(label);
        });
        const widgetVerify = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Новое письмо для виджета' },
          widget.doc, responseHref,
        );
        const widgetMismatch = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', resumeTitle: 'Другое резюме', letter: 'Новое письмо' },
          widget.doc, responseHref,
        );
        const widgetAmbiguous = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', resumeTitle: null, letter: 'Новое письмо' },
          widget.doc, responseHref,
        );
        const widgetNeedOpen = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', resumeTitle: 'Инженер платформы', letter: 'Новое письмо для виджета' },
          widget.doc, responseHref,
        );
        const widgetOpenLetter = widgetNeedOpen.status === 'letter-editor'
          ? inspectHhPage({ kind: 'open-letter', fillOnly: true, vacancy, resumeId: 'resumeA', resumeTitle: 'Инженер платформы', letter: 'Новое письмо для виджета' }, widget.doc, responseHref)
          : widgetNeedOpen;
        const widgetPrepared = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', resumeTitle: 'Инженер платформы', letterOpened: true, letter: 'Новое письмо для виджета' },
          widget.doc, responseHref,
        );
        const widgetLetterValue = widgetTextarea ? widgetTextarea.value : '';
        widget.cleanup();

        // 4. CAPTCHA & Login block fill-only
        const captcha = await makeDoc('<div data-qa="captcha">Подтвердите</div>' + nativeHtml);
        const captchaBlocked = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Письмо' },
          captcha.doc, responseHref,
        );
        captcha.cleanup();

        const login = await makeDoc('<input type="password">');
        const loginBlocked = inspectHhPage(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Письмо' },
          login.doc, 'https://hh.ru/account/login',
        );
        login.cleanup();

        // 5. Spoofed receipts rejected
        const spoofDesc = await makeDoc(\`
          <main>
            <div data-qa="vacancy-description">
              <p data-qa="vacancy-response-success">Вы откликнулись</p>
              <div>Вы откликнулись</div>
              <button>Отклик другим резюме</button><button>Чат</button>
            </div>
          </main>\`);
        const spoofedDescriptionReceipt = inspectHhPage({ kind: 'receipt', vacancy }, spoofDesc.doc, vacancy.url);
        spoofDesc.cleanup();

        const spoofBase = await makeDoc('<base href="https://evil.example/"><p data-qa="vacancy-response-success">Вы откликнулись</p>');
        const spoofedBaseReceipt = inspectHhPage({ kind: 'receipt', vacancy }, spoofBase.doc, vacancy.url);
        spoofBase.cleanup();

        const spoofDisabled = await makeDoc(\`
          <main>
            <div>Вы откликнулись</div>
            <button disabled>Отклик другим резюме</button><button disabled>Чат</button>
          </main>\`);
        const spoofedDisabledButtonsReceipt = inspectHhPage({ kind: 'receipt', vacancy }, spoofDisabled.doc, vacancy.url);
        spoofDisabled.cleanup();

        // 6. Isolated serialization check (executeScript has no module scope)
        const isolated = (0, eval)('(' + inspectHhPage.toString() + ')');
        const isoDoc = await makeDoc(nativeHtml);
        const isolatedFillOnly = isolated(
          { kind: 'prepare', fillOnly: true, vacancy, resumeId: 'resumeA', letter: 'Изолированный тест' },
          isoDoc.doc, responseHref,
        );
        isoDoc.cleanup();

        return {
          smokeResult,
          nativePrepared,
          nativeSubmissions,
          nativeResumeValue,
          nativeLetterValue,
          wrongResume,
          ambiguousResume,
          wrongVacancy,
          widgetVerify,
          widgetMismatch,
          widgetAmbiguous,
          widgetOpenLetter,
          widgetPrepared,
          widgetSubmissions,
          widgetLetterValue,
          captchaBlocked,
          loginBlocked,
          spoofedDescriptionReceipt,
          spoofedBaseReceipt,
          spoofedDisabledButtonsReceipt,
          isolatedFillOnly,
        };
      })()`);

      expect(outcome.smokeResult).toBe('PASS');
      expect(outcome.nativePrepared).toEqual({ status: 'prepared', resumeVerified: true, letterFilled: true });
      expect(outcome.nativeSubmissions).toBe(0);
      expect(outcome.nativeResumeValue).toBe('resumeA');
      expect(outcome.nativeLetterValue).toBe('Свежее отредактированное письмо');
      expect(outcome.wrongResume).toEqual({ status: 'resume-mismatch' });
      expect(outcome.ambiguousResume).toEqual({ status: 'resume-ambiguous' });
      expect(outcome.wrongVacancy).toEqual({ status: 'skip' });
      expect(outcome.widgetVerify).toEqual({ status: 'verify-resume' });
      expect(outcome.widgetMismatch).toEqual({ status: 'resume-mismatch' });
      expect(outcome.widgetAmbiguous).toEqual({ status: 'resume-ambiguous' });
      expect(outcome.widgetOpenLetter).toEqual({ status: 'loading' });
      expect(outcome.widgetPrepared).toEqual({ status: 'prepared', resumeVerified: true, letterFilled: true });
      expect(outcome.widgetSubmissions).toBe(0);
      expect(outcome.widgetLetterValue).toBe('Новое письмо для виджета');
      expect(outcome.captchaBlocked).toEqual({ status: 'blocked' });
      expect(outcome.loginBlocked).toEqual({ status: 'blocked' });
      expect(outcome.spoofedDescriptionReceipt).toEqual({ status: 'loading' });
      expect(outcome.spoofedBaseReceipt).toEqual({ status: 'blocked' });
      expect(outcome.spoofedDisabledButtonsReceipt).toEqual({ status: 'loading' });
      expect(outcome.isolatedFillOnly).toEqual({ status: 'prepared', resumeVerified: true, letterFilled: true });
    }, 25_000);

    it('uses edited letter in copy/open/prepare, keeps review tab open on success/fallback/cancel, handles double-click, malformed import, and bounded history', async () => {
      const report = await browser.evalInExtension<Record<string, unknown>>(`(async () => {
        const el = (id) => document.getElementById(id);
        const wait = async (check, label = 'Condition') => {
          for (let attempt = 0; attempt < 120; attempt++) {
            if (check()) return;
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error('Timed out: ' + label);
        };
        await wait(() => el('campaign-file') && el('copy-letter') && el('prepare') && document.readyState === 'complete', 'panel init');

        let tabSeq = 10;
        let permitted = true;
        let prepareMode = 'prepared';
        let receiptMode = 'ready';
        let revokeOnExecute = false;
        let delayPrepareResolve = null;
        const tabUrls = new Map();
        const createdTabs = [];
        const removedTabs = [];
        const executed = [];
        const copied = [];
        const storage = {};

        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { copied.push(text); } },
        });

        const vacancies = [
          { id: '101', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/101' },
          { id: '102', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/102' },
          { id: '103', title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/103' },
        ];

        Object.assign(chrome, {
          permissions: { request: async () => permitted },
          storage: {
            local: {
              get: async (key) => key === null
                ? { ...storage }
                : Object.hasOwn(storage, key) ? { [key]: storage[key] } : {},
              set: async (entries) => Object.assign(storage, entries),
              remove: async (keys) => {
                for (const k of Array.isArray(keys) ? keys : [keys]) delete storage[k];
              },
            },
          },
          tabs: {
            create: async ({ url, active }) => {
              const id = ++tabSeq;
              tabUrls.set(id, url);
              createdTabs.push({ id, url, active });
              return { id };
            },
            update: async (id, options) => {
              if (options.url) tabUrls.set(id, options.url);
            },
            remove: async (id) => {
              removedTabs.push(id);
              tabUrls.delete(id);
            },
            get: async (id) => ({ url: tabUrls.get(id) || 'https://hh.ru/', status: 'complete' }),
          },
          scripting: {
            executeScript: async ({ target, args: [request] }) => {
              executed.push({ tabId: target.tabId, kind: request.kind, letter: request.letter, resumeId: request.resumeId, fillOnly: request.fillOnly });
              if (request.kind === 'submit') throw new Error('Panel must never call submit');
              if (revokeOnExecute) throw new Error('Permission revoked');
              if (request.kind === 'resumes') {
                return [{ result: { status: 'ready', value: [{ id: 'ResB', title: 'Резюме B', resumeUrl: 'https://hh.ru/resume/ResB' }] } }];
              }
              if (request.kind === 'search') {
                return [{ result: { status: 'ready', value: vacancies } }];
              }
              if (request.kind === 'prepare') {
                if (prepareMode === 'hang') {
                  await new Promise((resolve) => { delayPrepareResolve = resolve; });
                  return [{ result: { status: 'loading' } }];
                }
                if (prepareMode === 'prepared') return [{ result: { status: 'prepared', resumeVerified: true, letterFilled: true } }];
                if (prepareMode === 'resume-mismatch') return [{ result: { status: 'resume-mismatch', resumeVerified: false, letterFilled: false } }];
                if (prepareMode === 'blocked') return [{ result: { status: 'blocked', resumeVerified: false, letterFilled: false } }];
                return [{ result: { status: 'skip', resumeVerified: false, letterFilled: false } }];
              }
              if (request.kind === 'receipt') {
                if (receiptMode === 'spoof-redirect') {
                  tabUrls.set(target.tabId, 'https://hh.ru/vacancy/999');
                  return [{ result: { status: 'ready' } }];
                }
                return [{ result: { status: receiptMode } }];
              }
              return [{ result: { status: 'blocked' } }];
            },
          },
        });

        const uploadJson = async (raw) => {
          const dt = new DataTransfer();
          dt.items.add(new File([raw], 'hh-campaign.json', { type: 'application/json' }));
          el('campaign-file').files = dt.files;
          el('campaign-file').dispatchEvent(new Event('change'));
          await new Promise((r) => setTimeout(r, 40));
        };

        // 1. Malformed import rejected cleanly
        await uploadJson('{"version":1,"extra":"SECRET_VALUE","companies":["Пример"],"vacancyTerms":["Инженер"],"resumeUrl":"https://hh.ru/resume/ResB","letter":"x","limit":1}');
        const malformedPreviewDisabled = el('preview').disabled;
        const malformedStatus = el('status').textContent;

        // 2. Valid import -> edit letter AFTER import -> copy uses latest edited text
        await uploadJson(JSON.stringify({
          version: 1, companies: ['Пример'], vacancyTerms: ['Инженер'],
          resumeUrl: 'https://hh.ru/resume/ResB', letter: 'Устаревшее письмо из файла', limit: 3,
        }));
        await wait(() => !el('preview').disabled, 'valid import');
        el('cover-letter').value = 'Новое актуальное письмо после правки';
        el('cover-letter').dispatchEvent(new Event('input'));
        el('copy-letter').click();
        await wait(() => copied.length === 1, 'copy letter');
        const copyStatus = el('status').textContent;

        // 3. Max length validation rejects > 4000 chars for copy, open, and prepare
        el('preview').click();
        await wait(() => el('results').querySelector('input[value="101"]') && !el('preview').disabled, 'preview loaded');
        el('results').querySelector('input[value="101"]').click();
        const resumeIdentityBeforeOpen = el('resume-identity').textContent;
        const selectionBeforeOpen = el('selection').textContent;

        el('cover-letter').value = 'A'.repeat(4001);
        el('cover-letter').dispatchEvent(new Event('input'));
        const tabsBeforeOversize = createdTabs.length;
        el('start').click();
        await wait(() => el('status').textContent.includes('4000'), 'oversize rejected');
        const tabsAfterOversize = createdTabs.length;

        // Restore edited letter
        el('cover-letter').value = 'Новое актуальное письмо после правки';
        el('cover-letter').dispatchEvent(new Event('input'));

        // 4. Double-click idempotency on openSelected -> opens ONLY ONE foreground tab, never closes it, state='opened'
        const createdBeforeOpen = createdTabs.length;
        el('start').click();
        el('start').click();
        await wait(() => storage['manual-review:101'] && !el('start').disabled || storage['manual-review:101'], 'opened 101');
        await wait(() => !el('fileInput')?.disabled && el('manual-history').querySelector('li'), 'history 101');
        const openedTabsFor101 = createdTabs.slice(createdBeforeOpen).filter((t) => t.active);
        const opened101Record = { ...storage['manual-review:101'] };
        const opened101Removed = removedTabs.includes(openedTabsFor101[0].id);
        const handoffNoteAfterOpen = el('handoff-instructions').textContent;

        // 5. Fill-only prepare succeeds with LATEST edited letter -> leaves review tab open, state='prepared', never submits
        el('results').querySelector('input[value="102"]').click();
        el('cover-letter').value = 'Отредактированное письмо для 102';
        el('cover-letter').dispatchEvent(new Event('input'));
        prepareMode = 'prepared';
        const createdBeforePrep = createdTabs.length;
        el('prepare').click();
        el('prepare').click(); // double-click ignored
        await wait(() => storage['manual-review:102'] && !el('preview').disabled, 'prepared 102');
        const prepTabsFor102 = createdTabs.slice(createdBeforePrep).filter((t) => t.active);
        const prep102Call = executed.find((e) => e.kind === 'prepare' && e.letter === 'Отредактированное письмо для 102');
        const prep102Record = { ...storage['manual-review:102'] };
        const prep102Removed = removedTabs.includes(prepTabsFor102[0].id);

        // 6. Fallback on resume-mismatch -> leaves tab open, navigates back to vacancy, records 'opened' (NEVER prepared/confirmed)
        el('results').querySelector('input[value="103"]').click();
        prepareMode = 'resume-mismatch';
        const createdBeforeFallback = createdTabs.length;
        el('prepare').click();
        await wait(() => storage['manual-review:103'] && !el('preview').disabled, 'fallback 103');
        const fallbackTab = createdTabs.slice(createdBeforeFallback).filter((t) => t.active)[0];
        const fallbackRecord = { ...storage['manual-review:103'] };
        const fallbackTabRemoved = removedTabs.includes(fallbackTab.id);
        const fallbackTabFinalUrl = tabUrls.get(fallbackTab.id);
        const fallbackStatus = el('status').textContent;

        // 7. Denied permission on prepare -> stops cleanly without executing script
        el('results').querySelector('input[value="103"]').click();
        permitted = false;
        const execCountBeforeDeny = executed.length;
        el('prepare').click();
        await wait(() => el('status').textContent.includes('не предоставил') && !el('preview').disabled, 'deny perm');
        const execCountAfterDeny = executed.length;
        permitted = true;

        // 8. Mid-flight revoked permission -> stops cleanly, leaves review tab open, never claims prepared
        el('results').querySelector('input[value="103"]').click();
        revokeOnExecute = true;
        const createdBeforeRevoke = createdTabs.length;
        el('prepare').click();
        await wait(() => el('status').textContent.includes('отзыв доступа') && !el('preview').disabled, 'revoke perm');
        const revokeTab = createdTabs.slice(createdBeforeRevoke).filter((t) => t.active)[0];
        const revokeTabRemoved = removedTabs.includes(revokeTab.id);
        const revokeRecordAfter = { ...storage['manual-review:103'] };
        revokeOnExecute = false;

        // 9. Cancellation mid-prepare -> leaves review tab open, stops cleanly
        el('results').querySelector('input[value="103"]').click();
        prepareMode = 'hang';
        const createdBeforeCancel = createdTabs.length;
        el('prepare').click();
        await wait(() => !el('stop').disabled && createdTabs.length > createdBeforeCancel, 'cancelable prepare');
        el('stop').click();
        delayPrepareResolve?.();
        await wait(() => !el('preview').disabled, 'cancelled prepare');
        const cancelTab = createdTabs.slice(createdBeforeCancel).filter((t) => t.active)[0];
        const cancelTabRemoved = removedTabs.includes(cancelTab.id);
        const cancelStatus = el('status').textContent;

        // 10. Manual mark vs spoofed receipt rejection vs real verified receipt
        const row101 = [...el('manual-history').querySelectorAll('li')].find((li) => li.textContent.includes('№ 101'));
        row101.querySelectorAll('button')[0].click(); // manual mark
        await wait(() => storage['manual-review:101']?.state === 'manual_submitted', 'manual mark 101');
        const manual101Record = { ...storage['manual-review:101'] };

        // Spoofed redirect during verifyReceipt must NOT set platform_confirmed
        receiptMode = 'spoof-redirect';
        const row101AfterManual = [...el('manual-history').querySelectorAll('li')].find((li) => li.textContent.includes('№ 101'));
        row101AfterManual.querySelectorAll('button')[1].click();
        await wait(() => el('status').textContent.includes('Подтверждение не найдено') && !el('preview').disabled, 'spoof receipt rejected');
        const afterSpoofRecord = { ...storage['manual-review:101'] };

        // Real receipt verifies and sets platform_confirmed while preserving manual=true
        receiptMode = 'ready';
        const row101BeforeVerify = [...el('manual-history').querySelectorAll('li')].find((li) => li.textContent.includes('№ 101'));
        row101BeforeVerify.querySelectorAll('button')[1].click();
        await wait(() => storage['manual-review:101']?.state === 'platform_confirmed' && !el('preview').disabled, 'verified receipt');
        const confirmed101Record = { ...storage['manual-review:101'] };

        // 11. Bounded history pruning (> 50 entries) & no secret/letter persisted in storage
        for (let i = 1; i <= 55; i++) {
          storage['manual-review:' + (2000 + i)] = {
            vacancy: { id: String(2000 + i), title: 'Вакансия ' + i, company: 'Пример', url: 'https://hh.ru/vacancy/' + (2000 + i) },
            state: 'opened', prepared: false, manual: false, confirmed: false, updatedAt: i,
          };
        }
        // Trigger a new open to run bounded pruning
        el('results').querySelector('input[value="101"]').click();
        el('start').click();
        await wait(() => Object.keys(storage).filter((k) => k.startsWith('manual-review:')).length <= 50, 'history pruned');
        const totalHistoryKeys = Object.keys(storage).filter((k) => k.startsWith('manual-review:')).length;
        const storageSerialized = JSON.stringify(storage);
        const anySubmitCalls = executed.some((e) => e.kind === 'submit');

        return {
          malformedPreviewDisabled,
          malformedStatus,
          copied,
          copyStatus,
          resumeIdentityBeforeOpen,
          selectionBeforeOpen,
          tabsBeforeOversize,
          tabsAfterOversize,
          openedTabsFor101Count: openedTabsFor101.length,
          opened101Record,
          opened101Removed,
          handoffNoteAfterOpen,
          prepTabsFor102Count: prepTabsFor102.length,
          prep102Call,
          prep102Record,
          prep102Removed,
          fallbackRecord,
          fallbackTabRemoved,
          fallbackTabFinalUrl,
          fallbackStatus,
          execCountBeforeDeny,
          execCountAfterDeny,
          revokeTabRemoved,
          revokeRecordAfter,
          cancelTabRemoved,
          cancelStatus,
          manual101Record,
          afterSpoofRecord,
          confirmed101Record,
          totalHistoryKeys,
          storageContainsLetter: storageSerialized.includes('Новое актуальное письмо') || storageSerialized.includes('Отредактированное письмо'),
          anySubmitCalls,
        };
      })()`);

      // Malformed import
      expect(report.malformedPreviewDisabled).toBe(true);
      expect(String(report.malformedStatus)).not.toContain('SECRET_VALUE');

      // Edited letter copied with confirmation & resume identity shown before opening
      expect(report.copied).toEqual(['Новое актуальное письмо после правки']);
      expect(String(report.copyStatus)).toContain('скопировано');
      expect(String(report.resumeIdentityBeforeOpen)).toContain('Резюме B');
      expect(String(report.resumeIdentityBeforeOpen)).toContain('ResB');
      expect(String(report.selectionBeforeOpen)).toContain('№ 101');
      expect(String(report.selectionBeforeOpen)).toContain('ResB');

      // Oversized letter rejected before opening any tab
      expect(report.tabsAfterOversize).toBe(report.tabsBeforeOversize);

      // Double-click open idempotency, review tab stays open, opened != confirmed
      expect(report.openedTabsFor101Count).toBe(1);
      expect(report.opened101Removed).toBe(false);
      expect(report.opened101Record).toMatchObject({
        state: OUTCOME_STATES.OPENED,
        prepared: false,
        manual: false,
        confirmed: false,
        resumeId: 'ResB',
      });
      expect(String(report.handoffNoteAfterOpen)).toContain('ResB');

      // Fill-only prepare uses latest edited letter, leaves tab open, state='prepared'
      expect(report.prepTabsFor102Count).toBe(1);
      expect(report.prep102Removed).toBe(false);
      expect(report.prep102Call).toMatchObject({
        kind: 'prepare',
        letter: 'Отредактированное письмо для 102',
        resumeId: 'ResB',
        fillOnly: true,
      });
      expect(report.prep102Record).toMatchObject({
        state: OUTCOME_STATES.PREPARED,
        prepared: true,
        manual: false,
        confirmed: false,
      });

      // Fallback on wrong resume leaves tab open, navigates back to vacancy, never fakes prepared
      expect(report.fallbackTabRemoved).toBe(false);
      expect(report.fallbackTabFinalUrl).toBe('https://hh.ru/vacancy/103');
      expect(report.fallbackRecord).toMatchObject({
        state: OUTCOME_STATES.OPENED,
        prepared: false,
        confirmed: false,
      });
      expect(String(report.fallbackStatus)).toContain('другое резюме');

      // Denied permission stops without executeScript
      expect(report.execCountAfterDeny).toBe(report.execCountBeforeDeny);

      // Revoked permission leaves tab open and never claims prepared
      expect(report.revokeTabRemoved).toBe(false);
      expect(report.revokeRecordAfter).toMatchObject({
        state: OUTCOME_STATES.OPENED,
        prepared: false,
        confirmed: false,
      });

      // Cancellation leaves review tab open
      expect(report.cancelTabRemoved).toBe(false);
      expect(String(report.cancelStatus)).toContain('остановлена');

      // Manual mark vs spoofed receipt vs real receipt
      expect(report.manual101Record).toMatchObject({
        state: OUTCOME_STATES.MANUAL_SUBMITTED,
        manual: true,
        confirmed: false,
      });
      expect(report.afterSpoofRecord).toMatchObject({
        state: OUTCOME_STATES.MANUAL_SUBMITTED,
        manual: true,
        confirmed: false,
      });
      expect(report.confirmed101Record).toMatchObject({
        state: OUTCOME_STATES.PLATFORM_CONFIRMED,
        manual: true,
        confirmed: true,
        receiptVerified: true,
      });

      // Bounded history, no cover letter persisted in storage, zero submit calls ever
      expect(Number(report.totalHistoryKeys)).toBeLessThanOrEqual(MAX_HISTORY_ITEMS);
      expect(report.storageContainsLetter).toBe(false);
      expect(report.anySubmitCalls).toBe(false);
    }, 30_000);
  });

  describe('core fake application worker & demo routes isolation', () => {
    it('refuses fake application worker by default and in production even if opt-in is set', () => {
      expect(isDemoApplicationWorkerAllowed({})).toBe(false);
      expect(isDemoApplicationWorkerAllowed({ NODE_ENV: 'development' })).toBe(false);
      expect(isDemoApplicationWorkerAllowed({ NODE_ENV: 'production', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).toBe(false);
      expect(isDemoApplicationWorkerAllowed({ NODE_ENV: 'development', [DEMO_APPLICATION_WORKER_ENV]: 'false' })).toBe(false);
      expect(isDemoApplicationWorkerAllowed({ NODE_ENV: 'development', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).toBe(true);
      expect(isDemoApplicationWorkerAllowed({ NODE_ENV: 'test', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).toBe(true);

      expect(() => assertDemoApplicationWorkerAllowed({})).toThrow(/ENABLE_DEMO_APPLICATION_WORKER/);
      expect(() => assertDemoApplicationWorkerAllowed({ NODE_ENV: 'production', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).toThrow(/production/i);
      expect(() => assertDemoApplicationWorkerAllowed({ NODE_ENV: 'development', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).not.toThrow();
    });

    it('exits non-zero immediately when application-worker.ts is spawned without explicit non-prod demo opt-in', async () => {
      const runWorker = (env: NodeJS.ProcessEnv) => new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx', WORKER_ENTRY], {
          env: { PATH: process.env.PATH, ...env },
          stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('exit', (code) => resolve(code));
      });

      expect(await runWorker({ NODE_ENV: 'development' })).toBe(1);
      expect(await runWorker({ NODE_ENV: 'production', [DEMO_APPLICATION_WORKER_ENV]: 'true' })).toBe(1);
    }, 15_000);

    it('blocks simulated application routes in production and labels demo responses in non-production', async () => {
      expect(isDemoApplicationsAllowed({}, { NODE_ENV: 'production' })).toBe(false);
      expect(isDemoApplicationsAllowed({ demoEnabled: true }, { NODE_ENV: 'production' })).toBe(false);
      expect(isDemoApplicationsAllowed({ demoEnabled: false }, { NODE_ENV: 'development' })).toBe(false);
      expect(isDemoApplicationsAllowed({}, { NODE_ENV: 'development', ENABLE_DEMO_APPLICATIONS: 'false' })).toBe(false);
      expect(isDemoApplicationsAllowed({}, { NODE_ENV: 'development', ENABLE_DEMO_APPLICATIONS: 'true' })).toBe(true);

      const user = { id: '00000000-0000-4000-8000-000000000001', email: 'u@example.test', role: 'user' as const, createdAt: new Date().toISOString() };
      const fakeDb = {
        query: async () => ({ rows: [], rowCount: 0 }),
      } as unknown as Db;

      // Production app rejects authenticated demo application requests with 403 demo_disabled
      const prodApp = Fastify();
      await prodApp.register(applicationRoutes, {
        prefix: '/applications',
        db: fakeDb,
        currentUser: async () => user,
        nodeEnv: 'production',
      });
      try {
        const res = await prodApp.inject({ method: 'GET', url: '/applications/accounts' });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: 'demo_disabled', simulated: true });
      } finally {
        await prodApp.close();
      }

      // Dev demo app labels responses with simulated: true and X-Application-Mode: demo-simulated
      const devApp = Fastify();
      await devApp.register(applicationRoutes, {
        prefix: '/applications',
        db: fakeDb,
        currentUser: async () => user,
        nodeEnv: 'development',
        demoEnabled: true,
      });
      try {
        const res = await devApp.inject({ method: 'GET', url: '/applications/accounts' });
        expect(res.statusCode).toBe(200);
        expect(res.headers[APPLICATION_MODE_HEADER]).toBe(DEMO_APPLICATION_MODE);
        expect(res.json()).toEqual({ accounts: [], simulated: true });
      } finally {
        await devApp.close();
      }
    });
  });
});
