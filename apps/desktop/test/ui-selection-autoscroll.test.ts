import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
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
  const profile = await mkdtemp(join(tmpdir(), 'ia-ui-sel-scroll-chrome-'));
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1024,768',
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
  const dir = await mkdtemp(join(tmpdir(), 'ia-ui-sel-scroll-fe-'));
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

describe('UI text selection CSS contract', () => {
  const css = readFileSync(join(FRONTEND_DIR, 'style.css'), 'utf8');

  it('disables text selection on main/history reading blocks and allows it only for inputs and #login-step', () => {
    const userSelectTextRules = [...css.matchAll(/([^{}]+)\{[^}]*user-select\s*:\s*text/gi)].map((m) => m[1]!.trim());
    expect(userSelectTextRules.length).toBe(1);
    const selector = userSelectTextRules[0]!;
    expect(selector).toContain('input:not([readonly])');
    expect(selector).toContain('textarea');
    expect(selector).toContain('#login-step');
    expect(selector).toContain('#login-step *');
    for (const forbidden of ['#turn', '#history-detail', '#summary', '#history-review']) {
      expect(selector).not.toContain(forbidden);
    }
    expect(css).not.toMatch(/cursor\s*:\s*(grab|grabbing)/i);
  });

  it('configures independent scrolling for #live-transcript and .recent-utterance', () => {
    const liveBlock = css.match(/#live-transcript\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(liveBlock).toContain('max-height:');
    expect(liveBlock).toContain('overflow-y: auto');
    expect(liveBlock).toContain('overscroll-behavior: contain');

    const recentBlock = css.match(/\.recent-utterance\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(recentBlock).toContain('max-height: 7.5em');
    expect(recentBlock).toContain('overflow-y: auto');
    expect(recentBlock).toContain('overscroll-behavior: contain');
  });
});

describe('UI selection guard and smart auto-scroll behavior', () => {
  let frontend: Awaited<ReturnType<typeof compileDesktopFrontend>>;

  beforeAll(async () => {
    frontend = await compileDesktopFrontend();
  }, 30_000);

  afterAll(async () => {
    await frontend?.close();
  });

  it('enforces selectstart/dragstart restrictions across login, protection-report, and focus views', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          class Channel { constructor() { this.onmessage = () => {}; } }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'verified', generation: 1, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: false, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+K', modeShortcutRegistered: false, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd !== 'operate') return {};
                switch (args.op) {
                  case 'restore-session': return { restored: false };
                  case 'request-code': return { sent: true };
                  case 'confirm-code': return { email: 'demo@ghosttalk.tech' };
                  case 'active': return { meeting: { meetingId: 'm-1', title: 'Test', state: 'active', epoch: 1, contextRevision: 'r1', commandLease: 'l1', canContinue: true }, startCommandLease: 'l0' };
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

      const loginCheck = await page.eval<{
        onboardingUserSelect: string;
        loginTitleUserSelect: string;
        emailUserSelect: string;
        topbarSelectPrevented: boolean;
        topbarDragPrevented: boolean;
        loginTitleSelectPrevented: boolean;
        loginTitleTextNodeSelectPrevented: boolean;
        emailSelectPrevented: boolean;
        reportReadonlyPrevented: boolean;
        reportCopyAllowed: boolean;
      }>(`(async () => {
        for (let i = 0; i < 60 && document.getElementById('login-step')?.hidden !== false; i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        const fire = (target, type) => {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          target.dispatchEvent(ev);
          return ev.defaultPrevented;
        };
        const onboarding = document.querySelector('.onboarding');
        const topbar = document.querySelector('.topbar');
        const loginTitle = document.getElementById('login-title');
        const email = document.getElementById('email');
        const report = document.getElementById('protection-report');
        const reportReadonlyPrevented = fire(report, 'selectstart');
        report.style.userSelect = 'text';
        const reportCopyAllowed = !fire(report, 'selectstart');
        report.style.userSelect = '';

        const res = {
          onboardingUserSelect: getComputedStyle(onboarding).userSelect,
          loginTitleUserSelect: getComputedStyle(loginTitle).userSelect,
          emailUserSelect: getComputedStyle(email).userSelect,
          topbarSelectPrevented: fire(topbar, 'selectstart'),
          topbarDragPrevented: fire(topbar, 'dragstart'),
          loginTitleSelectPrevented: fire(loginTitle, 'selectstart'),
          loginTitleTextNodeSelectPrevented: fire(loginTitle.firstChild, 'selectstart'),
          emailSelectPrevented: fire(email, 'selectstart'),
          reportReadonlyPrevented,
          reportCopyAllowed,
        };

        // Sign in to reach focus view
        email.value = 'demo@ghosttalk.tech';
        document.getElementById('request-code').click();
        for (let i = 0; i < 40 && document.getElementById('code-form').hidden; i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('code').value = '123456';
        document.getElementById('submit-code').click();
        for (let i = 0; i < 60 && document.getElementById('surface').dataset.view !== 'focus'; i++) await new Promise(r => setTimeout(r, 20));
        return res;
      })()`);

      expect(loginCheck.onboardingUserSelect).toBe('none');
      expect(loginCheck.loginTitleUserSelect).toBe('text');
      expect(loginCheck.emailUserSelect).toBe('text');
      expect(loginCheck.topbarSelectPrevented).toBe(true);
      expect(loginCheck.topbarDragPrevented).toBe(true);
      expect(loginCheck.loginTitleSelectPrevented).toBe(false);
      expect(loginCheck.loginTitleTextNodeSelectPrevented).toBe(false);
      expect(loginCheck.emailSelectPrevented).toBe(false);
      expect(loginCheck.reportReadonlyPrevented).toBe(true);
      expect(loginCheck.reportCopyAllowed).toBe(true);

      const focusCheck = await page.eval<{
        turnUserSelect: string;
        recentUserSelect: string;
        liveTranscriptUserSelect: string;
        questionUserSelect: string;
        turnSelectPrevented: boolean;
        turnDragPrevented: boolean;
        questionSelectPrevented: boolean;
        rangeSelectPrevented: boolean;
        checkboxSelectPrevented: boolean;
      }>(`(() => {
        const fire = (target, type) => {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          target.dispatchEvent(ev);
          return ev.defaultPrevented;
        };
        const turn = document.getElementById('turn');
        const recent = document.getElementById('recent-utterance');
        const liveTranscript = document.getElementById('live-transcript');
        const question = document.getElementById('question');
        const rangeInput = document.getElementById('focus-background');
        const checkboxInput = document.getElementById('focus-recent');
        return {
          turnUserSelect: getComputedStyle(turn).userSelect,
          recentUserSelect: getComputedStyle(recent).userSelect,
          liveTranscriptUserSelect: getComputedStyle(liveTranscript).userSelect,
          questionUserSelect: getComputedStyle(question).userSelect,
          turnSelectPrevented: fire(turn, 'selectstart'),
          turnDragPrevented: fire(turn, 'dragstart'),
          questionSelectPrevented: fire(question, 'selectstart'),
          rangeSelectPrevented: fire(rangeInput, 'selectstart'),
          checkboxSelectPrevented: fire(checkboxInput, 'selectstart'),
        };
      })()`);

      expect(focusCheck.turnUserSelect).toBe('none');
      expect(focusCheck.recentUserSelect).toBe('none');
      expect(focusCheck.liveTranscriptUserSelect).toBe('none');
      expect(focusCheck.questionUserSelect).toBe('text');
      expect(focusCheck.turnSelectPrevented).toBe(true);
      expect(focusCheck.turnDragPrevented).toBe(true);
      expect(focusCheck.questionSelectPrevented).toBe(false);
      expect(focusCheck.rangeSelectPrevented).toBe(true);
      expect(focusCheck.checkboxSelectPrevented).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('auto-scrolls #recent-utterance and #live-transcript, pauses when scrolled up, resumes within 24px, and resets', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          localStorage.setItem('replika.focus.v1', JSON.stringify({ expanded: true, recent: true }));
          const channels = { watch: null, audio: null };
          window.__SCROLL_TEST__ = channels;
          class Channel { constructor() { this.onmessage = () => {}; } }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'verified', generation: 1, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: false, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+K', modeShortcutRegistered: false, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'toggle_mode') return { expanded: true, revision: 2 };
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd === 'audio_set_enabled') return { track: args.track, mode: args.enabled ? 'streaming' : 'off', selectedDeviceId: 'default', suspended: false, fallbackActive: false };
                if (cmd === 'audio_select_device') return {};
                if (cmd !== 'operate') return {};
                switch (args.op) {
                  case 'restore-session': return { restored: true, email: 'demo@ghosttalk.tech' };
                  case 'active': return { meeting: { meetingId: 'm-scroll', title: 'Scroll Test', state: 'active', epoch: 1, contextRevision: 'r1', commandLease: 'l1', canContinue: true }, startCommandLease: 'l0' };
                  case 'authorize-capture': return { meetingId: 'm-scroll', title: 'Scroll Test', state: 'active', epoch: 1, contextRevision: 'r1', commandLease: 'l1', canContinue: true };
                  case 'account-access': return { mode: 'beta', policyVersion: null, consentRequired: false };
                  case 'billing': return { mode: 'beta', billingEnabled: false, entitlements: null };
                  case 'contexts': return { context: null, contexts: [] };
                  case 'models': return { choices: { speech: null, text: null, vision: null }, defaults: { speech: null, text: null, vision: null }, models: [] };
                  case 'watch-start':
                    channels.watch = args.partial;
                    return new Promise(() => {});
                  case 'audio-start':
                    channels.audio = args.partial;
                    return new Promise(() => {});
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
        recentOverflowing: boolean;
        recentDistInitial: number;
        recentTopAfterScrollUpAndUpdate: number;
        recentDistAfterResume: number;
        recentDistAfterResetAndReappear: number;
        liveOverflowing: boolean;
        liveDistInitial: number;
        liveTopAfterScrollUpAndUpdate: number;
        liveDistAfterResume: number;
      }>(`(async () => {
        const nextFrames = async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        };
        for (let i = 0; i < 80 && !window.__SCROLL_TEST__.watch; i++) {
          await new Promise(r => setTimeout(r, 25));
        }
        const watch = window.__SCROLL_TEST__.watch;

        // Authorize capture and enable mic first so playing['microphone'] === true and audio-start attaches
        const authBtn = document.getElementById('authorize-capture');
        if (authBtn && !authBtn.hidden) {
          authBtn.click();
          await new Promise(r => setTimeout(r, 40));
        }
        document.getElementById('mic-toggle').disabled = false;
        document.getElementById('mic-toggle').click();
        for (let i = 0; i < 60 && !window.__SCROLL_TEST__.audio; i++) {
          await new Promise(r => setTimeout(r, 25));
        }
        const audio = window.__SCROLL_TEST__.audio;

        // 1. Test #recent-utterance smart auto-scroll via transcriptDraft
        const recent = document.getElementById('recent-utterance');
        const longSentence = Array.from({ length: 24 }, (_, i) => 'Фраза номер ' + (i + 1) + ' для проверки длинной распознанной речи в блоке последней реплики.').join(' ');
        watch.onmessage({ kind: 'transcriptDraft', lane: 'me', questionText: longSentence, epoch: 1, seq: 1 });
        await nextFrames();
        const recentOverflowing = recent.scrollHeight > recent.clientHeight + 40;
        const recentDistInitial = recent.scrollHeight - recent.scrollTop - recent.clientHeight;

        // Scroll user up (> 24px from bottom)
        recent.scrollTop = 0;
        recent.dispatchEvent(new Event('scroll'));
        await nextFrames();
        watch.onmessage({ kind: 'transcriptDraft', lane: 'me', questionText: longSentence + ' Ещё один длинный фрагмент текста в конце.', epoch: 1, seq: 2 });
        await nextFrames();
        const recentTopAfterScrollUpAndUpdate = recent.scrollTop;

        // Scroll user back within 24px of bottom -> should resume auto-scroll on next update
        recent.scrollTop = Math.max(0, recent.scrollHeight - recent.clientHeight - 16);
        recent.dispatchEvent(new Event('scroll'));
        await nextFrames();
        watch.onmessage({ kind: 'transcriptDraft', lane: 'me', questionText: longSentence + ' Ещё один длинный фрагмент текста в конце. И финальное продолжение речи для докрутки.', epoch: 1, seq: 3 });
        await nextFrames();
        const recentDistAfterResume = recent.scrollHeight - recent.scrollTop - recent.clientHeight;

        // Scroll up, then clear draft (hides #recent-utterance -> reset), then reappear -> must auto-scroll to bottom
        recent.scrollTop = 0;
        recent.dispatchEvent(new Event('scroll'));
        await nextFrames();
        watch.onmessage({ kind: 'transcriptDraft', lane: 'me', questionText: '', epoch: 1, seq: 4 });
        await nextFrames();
        watch.onmessage({ kind: 'transcriptDraft', lane: 'me', questionText: longSentence + ' Повторное появление после скрытия.', epoch: 1, seq: 5 });
        await nextFrames();
        const recentDistAfterResetAndReappear = recent.scrollHeight - recent.scrollTop - recent.clientHeight;

        // 2. Test #live-transcript smart auto-scroll
        const live = document.getElementById('live-transcript');
        for (let i = 1; i <= 18; i++) {
          audio.onmessage({ kind: 'utterance', text: 'Реплика #' + i + ': подробное обсуждение архитектуры, протоколов и деталей реализации.' });
        }
        await nextFrames();
        const liveOverflowing = live.scrollHeight > live.clientHeight + 40;
        const liveDistInitial = live.scrollHeight - live.scrollTop - live.clientHeight;

        // Scroll up > 24px -> pause auto-scroll
        live.scrollTop = 10;
        live.dispatchEvent(new Event('scroll'));
        await nextFrames();
        audio.onmessage({ kind: 'utterance', text: 'Реплика #19: новая строка, которая не должна сбивать позицию чтения пользователя.' });
        await nextFrames();
        const liveTopAfterScrollUpAndUpdate = live.scrollTop;

        // Scroll back within 24px -> resume auto-scroll
        live.scrollTop = Math.max(0, live.scrollHeight - live.clientHeight - 12);
        live.dispatchEvent(new Event('scroll'));
        await nextFrames();
        audio.onmessage({ kind: 'utterance', text: 'Реплика #20: после возврата вниз список снова автоматически докручивается до конца.' });
        await nextFrames();
        const liveDistAfterResume = live.scrollHeight - live.scrollTop - live.clientHeight;

        return {
          recentOverflowing,
          recentDistInitial,
          recentTopAfterScrollUpAndUpdate,
          recentDistAfterResume,
          recentDistAfterResetAndReappear,
          liveOverflowing,
          liveDistInitial,
          liveTopAfterScrollUpAndUpdate,
          liveDistAfterResume,
        };
      })()`);

      expect(res.recentOverflowing).toBe(true);
      expect(res.recentDistInitial).toBeLessThanOrEqual(2);
      expect(res.recentTopAfterScrollUpAndUpdate).toBe(0);
      expect(res.recentDistAfterResume).toBeLessThanOrEqual(2);
      expect(res.recentDistAfterResetAndReappear).toBeLessThanOrEqual(2);

      expect(res.liveOverflowing).toBe(true);
      expect(res.liveDistInitial).toBeLessThanOrEqual(2);
      expect(res.liveTopAfterScrollUpAndUpdate).toBe(10);
      expect(res.liveDistAfterResume).toBeLessThanOrEqual(2);
    } finally {
      await page.close();
    }
  }, 30_000);
});
