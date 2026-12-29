import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const FRONTEND_DIR = fileURLToPath(new URL('../frontend/', import.meta.url));
const TSC_BIN = fileURLToPath(new URL('../../../node_modules/.bin/tsc', import.meta.url));

interface CdpPage {
  navigate(url: string): Promise<void>;
  addInitScript(source: string): Promise<void>;
  eval<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

async function launchChromePage(): Promise<CdpPage> {
  const profile = await mkdtemp(join(tmpdir(), 'ia-login-ui-chrome-'));
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-pipe',
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

  const cdpOut = chrome.stdio[3] as Writable | null;
  const cdpIn = chrome.stdio[4] as Readable | null;
  if (!cdpOut || !cdpIn) throw new Error('Chrome CDP pipe unavailable');

  let nextId = 0;
  let buffer = Buffer.alloc(0);
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  cdpIn.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const zero = buffer.indexOf(0);
      if (zero === -1) break;
      const frame = buffer.subarray(0, zero).toString('utf8');
      buffer = buffer.subarray(zero + 1);
      if (!frame) continue;
      const message = JSON.parse(frame) as { id?: number; result?: unknown; error?: { message?: string } };
      if (message.id !== undefined) {
        const waiter = pending.get(message.id);
        if (waiter) {
          pending.delete(message.id);
          if (message.error) waiter.reject(new Error(message.error.message || 'CDP error'));
          else waiter.resolve(message.result);
        }
      }
    }
  });

  const send = <T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> => {
    const id = ++nextId;
    const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    return new Promise<T>((resolvePromise, rejectPromise) => {
      pending.set(id, { resolve: resolvePromise as (v: unknown) => void, reject: rejectPromise });
      cdpOut.write(payload + '\0');
    });
  };

  const { targetId } = await send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);

  return {
    async addInitScript(source: string) {
      await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
    },
    async navigate(url: string) {
      await send('Page.navigate', { url }, sessionId);
      for (let i = 0; i < 100; i++) {
        const ready = await this.eval<string>('document.readyState');
        if (ready === 'complete') break;
        await new Promise((r) => setTimeout(r, 30));
      }
    },
    async eval<T = unknown>(expression: string): Promise<T> {
      const res = await send<{
        result?: { value?: T; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page eval error');
      }
      return res.result?.value as T;
    },
    async close() {
      try { chrome.kill('SIGTERM'); } catch { /* ignore */ }
      await once(chrome, 'close').catch(() => undefined);
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

async function compileDesktopFrontend(): Promise<{ dir: string; origin: string; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'ia-login-ui-fe-'));
  execFileSync(TSC_BIN, ['--project', join(FRONTEND_DIR, 'tsconfig.json'), '--outDir', dir], { stdio: 'pipe' });
  for (const asset of ['index.html', 'style.css', 'guide.css', 'onboarding.css', 'mascot.png']) {
    await copyFile(join(FRONTEND_DIR, asset), join(dir, asset));
  }
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
  };
  const root = resolve(dir);
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const rel = pathname === '/' ? '/index.html' : pathname;
      const target = resolve(root, '.' + rel);
      if (!target.startsWith(root)) { res.writeHead(403).end(); return; }
      const body = await readFile(target);
      res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Frontend fixture server failed to bind');
  return {
    dir,
    origin: `http://127.0.0.1:${addr.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

describe('Desktop Login Page UI', () => {
  let frontend: Awaited<ReturnType<typeof compileDesktopFrontend>>;

  beforeAll(async () => {
    frontend = await compileDesktopFrontend();
  }, 30_000);

  afterAll(async () => {
    await frontend?.close();
  });

  it('disables text selection on startup, keeps browser login retryable, toggles password visibility, and completes browser handoff', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          const state = {
            browserStartAttempts: 0,
            browserPolls: 0,
            openedUrls: [],
            openedCabinet: [],
          };
          window.__LOGIN_TEST__ = state;
          class Channel { constructor() { this.onmessage = () => {}; } }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'verified', generation: 1, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: false, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+K', modeShortcutRegistered: false, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd === 'open_cabinet') { state.openedCabinet.push(args.section); return null; }
                if (cmd === 'browser_login_url') return 'https://ghosttalk.tech/cabinet/?desktop_handoff=' + args.handoffId;
                if (cmd === 'open_browser_login') { state.openedUrls.push(args.handoffId); return null; }
                if (cmd !== 'operate') return {};
                switch (args.op) {
                  case 'restore-session': return { restored: false };
                  case 'browser-login-start': {
                    state.browserStartAttempts++;
                    if (state.browserStartAttempts === 1) {
                      throw { code: 'unavailable', message: 'Сервер временно недоступен.' };
                    }
                    return { handoffId: '123e4567-e89b-42d3-a456-426614174000', expiresInSec: 300 };
                  }
                  case 'browser-login-poll': {
                    state.browserPolls++;
                    if (state.browserPolls === 1) throw { code: 'unavailable', message: 'Сервер временно недоступен.' };
                    return { status: 'approved' };
                  }
                  case 'browser-login-cancel': return { cancelled: true };
                  case 'active': return { meeting: null, startCommandLease: 'lease-1' };
                  case 'contexts': return { context: null, contexts: [] };
                  case 'models': return { choices: { speech: null, text: null, vision: null }, defaults: { speech: null, text: null, vision: null }, models: [] };
                  case 'account-access': return { mode: 'commercial', policyVersion: null, consentRequired: false };
                  case 'billing': return { mode: 'commercial', billingEnabled: false, entitlements: null };
                  default: return {};
                }
              }
            },
            event: { async listen() { return () => {}; } }
          };
        })();
      `);

      await page.navigate(frontend.origin);

      const startup = await page.eval<{
        selectionText: string;
        activeTag: string;
        activeId: string;
        onboardingUserSelect: string;
        topbarUserSelect: string;
        emailUserSelect: string;
      }>(`(async () => {
        for (let i = 0; i < 60 && document.getElementById('login-step')?.hidden !== false; i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        const onboarding = document.querySelector('.onboarding');
        const topbar = document.querySelector('.topbar');
        const email = document.getElementById('email');
        return {
          selectionText: window.getSelection()?.toString() || '',
          activeTag: document.activeElement?.tagName || '',
          activeId: document.activeElement?.id || '',
          onboardingUserSelect: getComputedStyle(onboarding).userSelect,
          topbarUserSelect: getComputedStyle(topbar).userSelect,
          emailUserSelect: getComputedStyle(email).userSelect,
        };
      })()`);

      expect(startup.selectionText).toBe('');
      expect(startup.activeId).not.toBe('login-title');
      expect(startup.onboardingUserSelect).toBe('none');
      expect(startup.topbarUserSelect).toBe('none');
      expect(startup.emailUserSelect).toBe('text');

      // Test password toggle, email sync, forgot password link, registration click, and browser login retry + completion.
      const flow = await page.eval<{
        syncedPasswordEmail: string;
        passwordTypeAfterShow: string;
        passwordTypeAfterHide: string;
        forgotReturnedToCode: boolean;
        forgotPreservedEmail: string;
        openedCabinet: string[];
        stayedOnBrowserAfterError: boolean;
        retryVisibleAfterError: boolean;
        errorFeedback: string;
        linkValue: string;
        openBrowserVisible: boolean;
        finalView: string;
        openedUrlsCount: number;
      }>(`(async () => {
        // Enter email and switch to password tab
        const email = document.getElementById('email');
        email.value = 'user@ghosttalk.tech';
        document.getElementById('password-method').click();
        await new Promise(r => setTimeout(r, 20));
        const syncedPasswordEmail = document.getElementById('password-email').value;

        // Toggle password visibility
        const pwd = document.getElementById('account-password');
        const toggle = document.getElementById('toggle-password');
        toggle.click();
        const passwordTypeAfterShow = pwd.type;
        toggle.click();
        const passwordTypeAfterHide = pwd.type;

        // Click "Забыли пароль? Войти по коду"
        document.getElementById('password-email').value = 'reset@ghosttalk.tech';
        document.getElementById('password-forgot').click();
        await new Promise(r => setTimeout(r, 20));
        const forgotReturnedToCode = document.getElementById('code-method').getAttribute('aria-pressed') === 'true';
        const forgotPreservedEmail = document.getElementById('email').value;

        // Click registration link
        document.getElementById('open-registration').click();
        await new Promise(r => setTimeout(r, 20));

        // Click browser login -> first attempt fails, must stay on browser tab with retry button
        document.getElementById('browser-login').click();
        for (let i = 0; i < 40 && document.getElementById('retry-browser-login').hidden; i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        const stayedOnBrowserAfterError = document.getElementById('browser-login').getAttribute('aria-pressed') === 'true';
        const retryVisibleAfterError = !document.getElementById('retry-browser-login').hidden;
        const errorFeedback = document.getElementById('feedback').textContent || '';

        // Click retry -> succeeds, shows link + open button, survives transient poll error, logs in
        document.getElementById('retry-browser-login').click();
        for (let i = 0; i < 40 && document.getElementById('open-browser-link').hidden; i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        const linkValue = document.getElementById('browser-link').value;
        const openBrowserVisible = !document.getElementById('open-browser-link').hidden;
        document.getElementById('open-browser-link').click();

        for (let i = 0; i < 120 && document.getElementById('surface').dataset.view !== 'focus'; i++) {
          await new Promise(r => setTimeout(r, 50));
        }
        return {
          syncedPasswordEmail,
          passwordTypeAfterShow,
          passwordTypeAfterHide,
          forgotReturnedToCode,
          forgotPreservedEmail,
          openedCabinet: window.__LOGIN_TEST__.openedCabinet,
          stayedOnBrowserAfterError,
          retryVisibleAfterError,
          errorFeedback,
          linkValue,
          openBrowserVisible,
          finalView: document.getElementById('surface').dataset.view,
          openedUrlsCount: window.__LOGIN_TEST__.openedUrls.length,
        };
      })()`);

      expect(flow.syncedPasswordEmail).toBe('user@ghosttalk.tech');
      expect(flow.passwordTypeAfterShow).toBe('text');
      expect(flow.passwordTypeAfterHide).toBe('password');
      expect(flow.forgotReturnedToCode).toBe(true);
      expect(flow.forgotPreservedEmail).toBe('reset@ghosttalk.tech');
      expect(flow.openedCabinet).toEqual(['register']);
      expect(flow.stayedOnBrowserAfterError).toBe(true);
      expect(flow.retryVisibleAfterError).toBe(true);
      expect(flow.errorFeedback).toContain('Сервер временно недоступен');
      expect(flow.linkValue).toBe('https://ghosttalk.tech/cabinet/?desktop_handoff=123e4567-e89b-42d3-a456-426614174000');
      expect(flow.openBrowserVisible).toBe(true);
      expect(flow.openedUrlsCount).toBe(2);
      expect(flow.finalView).toBe('focus');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('allows switching window privacy mode in settings and triggers app restart command', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          const state = { privacyCalls: [] };
          window.__PRIVACY_TEST__ = state;
          class Channel { constructor() { this.onmessage = () => {}; } }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'visible', generation: 1, hideFromCapture: false, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: false, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+K', modeShortcutRegistered: false, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd === 'set_window_privacy_mode') {
                  state.privacyCalls.push(args.hideFromCapture);
                  return null;
                }
                if (cmd !== 'operate') return {};
                switch (args.op) {
                  case 'restore-session': return { restored: true, email: 'demo@ghosttalk.tech' };
                  case 'active': return { meeting: null, startCommandLease: 'lease-1' };
                  case 'contexts': return { context: null, contexts: [] };
                  case 'models': return { choices: { speech: null, text: null, vision: null }, defaults: { speech: null, text: null, vision: null }, models: [] };
                  case 'account-access': return { mode: 'commercial', policyVersion: null, consentRequired: false };
                  case 'billing': return { mode: 'commercial', billingEnabled: false, entitlements: null };
                  default: return {};
                }
              }
            },
            event: { async listen() { return () => {}; } }
          };
        })();
      `);

      await page.navigate(frontend.origin);

      const result = await page.eval<{
        warningHidden: boolean;
        warningButtonText: string;
        selectValue: string;
        privacyCalls: boolean[];
      }>(`(async () => {
        for (let i = 0; i < 60 && !document.getElementById('open-settings'); i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        const warningHidden = document.getElementById('visible-window-warning').hidden;
        const warningButtonText = document.getElementById('visible-window-retry').textContent || '';
        document.getElementById('open-settings').click();
        const select = document.getElementById('window-privacy-mode');
        const selectValue = select.value;
        select.value = 'hidden';
        select.dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 20));
        return {
          warningHidden,
          warningButtonText,
          selectValue,
          privacyCalls: window.__PRIVACY_TEST__.privacyCalls,
        };
      })()`);

      expect(result.warningHidden).toBe(false);
      expect(result.warningButtonText).toBe('Включить сокрытие');
      expect(result.selectValue).toBe('visible');
      expect(result.privacyCalls).toEqual([true]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('validates login inline, hides unsupported password tab, toggles alwaysOnTop, renders markdown summary, and deletes unended history', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          const state = { alwaysOnTop: [], clickThrough: [], ops: [], authed: false };
          window.__BUGFIX_TEST__ = state;
          class Channel { constructor() { this.onmessage = () => {}; } }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'verified', generation: 1, hideFromCapture: true, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: true, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+Shift+K', modeShortcutRegistered: true, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'set_always_on_top') { state.alwaysOnTop.push(args.enabled); return null; }
                if (cmd === 'set_click_through') { state.clickThrough.push(args.enabled); return { clickThrough: args.enabled, clickThroughAvailable: true, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+Shift+K', modeShortcutRegistered: true, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null }; }
                if (cmd === 'browser_login_url') return 'https://ghosttalk.tech/cabinet/?desktop_handoff=' + args.handoffId;
                if (cmd === 'open_browser_login') return null;
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd !== 'operate') return {};
                state.ops.push(args.op);
                switch (args.op) {
                  case 'restore-session': return { restored: state.authed };
                  case 'browser-login-start': return { handoffId: '11111111-2222-3333-4444-555555555555', expiresInSec: 60 };
                  case 'browser-login-poll': return { status: 'pending' };
                  case 'browser-login-cancel': return { cancelled: true };
                  case 'password-login': throw { code: 'unsupported', message: 'Сервер не поддерживает вход по паролю.' };
                  case 'request-code': return { sent: true };
                  case 'confirm-code': state.authed = true; return { email: 'demo@ghosttalk.tech' };
                  case 'active': return { meeting: { meetingId: 'm-1', title: 'Оборванная', state: 'active', epoch: 2, commandLease: 'lease-end', canContinue: true }, startCommandLease: 'lease-1' };
                  case 'contexts': return { context: null, contexts: [] };
                  case 'models': return { choices: { speech: null, text: null, vision: null }, defaults: { speech: null, text: null, vision: null }, models: [] };
                  case 'account-access': return { mode: 'commercial', policyVersion: null, consentRequired: false };
                  case 'billing': return { mode: 'commercial', billingEnabled: false, entitlements: null };
                  case 'history': return { meetings: [{ id: 'm-1', title: 'Оборванная', state: 'active', startedAt: new Date().toISOString() }], nextCursor: null };
                  case 'history-detail': return { meeting: { id: 'm-1', title: 'Оборванная', state: 'active', startedAt: new Date().toISOString() }, events: [], nextCursor: null };
                  case 'history-summary': return { state: 'ready', text: '**Сводка встречи**\\n- **REST API**: разобрали контракты' };
                  case 'history-review': return { state: 'not_applicable' };
                  case 'end': return { ended: true };
                  case 'history-delete': return { deleted: true };
                  default: return {};
                }
              }
            },
            event: { async listen() { return () => {}; } }
          };
        })();
      `);

      await page.navigate(frontend.origin);

      const res = await page.eval<{
        emptyEmailFeedback: string;
        passwordTabVisible: boolean;
        alwaysOnTopCalls: boolean[];
        menuClickThroughVisible: boolean;
        clickThroughCalls: boolean[];
        summaryStrongCount: number;
        summaryRawStars: boolean;
        deleteVisibleForActive: boolean;
        opsIncludeEndBeforeDelete: boolean;
      }>(`(async () => {
        for (let i = 0; i < 60 && (!document.getElementById('login-step') || document.getElementById('login-step').hidden); i++) await new Promise(r => setTimeout(r, 25));
        // BUG-8: empty email inline validation
        document.getElementById('request-code').click();
        await new Promise(r => setTimeout(r, 20));
        const emptyEmailFeedback = document.getElementById('feedback').textContent || '';

        // Password tab stays visible when user clicks it
        document.getElementById('password-method').click();
        await new Promise(r => setTimeout(r, 20));
        const passwordTabVisible = !document.getElementById('password-method').hidden;

        // BUG-5: browser login lowers alwaysOnTop and cancel restores it
        document.getElementById('browser-login').click();
        for (let i = 0; i < 40 && window.__BUGFIX_TEST__.alwaysOnTop.length < 1; i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('cancel-browser-login').click();
        for (let i = 0; i < 40 && window.__BUGFIX_TEST__.alwaysOnTop.length < 2; i++) await new Promise(r => setTimeout(r, 20));

        // Login via code
        document.getElementById('email').value = 'demo@ghosttalk.tech';
        document.getElementById('request-code').click();
        for (let i = 0; i < 40 && document.getElementById('code-form').hidden; i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('code').value = '123456';
        document.getElementById('submit-code').click();
        for (let i = 0; i < 60 && document.getElementById('navigation').hidden; i++) await new Promise(r => setTimeout(r, 25));

        // BUG-10: click-through in window menu
        const menuBtn = document.getElementById('menu-click-through');
        const menuClickThroughVisible = !menuBtn.hidden;
        menuBtn.click();
        await new Promise(r => setTimeout(r, 30));

        // Open History -> open unended meeting -> check BUG-2 markdown summary & BUG-6 delete
        document.getElementById('history-tab').click();
        for (let i = 0; i < 60 && !document.querySelector('#history-items button'); i++) await new Promise(r => setTimeout(r, 20));
        document.querySelector('#history-items button').click();
        for (let i = 0; i < 60 && !document.querySelector('#summary strong'); i++) await new Promise(r => setTimeout(r, 20));

        const summaryEl = document.getElementById('summary');
        const summaryStrongCount = summaryEl.querySelectorAll('strong').length;
        const summaryRawStars = (summaryEl.textContent || '').includes('**');
        const delBtn = document.getElementById('delete-history');
        const deleteVisibleForActive = !delBtn.hidden;
        delBtn.click();
        await new Promise(r => setTimeout(r, 20));
        document.getElementById('confirm-delete-history').click();
        for (let i = 0; i < 60 && !window.__BUGFIX_TEST__.ops.includes('history-delete'); i++) await new Promise(r => setTimeout(r, 20));

        const ops = window.__BUGFIX_TEST__.ops;
        const endIdx = ops.indexOf('end');
        const delIdx = ops.indexOf('history-delete');
        return {
          emptyEmailFeedback,
          passwordTabVisible,
          alwaysOnTopCalls: window.__BUGFIX_TEST__.alwaysOnTop,
          menuClickThroughVisible,
          clickThroughCalls: window.__BUGFIX_TEST__.clickThrough,
          summaryStrongCount,
          summaryRawStars,
          deleteVisibleForActive,
          opsIncludeEndBeforeDelete: endIdx !== -1 && delIdx > endIdx,
        };
      })()`);

      expect(res.emptyEmailFeedback).toBe('Введите электронную почту.');
      expect(res.passwordTabVisible).toBe(true);
      expect(res.alwaysOnTopCalls).toEqual([false, true]);
      expect(res.menuClickThroughVisible).toBe(true);
      expect(res.clickThroughCalls).toEqual([true]);
      expect(res.summaryStrongCount).toBeGreaterThanOrEqual(2);
      expect(res.summaryRawStars).toBe(false);
      expect(res.deleteVisibleForActive).toBe(true);
      expect(res.opsIncludeEndBeforeDelete).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);
});
