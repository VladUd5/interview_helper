/** Standalone local acceptance (not part of Vitest discovery).
 * node --conditions=development --import tsx apps/core/test/applications-browser.smoke.ts
 * Requires local PostgreSQL and Google Chrome; never contacts real providers.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair } from '@ia/shared';
import { allowEmail } from '../src/auth/codes.js';
import { createMailer } from '../src/auth/mailer.js';
import { createSigner } from '../src/auth/tokens.js';
import { loadCoreConfig } from '../src/config.js';
import { createCoreApp } from '../src/http.js';
import { testDb, TEST_URL } from './helpers/db.js';
import { captureLog } from './helpers/log.js';
import { testSmtp } from './helpers/smtp.js';

const DEADLINE_MS = 20_000;
const alice = 'browser-alice@example.test';
const bob = 'browser-bob@example.test';
const firstLetter = 'PRIVATE_BROWSER_LETTER_ORIGINAL <script>window.unwanted = true</script>';
const updatedLetter = 'PRIVATE_BROWSER_LETTER_EDITED <b>literal text</b>';
const cancellationLetter = 'PRIVATE_BROWSER_LETTER_CANCELLED';
const lostReceiptLetter = 'PRIVATE_BROWSER_LETTER_UNKNOWN';
const campaignLetter = 'PRIVATE_CAMPAIGN_LETTER <b>literal text from cabinet</b>';

async function until<T>(label: string, check: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + DEADLINE_MS;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

async function stopChild(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try { await exited; } finally { clearTimeout(timer); }
}

interface CdpReply { id?: number; result?: Record<string, any>; error?: { message: string } }
class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve(value: Record<string, any>): void; reject(error: Error): void }>();
  constructor(private socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as CdpReply;
      if (!message.id) return;
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) request?.reject(new Error('CDP command failed'));
      else request?.resolve(message.result ?? {});
    });
    socket.addEventListener('close', () => {
      for (const request of this.pending.values()) request.reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }
  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, any>> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, DEADLINE_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() { this.socket.close(); }
}

class Page {
  constructor(private cdp: Cdp, readonly sessionId: string) {}
  async evaluate<T = any>(expression: string): Promise<T> {
    const response = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.sessionId);
    if (response.exceptionDetails) throw new Error('Browser script failed');
    return response.result?.value as T;
  }
  async wait(expression: string, label: string) { return until(label, () => this.evaluate(expression)); }
  async click(id: string) {
    await this.wait(`!pending`, 'previous UI operation settled');
    await this.wait(`(() => { const e = document.getElementById(${JSON.stringify(id)}); return e && !e.hidden && !e.disabled && e.getClientRects().length > 0; })()`, `${id} available`);
    await this.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    await this.wait(`!pending`, `${id} UI operation settled`);
  }
  async fill(id: string, value: string) {
    await this.evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  }
  async submit(id: string) {
    await this.wait(`!pending`, 'previous UI operation settled');
    await this.evaluate(`document.getElementById(${JSON.stringify(id)}).requestSubmit()`);
    await this.wait(`!pending`, `${id} submission settled`);
  }
  async text(id: string): Promise<string> {
    return this.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
  }
  async reload(url: string) {
    await this.cdp.send('Page.navigate', { url }, this.sessionId);
    await this.wait(`document.getElementById('identity')?.textContent.length > 0`, 'session survives page navigation');
  }
  async detailStatus(status: string) {
    // Read via same-origin browser fetch, then refresh and check the actual UI status.
    await this.wait(`fetch('/cabinet/api/applications/' + window.smokeApplicationId).then(r => r.json()).then(a => a.status === ${JSON.stringify(status)})`, `application ${status}`);
    await this.click('application-refresh');
    if (status === 'submitted') assert.equal(await this.text('application-status'), 'Принят тестовой площадкой', 'Submitted status must be visible');
  }
}

async function campaignSmoke(page: Page, origin: string) {
  assert.equal(await page.evaluate('location.origin'), origin, 'Campaign remains on cabinet origin');
  assert.equal(await page.evaluate(`document.querySelectorAll('#application-hub .hh-setup a[href]').length`), 1, 'Only one HH login link');
  assert.equal(await page.evaluate(`document.getElementById('hh-campaign-status').getAttribute('role')`), 'status');
  assert.doesNotMatch(await page.evaluate(`document.querySelector('.hh-setup').textContent`), /hh\s*pro/i, 'No paid HH product');
  assert.equal(await page.evaluate(`document.getElementById('hh-limit').value`), '5');
  await page.evaluate(`(() => {
    window.smokeCampaign = { blobs: [], names: [], revoked: [], requests: 0, storage: JSON.stringify(localStorage) };
    const realFetch = window.fetch.bind(window);
    window.fetch = (...args) => { window.smokeCampaign.requests++; return realFetch(...args); };
    URL.createObjectURL = (blob) => { window.smokeCampaign.blobs.push(blob); return 'blob:local-campaign-' + window.smokeCampaign.blobs.length; };
    URL.revokeObjectURL = (url) => window.smokeCampaign.revoked.push(url);
    const realClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) { window.smokeCampaign.names.push(this.download); return; }
      return realClick.call(this);
    };
  })()`);
  const resume = 'https://hh.ru/resume/ABC123';
  const letter = campaignLetter;
  await page.fill('hh-companies', '  Компания\t Пример  \r\nкомпания пример\n\nЕщё компания');
  await page.fill('hh-vacancy-terms', '  Backend\t developer\nbackend developer\nинженер');
  await page.fill('hh-resume-url', resume);
  await page.fill('hh-letter', letter);
  await page.fill('hh-limit', '3');
  await page.submit('hh-campaign-form');
  const exported = await page.evaluate(`window.smokeCampaign.blobs[0]?.text().then(JSON.parse)`);
  assert.deepEqual(exported, {
    version: 1, companies: ['Компания Пример', 'Ещё компания'],
    vacancyTerms: ['Backend developer', 'инженер'], resumeUrl: resume, letter, limit: 3,
  }, 'Campaign schema, normalization and deduplication');
  assert.deepEqual(await page.evaluate(`window.smokeCampaign.names`), ['hh-campaign.json'], 'Fixed local filename');
  assert.deepEqual(await page.evaluate(`window.smokeCampaign.blobs.map(b => b.type)`), ['application/json']);
  await page.wait(`window.smokeCampaign.revoked.length === 1`, 'Blob URL revoked');
  assert.ok((await page.text('hh-campaign-status')).includes('hh-campaign.json'), 'Export result visible');
  assert.equal(await page.evaluate(`window.unwanted === undefined`), true, 'Campaign content never becomes markup');

  // Dispatch directly as well as using requestSubmit, covering the browser handler itself.
  async function invalid(id: string, value: string) {
    const before = await page.evaluate(`window.smokeCampaign.blobs.length`);
    const previous = await page.evaluate(`document.getElementById(${JSON.stringify(id)}).value`);
    await page.fill(id, value);
    await page.evaluate(`document.getElementById('hh-campaign-form').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}))`);
    assert.equal(await page.evaluate(`window.smokeCampaign.blobs.length`), before, 'Invalid campaign cannot export');
    assert.ok((await page.text('hh-campaign-status')).length > 0, 'Validation result visible');
    await page.fill(id, previous);
  }
  for (const bad of ['', ' \n\t', 'x'.repeat(121), Array.from({ length: 21 }, (_, i) => 'term ' + i).join('\n')]) await invalid('hh-vacancy-terms', bad);
  await invalid('hh-companies', '');
  await invalid('hh-companies', ' \n\t');
  await invalid('hh-companies', 'x'.repeat(121));
  await invalid('hh-companies', Array.from({ length: 21 }, (_, i) => 'company ' + i).join('\n'));
  for (const bad of ['https://hh.ru/resume/a?token=x', 'https://hh.ru/resume/a#x', 'https://hh.ru/resume/a/', 'https://hh.ru.evil.test/resume/a', 'http://hh.ru/resume/a', 'https://hh.ru/resume/я', 'https://hh.ru/resume/' + 'a'.repeat(129)]) await invalid('hh-resume-url', bad);
  for (const bad of ['0', '21', '1.5', '']) await invalid('hh-limit', bad);
  await invalid('hh-letter', 'x'.repeat(4001));
  assert.equal(await page.evaluate(`window.smokeCampaign.requests`), 0, 'Campaign never sends an HTTP request');
  assert.equal(await page.evaluate(`JSON.stringify(localStorage) === window.smokeCampaign.storage`), true, 'Campaign never persists browser storage');
  // Ordinary technical words are not credentials; exact upper bounds are valid.
  await page.fill('hh-companies', 'Cookie Session');
  await page.fill('hh-letter', 'П'.repeat(4000));
  await page.fill('hh-vacancy-terms', Array.from({ length: 20 }, (_, i) => 'т'.repeat(118) + String(i).padStart(2, '0')).join('\n'));
  await page.fill('hh-resume-url', 'https://hh.ru/resume/' + 'A'.repeat(128));
  await page.fill('hh-limit', '20');
  await page.submit('hh-campaign-form');
  assert.equal(await page.evaluate(`window.smokeCampaign.blobs.length`), 2, 'Upper bounds accepted');
  await page.fill('hh-companies', 'Cafe\u0301\nCafé');
  await page.fill('hh-vacancy-terms', 'session cookie');
  await page.fill('hh-letter', '');
  await page.fill('hh-limit', '1');
  await page.submit('hh-campaign-form');
  assert.deepEqual(await page.evaluate(`window.smokeCampaign.blobs[2]?.text().then(JSON.parse).then(c => ({ companies: c.companies, letter: c.letter, limit: c.limit }))`), { companies: ['Café'], letter: '', limit: 1 }, 'NFC, optional letter and lower limit accepted');
  assert.equal(await page.evaluate(`window.smokeCampaign.requests`), 0, 'No campaign export sends an HTTP request');
  assert.equal(await page.evaluate(`JSON.stringify(localStorage) === window.smokeCampaign.storage`), true, 'No campaign export persists browser storage');
  await page.evaluate(`resetApplications()`);
  assert.deepEqual(await page.evaluate(`['hh-companies','hh-vacancy-terms','hh-resume-url','hh-letter','hh-limit'].map(id => document.getElementById(id).value)`), ['', '', '', '', '5'], 'Application reset clears private campaign input');
  assert.equal(await page.text('hh-campaign-status'), '', 'Application reset clears export status');
  await page.click('applications-back');
  await page.click('open-applications');
}

async function main() {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(TEST_URL).hostname), 'Smoke database must be loopback');
  const database = await testDb();
  let smtp: Awaited<ReturnType<typeof testSmtp>> | undefined;
  let app: ReturnType<typeof createCoreApp> | undefined;
  let chrome: ChildProcessWithoutNullStreams | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;
  let profile: string | undefined;
  let cdp: Cdp | undefined;
  // This is a sink, not a forwarding proxy: no received request can leave loopback.
  const rejectingProxy = createServer((socket) => { socket.on('error', () => undefined); socket.destroy(); });
  const lines: string[] = [];
  const workerLines: string[] = [];
  const chromeLines: string[] = [];
  const tokens: string[] = [];
  try {
    smtp = await testSmtp();
    const log = captureLog(lines);
    const config = { ...loadCoreConfig({ NODE_ENV: 'development' }), smtpUrl: smtp.url, nodeSecret: 'local-browser-smoke' };
    app = createCoreApp({ db: database.db, config, log,
      signer: await createSigner((await generateKeyPair()).privatePem),
      mailer: createMailer({ smtpUrl: smtp.url, from: 'login@example.test', production: false, log }),
    });
    await allowEmail(database.db, alice);
    await allowEmail(database.db, bob);
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `${origin}/cabinet/`;
    const { rows: [schemaRow] } = await database.db.query<{ schema: string }>('select current_schema() as schema');
    assert.match(schemaRow!.schema, /^t_[a-f0-9]+$/);
    const workerDatabase = new URL(TEST_URL);
    workerDatabase.searchParams.set('options', `-c search_path=${schemaRow!.schema}`);
    const startWorker = () => {
      assert.ok(!worker, 'Only one acceptance worker may run');
      worker = spawn(process.execPath, ['--conditions=development', '--import', 'tsx', 'apps/core/src/application-worker.ts'], {
        cwd: process.cwd(), env: { ...process.env, DATABASE_URL: workerDatabase.toString(), LOG_LEVEL: 'info' }, stdio: 'pipe',
      });
      worker.once('error', () => workerLines.push('worker spawn failed'));
      worker.stdout.on('data', (chunk) => workerLines.push(String(chunk)));
      worker.stderr.on('data', (chunk) => workerLines.push(String(chunk)));
    };
    const stopWorker = async () => { await stopChild(worker); worker = undefined; };

    await new Promise<void>((resolve, reject) => {
      rejectingProxy.once('error', reject);
      rejectingProxy.listen(0, '127.0.0.1', resolve);
    });
    const proxyAddress = rejectingProxy.address();
    assert.ok(proxyAddress && typeof proxyAddress !== 'string');
    profile = await mkdtemp(join(tmpdir(), 'ia-applications-chrome-'));
    chrome = spawn(process.env.CHROME_BIN ?? '/usr/bin/google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
      '--disable-domain-reliability', '--disable-features=MediaRouter,OptimizationHints',
      // External browser HTTP(S) is fail-closed; only the local smoke origin bypasses the dead proxy.
      `--proxy-server=http://127.0.0.1:${proxyAddress.port}`, '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'pipe' });
    let chromeFailed = false;
    chrome.once('error', () => { chromeFailed = true; });
    chrome.stderr.on('data', (chunk) => chromeLines.push(String(chunk)));
    const endpoint = await until('Chrome DevTools endpoint', async () => {
      if (chromeFailed || chrome!.exitCode !== null) throw new Error('Chrome exited before starting');
      try {
        const [port, path] = (await readFile(join(profile!, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
        return port && path ? `ws://127.0.0.1:${port}${path}` : undefined;
      } catch { return undefined; }
    });
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Chrome connection failed')), { once: true });
    });
    cdp = new Cdp(socket);
    const browserContexts: string[] = [];
    async function newPage() {
      const { browserContextId } = await cdp!.send('Target.createBrowserContext');
      browserContexts.push(browserContextId);
      const { targetId } = await cdp!.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await cdp!.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp!.send('Page.enable', {}, sessionId);
      const navigation = await cdp!.send('Page.navigate', { url }, sessionId);
      if (navigation.errorText) throw new Error('Local page navigation failed: ' + navigation.errorText);
      const page = new Page(cdp!, sessionId);
      try {
        await page.wait(`document.getElementById('login') && !document.getElementById('login').hidden`, 'login form');
      } catch {
        const diagnostic = await page.evaluate(`({url:location.href, title:document.title, notice:document.getElementById('notice')?.textContent, loginPresent:!!document.getElementById('login'), script:typeof byId})`);
        throw new Error('Login page unavailable: ' + JSON.stringify(diagnostic));
      }
      return page;
    }
    async function login(page: Page, email: string) {
      await page.fill('email', email);
      await page.submit('email-form');
      const code = await until('SMTP code delivery', async () => smtp!.messages.findLast((m) => m.recipient === email)?.code);
      await page.wait(`!document.getElementById('code-form').hidden`, 'code form');
      await page.fill('code', code);
      await page.submit('code-form');
      await page.wait(`document.getElementById('identity').textContent === ${JSON.stringify(email)}`, 'authenticated identity');
    }
    const a = await newPage();
    const b = await newPage();
    await login(a, alice);
    await login(b, bob);
    console.log('PASS real SMTP login in two isolated Chrome sessions');

    await a.click('open-applications');
    assert.deepEqual(await a.evaluate(`(() => {
      const link = document.getElementById('application-hh-setup');
      return link && { visible: link.getClientRects().length > 0, href: link.href, target: link.target, rel: link.rel };
    })()`), {
      visible: true,
      href: 'https://hh.ru/',
      target: '_blank',
      rel: 'noopener noreferrer',
    }, 'HH login is a visible safe external link without session data');
    await campaignSmoke(a, origin);
    console.log('PASS local campaign validation, Blob export and safe HH login link (no external navigation)');
    await a.wait(`document.getElementById('application-account').options.length > 0 && document.getElementById('application-resume').options.length > 0`, 'demo account and resumes');
    await a.fill('application-query', 'инженер');
    await a.submit('application-search-form');
    await a.wait(`document.getElementById('application-vacancy').options.length === 1 && document.getElementById('application-vacancy').value === 'demo-engineer'`, 'local vacancy search');
    await a.fill('application-letter', firstLetter);
    await a.submit('application-draft-form');
    await a.wait(`!document.getElementById('application-detail').hidden && document.getElementById('application-preview-letter').textContent === ${JSON.stringify(firstLetter)}`, 'draft preview');
    assert.equal(await a.evaluate('window.unwanted === undefined'), true, 'Letter must be rendered as text');
    const { rows: [first] } = await database.db.query<{ id: string }>("select id from job_applications where vacancy_id = 'demo-engineer'");
    await a.evaluate(`window.smokeApplicationId = ${JSON.stringify(first!.id)}`);
    await a.click('application-edit');
    await a.wait(`!document.getElementById('application-edit-form').hidden`, 'edit form');
    await a.fill('application-edit-letter', updatedLetter);
    await a.evaluate(`(() => { const e = document.getElementById('application-edit-resume'); e.value = e.options[e.options.length - 1].value; })()`);
    await a.submit('application-edit-form');
    await a.wait(`document.getElementById('application-preview-letter').textContent === ${JSON.stringify(updatedLetter)} && /2/.test(document.getElementById('application-version').textContent)`, 'version 2 preview');
    console.log('PASS local search, literal draft rendering and updated versioned preview');

    // Lose only the successful HTTP response, not the request or database commit.
    await a.evaluate(`(() => {
      const realFetch = window.fetch.bind(window);
      window.smokeConfirmRequests = 0;
      window.smokeLostResponse = false;
      window.fetch = async (...args) => {
        const path = typeof args[0] === 'string' ? args[0] : args[0].url;
        const confirm = path.endsWith('/confirm');
        if (confirm) window.smokeConfirmRequests++;
        const response = await realFetch(...args);
        if (confirm && response.ok && !window.smokeLostResponse) {
          window.smokeLostResponse = true;
          throw new TypeError('Deliberately lost local acceptance response');
        }
        return response;
      };
    })()`);
    await a.click('application-confirm');
    await a.wait(`window.smokeLostResponse === true`, 'committed confirm response lost');
    await until('one queued job', async () => {
      const { rows: [row] } = await database.db.query<{ n: number; status: string }>(
        'select a.status, (select count(*)::int from application_jobs j where j.application_id = a.id) n from job_applications a where id = $1', [first!.id]);
      return row?.status === 'queued' && row.n === 1;
    });
    await a.click('application-refresh');
    await a.wait(`document.getElementById('application-confirm').hidden`, 'queued preview has no confirmation button');
    assert.equal(await a.evaluate('window.smokeConfirmRequests'), 1, 'Recovery must not repeat confirm');
    startWorker();
    await a.detailStatus('submitted');
    await a.wait(`document.getElementById('application-receipt').textContent.includes('TEST-')`, 'test receipt displayed');
    await stopWorker();
    const receipt = await a.text('application-receipt');
    assert.ok((await a.text('application-events')).length > 0, 'Persistent event history must be visible');
    await a.reload(url);
    await a.click('open-applications');
    await a.wait(`document.querySelectorAll('#application-list button').length === 1`, 'persisted list after reload');
    await a.evaluate(`document.querySelector('#application-list button').click()`);
    await a.wait(`document.getElementById('application-receipt').textContent === ${JSON.stringify(receipt)}`, 'receipt survives browser reload');
    console.log('PASS lost confirm HTTP response, one job, real worker receipt and browser reload');

    await b.click('open-applications');
    await b.wait(`!document.getElementById('applications').hidden && document.getElementById('application-account').options.length > 0`, 'Bob applications page');
    assert.equal(await b.evaluate(`document.querySelectorAll('#application-list button').length`), 0, 'Bob list must remain empty');
    const guessed = await b.evaluate(`fetch('/cabinet/api/applications/${first!.id}').then(async r => ({status:r.status, body:await r.text()}))`);
    assert.equal(guessed.status, 404, 'Guessed foreign detail must be unavailable');
    for (const secret of [updatedLetter, receipt]) assert.ok(!guessed.body.includes(secret), 'Foreign response must not disclose details');
    console.log('PASS second user empty UI and foreign detail 404');

    async function createAnother(vacancy: string, letter: string) {
      await a.click('application-detail-back');
      await a.fill('application-query', '');
      await a.submit('application-search-form');
      await a.wait(`Array.from(document.getElementById('application-vacancy').options).some(o => o.value === ${JSON.stringify(vacancy)})`, 'scenario vacancy available');
      await a.fill('application-vacancy', vacancy);
      await a.fill('application-letter', letter);
      await a.submit('application-draft-form');
      await a.wait(`document.getElementById('application-preview-letter').textContent === ${JSON.stringify(letter)}`, 'new scenario preview');
      const { rows: [row] } = await database.db.query<{ id: string }>('select id from job_applications where vacancy_id = $1', [vacancy]);
      await a.evaluate(`window.smokeApplicationId = ${JSON.stringify(row!.id)}`);
      return row!.id;
    }
    const cancelledId = await createAnother('demo-analyst', cancellationLetter);
    await a.click('application-confirm');
    await a.wait(`!document.getElementById('application-cancel').hidden`, 'queued cancellation available');
    await a.click('application-cancel');
    await a.wait(`document.getElementById('application-cancel').hidden && document.getElementById('application-confirm').hidden`, 'cancelled detail');
    assert.equal(await a.text('application-status'), 'Отменён', 'Cancelled status must be visible');
    assert.equal((await database.db.query('select status from job_applications where id = $1', [cancelledId])).rows[0].status, 'cancelled');
    assert.equal((await database.db.query('select 1 from fake_application_receipts where operation_id = $1', [cancelledId])).rowCount, 0);
    console.log('PASS queued UI cancellation before worker dispatch');

    const uncertainId = await createAnother('demo-lost-receipt', lostReceiptLetter);
    await a.click('application-confirm');
    await a.wait(`!document.getElementById('application-cancel').hidden`, 'lost-receipt queued');
    startWorker();
    await until('fake acceptance with unknown local outcome', async () => {
      const { rows: [row] } = await database.db.query<{ status: string }>('select status from job_applications where id = $1', [uncertainId]);
      return row?.status === 'unknown';
    });
    await stopWorker();
    await a.click('application-refresh');
    await a.wait(`document.getElementById('application-confirm').hidden && document.getElementById('application-cancel').hidden`, 'unknown has no retry or cancellation');
    assert.ok(!(await a.text('application-receipt')).includes('TEST-'), 'Unknown must not claim a receipt');
    const unknownText = await a.text('application-status');
    assert.equal(unknownText, 'Исход не подтверждён', 'Unknown outcome must not be represented as failure or submitted');
    assert.equal(await a.evaluate(`document.getElementById('application-uncertain').hidden`), false, 'Unknown outcome explanation must be visible');
    startWorker();
    await a.detailStatus('submitted');
    await a.wait(`document.getElementById('application-receipt').textContent.includes('TEST-')`, 'receipt restored by reconciliation');
    await stopWorker();
    assert.equal((await database.db.query("select count(*)::int n from application_attempts where application_id = $1 and stage = 'submit'", [uncertainId])).rows[0].n, 1);
    assert.equal((await database.db.query('select count(*)::int n from fake_application_receipts where operation_id = $1', [uncertainId])).rows[0].n, 1);
    assert.ok((await database.db.query("select 1 from application_events where application_id = $1 and code = 'reconciled'", [uncertainId])).rowCount);
    console.log('PASS lost fake receipt, unknown UI and worker restart reconciliation without resubmission');

    for (const browserContextId of browserContexts) {
      const cookies = await cdp.send('Storage.getCookies', { browserContextId });
      for (const cookie of cookies.cookies ?? []) if (cookie.name === 'cabinet_session') tokens.push(cookie.value);
    }
    assert.equal(tokens.length, 2, 'Both real session tokens must be included in log checks');
    assert.notEqual(tokens[0], tokens[1], 'Browser contexts must have different sessions');
    const logs = lines.join('') + workerLines.join('') + chromeLines.join('');
    for (const secret of [alice, bob, firstLetter, updatedLetter, cancellationLetter, lostReceiptLetter, campaignLetter, ...tokens,
      ...smtp.messages.map((m) => m.code)]) assert.ok(!logs.includes(secret), 'Captured logs disclose private smoke data');
    assert.doesNotMatch(logs, /cabinet_session=|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, 'Captured logs disclose a session token');
    assert.equal((await database.db.query('select count(*)::int n from application_jobs')).rows[0].n, 3);
    console.log('PASS captured HTTP/worker/browser logs contain no emails, letters, codes or session tokens');
    await b.fill('hh-letter', 'PRIVATE_LOGOUT_CAMPAIGN');
    await b.fill('hh-companies', 'PRIVATE_LOGOUT_COMPANY');
    await b.click('logout');
    assert.deepEqual(await b.evaluate(`['hh-companies','hh-vacancy-terms','hh-resume-url','hh-letter','hh-limit'].map(id => document.getElementById(id).value)`), ['', '', '', '', '5'], 'Logout clears private campaign input');
    assert.equal(await b.text('hh-campaign-status'), '');
    console.log('PASS logout clears local campaign inputs and status');
  } finally {
    await stopChild(worker);
    cdp?.close();
    await stopChild(chrome);
    if (rejectingProxy.listening) await new Promise<void>((resolve, reject) => rejectingProxy.close((error) => error ? reject(error) : resolve()));
    await app?.close();
    await smtp?.stop();
    await database.drop();
    if (profile) await rm(profile, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  // Assertion messages are deliberately generic: no browser/DB response bodies or credentials.
  console.error(`FAIL applications browser smoke: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown failure'}`);
  process.exitCode = 1;
});
