import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { generateKeyPair } from '@ia/shared';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allowEmail } from '../../core/src/auth/codes.js';
import { createSigner } from '../../core/src/auth/tokens.js';
import { parseCatalog, syncCatalog } from '../../core/src/catalog.js';
import { loadCoreConfig } from '../../core/src/config.js';
import { createCoreApp } from '../../core/src/http.js';
import { ingestEvents } from '../../core/src/events.js';
import { indexNextDocument, indexNextSemanticDocument, uploadDocument } from '../../core/src/documents.js';
import {
  EMBEDDING_DIMENSIONS,
  type EmbeddingProvider,
  type EmbeddingResult,
} from '../../core/src/embedding-provider.js';
import {
  claimEvidenceReviewV2,
  finishEvidenceReviewChunk,
  finishEvidenceReviewSynthesis,
  resetEvidenceReviewRateLimits,
} from '../../core/src/evidence-review-jobs.js';
import { closeMeeting, openMeeting } from '../../core/src/meetings.js';
import { recordReviewWorkerHeartbeat } from '../../core/src/review-worker-health.js';
import { APPLICATION_MODE_HEADER, DEMO_APPLICATION_MODE } from '../../core/src/applications/routes.js';
import { testDb } from '../../core/test/helpers/db.js';
import { FIXED_CODE, SECRET } from '../../core/test/helpers/app.js';
import { T0, utter } from '../../core/test/helpers/meetings.js';

const FRONTEND_DIR = fileURLToPath(new URL('../frontend/', import.meta.url));
const TSC_BIN = fileURLToPath(new URL('../../../node_modules/.bin/tsc', import.meta.url));

interface CdpPage {
  navigate(url: string): Promise<void>;
  addInitScript(source: string): Promise<void>;
  eval<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

async function launchChromePage(): Promise<CdpPage> {
  const profile = await mkdtemp(join(tmpdir(), 'ia-final02-product-chrome-'));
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
      // Wait for document readyState === complete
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

function makeFakeEmbeddingProvider(modelKey = 'text-embedding-3-small:256'): EmbeddingProvider {
  const embedVector = (text: string): number[] => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const lower = text.toLowerCase();
    // Deterministic concept axes so paraphrases match strongly while unrelated text stays orthogonal.
    if (/raft|консенсус|consensus|лидер|leader|кворум|quorum/.test(lower)) vec[0] = 1;
    if (/pgvector|эмбеддинг|embedding|вектор|семанти/.test(lower)) vec[1] = 1;
    if (/кулинар|рецепт|суп|борщ/.test(lower)) vec[2] = 1;
    if (vec.every((v) => v === 0)) vec[3] = 1;
    return vec;
  };
  return {
    enabled: true,
    route: 'loopback',
    model: 'text-embedding-3-small',
    dimensions: EMBEDDING_DIMENSIONS,
    modelKey,
    maxBatchSize: 16,
    budgetLimits: {
      maxRequestsPerDay: 1_000,
      maxTokensPerDay: 1_000_000,
      maxCostMicrosPerDay: 1_000_000,
      costMicrosPerMillionTokens: 20_000,
    },
    async embed(inputs: readonly string[]): Promise<EmbeddingResult> {
      return {
        model: 'text-embedding-3-small',
        modelKey,
        dimensions: EMBEDDING_DIMENSIONS,
        vectors: inputs.map(embedVector),
        totalTokens: inputs.reduce((sum, item) => sum + Math.max(1, Math.ceil(item.length / 4)), 0),
      };
    },
    close() { /* noop */ },
  };
}

async function compileDesktopFrontend(): Promise<{ dir: string; origin: string; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'ia-final02-desktop-fe-'));
  execFileSync(TSC_BIN, [
    '--project', join(FRONTEND_DIR, 'tsconfig.json'),
    '--outDir', dir,
  ], { stdio: 'pipe' });
  for (const asset of ['index.html', 'style.css', 'guide.css']) {
    await copyFile(join(FRONTEND_DIR, asset), join(dir, asset));
  }
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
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
  if (!addr || typeof addr === 'string') throw new Error('Desktop frontend fixture server failed to bind');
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

describe('FINAL-02 Product UI & API Integration (Track 2B)', () => {
  let frontend: Awaited<ReturnType<typeof compileDesktopFrontend>>;

  beforeAll(async () => {
    frontend = await compileDesktopFrontend();
  }, 30_000);

  afterAll(async () => {
    await frontend?.close();
  });

  it('desktop UI: real model reconciliation, active vs next-meeting distinction, Nexara readiness/gap, separate latency metrics, honest materials, end-to-history, and stale sample clearing', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          const listeners = new Map();
          const state = {
            ops: [],
            watchChannel: null,
            activeMeeting: {
              meetingId: '11111111-1111-4111-8111-111111111111',
              title: 'Consented Practice',
              startedAtUnixMs: Date.now() - 30000,
              state: 'active',
              epoch: 1,
              contextRevision: 'rev-1',
              commandLease: 'lease-1',
              canContinue: true,
              speechModel: 'nexara-realtime',
              textModel: 'getapi-claude-sonnet-55',
              visionModel: 'getapi-vision-claude-sonnet-55',
            },
            models: {
              choices: { speech: 'nexara-realtime', text: null, vision: null },
              defaults: { speech: 'nexara-realtime', text: 'getapi-claude-sonnet-55', vision: 'getapi-vision-claude-sonnet-55' },
              unavailable: ['text'],
              reconciliationNotices: [
                { kind: 'text', previousKey: 'polza-disabled-model', fallbackKey: 'getapi-claude-sonnet-55', reason: 'disabled' }
              ],
              models: [
                { key: 'nexara-realtime', kind: 'speech', title: 'Nexara Realtime', provider: 'nexara', reasoning: 'off', enabled: true, features: ['realtime', 'fixed-delay-80ms'] },
                { key: 'getapi-claude-sonnet-55', kind: 'text', title: 'Claude Sonnet 5.5', provider: 'getapi', reasoning: 'off', enabled: true, features: ['streaming'], fallbacks: ['getapi-gpt-4o-mini'] },
                { key: 'getapi-gpt-4o-mini', kind: 'text', title: 'GPT-4o mini', provider: 'getapi', reasoning: 'off', enabled: true, features: ['streaming'] },
                { key: 'polza-disabled-model', kind: 'text', title: 'Polza Unverified', provider: 'polza', reasoning: 'off', enabled: false, features: ['streaming'] },
                { key: 'getapi-vision-claude-sonnet-55', kind: 'vision', title: 'Claude Vision', provider: 'getapi', reasoning: 'off', enabled: true, features: ['streaming', 'vision'] },
              ],
              latency: {
                models: {
                  'getapi-claude-sonnet-55': {
                    ttft: { lastMs: 410, p50Ms: 420, p95Ms: 680, sampleCount: 12, measuredAt: '2026-12-09T10:00:00.000Z', source: 'live-traffic', boundary: 'node-provider-dispatch-to-visible-content', mode: 'unknown', stale: false, status: 'available' },
                    apiRtt: { lastMs: 85, p50Ms: 90, p95Ms: 130, sampleCount: 35, measuredAt: '2026-12-09T10:00:00.000Z', source: 'transport-probe', boundary: 'node-https-models-list', mode: 'pool', stale: false, status: 'available' },
                  }
                },
                speech: { connection: 'Не проверено', firstWord: null, silenceToFinal: null },
                updatedAt: '2026-12-09T10:00:00.000Z',
              }
            },
            contexts: {
              context: { title: 'Consented Practice', revision: 'rev-1' },
              contexts: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Consented Practice', active: true }]
            },
            reviewResponse: { state: 'missing' },
          };
          window.__TEST_STATE__ = state;
          class Channel {
            constructor() { this.onmessage = () => {}; }
          }
          window.__TAURI__ = {
            core: {
              Channel,
              async invoke(cmd, args = {}) {
                if (cmd === 'privacy_state') return { status: 'verified', generation: 1, modeRevision: 1, fitTicket: 0 };
                if (cmd === 'input_state') return { clickThrough: false, clickThroughAvailable: false, modeShortcut: 'Ctrl+M', clickThroughShortcut: 'Ctrl+K', modeShortcutRegistered: false, clickThroughShortcutRegistered: false, hotkeyPrivacy: 'unsupported', reason: '', clickThroughReason: null };
                if (cmd === 'fit_focus_height' || cmd === 'cancel_focus_fit') return {};
                if (cmd !== 'operate') return {};
                state.ops.push({ op: args.op, args: args.args });
                switch (args.op) {
                  case 'request-code': return { sent: true };
                  case 'confirm-code': return { signedIn: true };
                  case 'sign-out': return { signedIn: false };
                  case 'active': return { meeting: state.activeMeeting, startCommandLease: 'start-lease' };
                  case 'contexts': return state.contexts;
                  case 'models': return JSON.parse(JSON.stringify(state.models));
                  case 'models-set': {
                    state.models.choices[args.args.kind] = args.args.key;
                    state.models.unavailable = [];
                    state.models.reconciliationNotices = [];
                    return JSON.parse(JSON.stringify(state.models));
                  }
                  case 'watch-start': {
                    state.watchChannel = args.partial;
                    queueMicrotask(() => {
                      args.partial.onmessage({ epoch: 1, seq: 1, kind: 'autoChanged', enabled: true });
                    });
                    return { watching: true };
                  }
                  case 'watch-stop': { state.watchChannel = null; return { watching: false }; }
                  case 'end': {
                    state.activeMeeting = null;
                    return { ended: true };
                  }
                  case 'history-detail': {
                    return {
                      meeting: { id: '11111111-1111-4111-8111-111111111111', title: 'Consented Practice', startedAt: '2026-12-09T10:00:00.000Z', endedAt: '2026-12-09T10:15:00.000Z', state: 'closed' },
                      events: [{ id: '33333333-3333-4333-8333-333333333333', at: Date.now() - 5000, type: 'utterance', lane: 'them', text: 'Как работает Raft?' }],
                      nextCursor: null,
                    };
                  }
                  case 'history-summary': return { state: 'missing' };
                  case 'history-review': return state.reviewResponse;
                  default: return {};
                }
              }
            },
            event: {
              async listen(name, handler) {
                listeners.set(name, handler);
                return () => listeners.delete(name);
              }
            }
          };
        })();
      `);

      await page.navigate(frontend.origin);

      // Sign in
      await page.eval(`(async () => {
        document.getElementById('email').value = 'alice@example.test';
        document.getElementById('email-form').requestSubmit();
        for (let i = 0; i < 40 && document.getElementById('code-form').hidden; i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('code').value = '123456';
        document.getElementById('code-form').requestSubmit();
        for (let i = 0; i < 60 && !document.getElementById('open-settings'); i++) await new Promise(r => setTimeout(r, 20));
      })()`);

      // Open Settings dialog -> check reconciliation notice, 80ms not treated as latency, disabled model disabled, active vs next-meeting distinction
      const settingsCheck = await page.eval<{
        reconcileText: string;
        speechLatencyText: string;
        nextMeetingWarningVisible: boolean;
        disabledOptionDisabled: boolean;
        textStatusBefore: string;
        textStatusAfter: string;
        activeMeetingModelUnchanged: string;
      }>(`(async () => {
        document.getElementById('open-settings').click();
        for (let i = 0; i < 60 && document.getElementById('text-model').options.length < 2; i++) await new Promise(r => setTimeout(r, 25));
        const reconcileText = document.getElementById('models-reconciliation-notice').textContent || '';
        const speechLatencyText = document.getElementById('speech-model-latency').textContent || '';
        const nextMeetingWarningVisible = !document.getElementById('models-next-meeting-warning').hidden;
        const textSelect = document.getElementById('text-model');
        const disabledOpt = [...textSelect.options].find(o => o.value === 'polza-disabled-model');
        const textStatusBefore = document.getElementById('text-model-status').textContent || '';
        textSelect.value = 'getapi-gpt-4o-mini';
        textSelect.dispatchEvent(new Event('change'));
        document.getElementById('save-text-model').click();
        for (let i = 0; i < 60 && !document.getElementById('text-model-status').textContent.includes('Со следующей встречи'); i++) {
          await new Promise(r => setTimeout(r, 25));
        }
        const textStatusAfter = document.getElementById('text-model-status').textContent || '';
        document.getElementById('focus-settings').close();
        return {
          reconcileText,
          speechLatencyText,
          nextMeetingWarningVisible,
          disabledOptionDisabled: Boolean(disabledOpt && disabledOpt.disabled),
          textStatusBefore,
          textStatusAfter,
          activeMeetingModelUnchanged: window.__TEST_STATE__.activeMeeting.textModel,
        };
      })()`);

      expect(settingsCheck.reconcileText).toContain('polza-disabled-model');
      expect(settingsCheck.reconcileText).toContain('Claude Sonnet 5.5');
      expect(settingsCheck.speechLatencyText).toContain('фиксированная задержка модели 80 мс (конфигурация, не замер)');
      expect(settingsCheck.speechLatencyText).toContain('Первое слово: Нет замеров');
      expect(settingsCheck.speechLatencyText).toContain('Сигнал тишины → финал: Нет замеров');
      expect(settingsCheck.nextMeetingWarningVisible).toBe(true);
      expect(settingsCheck.disabledOptionDisabled).toBe(true);
      expect(settingsCheck.textStatusBefore).toContain('Сейчас: Claude Sonnet 5.5');
      expect(settingsCheck.textStatusAfter).toContain('Сейчас: Claude Sonnet 5.5');
      expect(settingsCheck.textStatusAfter).toContain('Со следующей встречи: GPT-4o mini');
      expect(settingsCheck.activeMeetingModelUnchanged).toBe('getapi-claude-sonnet-55');

      // Drive live Nexara STT status (connecting != ready, then connected + gap bytes + WS RTT),
      // speechRecognition, answerRoute (fallback + reason), empty delta vs visible delta, and turnMaterials!
      const liveCheck = await page.eval<{
        connectingText: string;
        connectedText: string;
        emptyDeltaQ2A: string;
        visibleDeltaStatus: string;
        materialsText: string;
      }>(`(async () => {
        const ch = window.__TEST_STATE__.watchChannel;
        ch.onmessage({ epoch: 1, seq: 2, kind: 'speechStatus', lane: 'them', speechStatus: 'connecting' });
        const connectingText = document.getElementById('meeting-model-status').textContent || '';

        ch.onmessage({ epoch: 1, seq: 3, kind: 'speechStatus', lane: 'them', speechStatus: 'connected', apiRttMs: 42, lostAudioBytes: 640 });
        const connectedText = document.getElementById('meeting-model-status').textContent || '';

        ch.onmessage({ epoch: 1, seq: 4, kind: 'speechRecognition', lane: 'them', recognitionMetric: 'firstWord', recognitionMs: 310 });
        ch.onmessage({ epoch: 1, seq: 5, kind: 'utterance', lane: 'them', questionId: 'q-1', questionText: 'Как работает Raft?' });
        ch.onmessage({ epoch: 1, seq: 6, kind: 'turnStarted', turnId: 't-1', requestKind: 'auto', sourceQuestionId: 'q-1', questionText: 'Как работает Raft?' });
        ch.onmessage({ epoch: 1, seq: 7, kind: 'answerRoute', turnId: 't-1', model: 'getapi-gpt-4o-mini', fallbackIndex: 1, fallbackReason: 'deadline', ttftMs: 520 });
        ch.onmessage({ epoch: 1, seq: 8, kind: 'answerDelta', turnId: 't-1', section: 'short', partIndex: 0, textDelta: '   ' });
        const emptyDeltaQ2A = document.getElementById('live-latency-summary').textContent || '';

        await new Promise(r => setTimeout(r, 15));
        ch.onmessage({ epoch: 1, seq: 9, kind: 'answerDelta', turnId: 't-1', section: 'short', partIndex: 1, textDelta: 'Raft выбирает лидера кворумом.' });
        ch.onmessage({ epoch: 1, seq: 10, kind: 'turnMaterials', turnId: 't-1', materialsStatus: 'included', materials: [
          { documentId: 'doc-1', documentName: 'architecture.md', documentVersion: 'v2', fragmentId: '0', label: 'architecture.md' }
        ] });
        ch.onmessage({ epoch: 1, seq: 11, kind: 'turnEnded', turnId: 't-1', outcome: 'done', model: 'getapi-gpt-4o-mini', fallbackIndex: 1, fallbackReason: 'deadline', ttftMs: 520, charactersPerSecond: 64 });

        return {
          connectingText,
          connectedText,
          emptyDeltaQ2A,
          visibleDeltaStatus: document.getElementById('meeting-model-status').textContent || '',
          materialsText: document.getElementById('answer-materials').textContent || '',
        };
      })()`);

      expect(liveCheck.connectingText).toContain('Системный звук: Подключение');
      expect(liveCheck.connectingText).not.toContain('Готово');
      expect(liveCheck.connectedText).toContain('Системный звук: Готово');
      expect(liveCheck.connectedText).toContain('потеряно 640 байт');
      expect(liveCheck.connectedText).toContain('WebSocket RTT 42 мс');
      // Whitespace-only delta must NOT be treated as visible answer!
      expect(liveCheck.emptyDeltaQ2A).toContain('Вопрос → первый ответ: нет данных');
      expect(liveCheck.visibleDeltaStatus).toContain('первое слово 310 мс (engine-only)');
      expect(liveCheck.visibleDeltaStatus).toContain('Клиент→Node RTT');
      expect(liveCheck.visibleDeltaStatus).toContain('Ответ: GPT-4o mini · резерв №2');
      expect(liveCheck.visibleDeltaStatus).toContain('Причина резерва: истёк срок ожидания');
      expect(liveCheck.visibleDeltaStatus).toContain('TTFT 520 мс');
      expect(liveCheck.visibleDeltaStatus).toContain('Вопрос → первый ответ');
      expect(liveCheck.visibleDeltaStatus).toContain('64 символов/с');
      expect(liveCheck.materialsText).toContain('Передано модели (фрагменты отправлены в запрос; это не подтверждает цитирование в ответе)');
      expect(liveCheck.materialsText).toContain('architecture.md · версия v2 · фрагмент 0');

      // End meeting -> navigates automatically to History detail AND clears stale live telemetry!
      const afterEnd = await page.eval<{
        view: string;
        historyTitle: string;
        latencyAfterBackToFocus: string;
      }>(`(async () => {
        document.getElementById('end-meeting').click();
        for (let i = 0; i < 60 && document.getElementById('surface').dataset.view !== 'history'; i++) {
          await new Promise(r => setTimeout(r, 25));
        }
        const view = document.getElementById('surface').dataset.view;
        const historyTitle = document.getElementById('history-title').textContent || '';
        document.getElementById('focus-tab').click();
        for (let i = 0; i < 40 && !document.getElementById('live-latency-summary'); i++) await new Promise(r => setTimeout(r, 20));
        return {
          view,
          historyTitle,
          latencyAfterBackToFocus: document.getElementById('live-latency-summary').textContent || '',
        };
      })()`);

      expect(afterEnd.view).toBe('history');
      expect(afterEnd.historyTitle).toBe('Consented Practice');
      expect(afterEnd.latencyAfterBackToFocus).toContain('Вопрос → первый ответ: нет данных');
      expect(afterEnd.latencyAfterBackToFocus).toContain('Последний TTFT: нет данных');
    } finally {
      await page.close();
    }
  }, 45_000);

  it('desktop UI: review v2 progress, offline/worker_unavailable, partial + continue, failed + retry, legacy v1 badge, off-first-page source navigation, XSS-safe rendering, and polling stops on logout', async () => {
    const page = await launchChromePage();
    try {
      await page.addInitScript(`
        (() => {
          localStorage.setItem('replika.focus.guide.v2', JSON.stringify({ completed: true, dismissed: true }));
          const meetingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
          const lateEventId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
          const earlyEventId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
          const xssPayload = '<img src=x onerror="window.__XSS__=true">Проверка цитаты';
          const state = {
            reviewReads: 0,
            reviewRequests: [],
            queue: [
              { state: 'missing' },
            ],
          };
          window.__REVIEW_TEST__ = state;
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
                  case 'request-code': return { sent: true };
                  case 'confirm-code': return { signedIn: true };
                  case 'sign-out': return { signedIn: false };
                  case 'active': return { meeting: null, startCommandLease: 'lease-start' };
                  case 'contexts': return { context: { title: 'Test', revision: 'r1' }, contexts: [] };
                  case 'history': return {
                    meetings: [{ id: meetingId, title: 'Long Interview', startedAt: '2026-12-09T09:00:00.000Z', endedAt: '2026-12-09T10:00:00.000Z', state: 'closed' }],
                    nextCursor: null,
                  };
                  case 'history-detail': return {
                    meeting: { id: meetingId, title: 'Long Interview', startedAt: '2026-12-09T09:00:00.000Z', endedAt: '2026-12-09T10:00:00.000Z', state: 'closed' },
                    events: [{ id: earlyEventId, at: Date.now() - 60000, type: 'utterance', lane: 'them', text: 'Первый вопрос начала встречи' }],
                    nextCursor: 'cursor-page-2',
                  };
                  case 'history-summary': return { state: 'missing' };
                  case 'history-review': {
                    state.reviewReads++;
                    return state.queue.length > 1 ? state.queue.shift() : state.queue[0];
                  }
                  case 'history-review-request': {
                    state.reviewRequests.push(args.args);
                    return state.queue.length > 1 ? state.queue.shift() : state.queue[0];
                  }
                  case 'history-event': {
                    if (args.args.eventId === lateEventId) {
                      return { event: { id: lateEventId, meetingId, at: Date.now() - 1000, type: 'utterance', lane: 'me', text: 'Финальный вывод: ' + xssPayload } };
                    }
                    return { event: { id: earlyEventId, meetingId, at: Date.now() - 60000, type: 'utterance', lane: 'them', text: 'Первый вопрос начала встречи' } };
                  }
                  default: return {};
                }
              }
            },
            event: { async listen() { return () => {}; } }
          };
        })();
      `);

      await page.navigate(frontend.origin);

      const flow = await page.eval<{
        offlineStatus: string;
        pendingStatus: string;
        pendingProgress: string;
        partialStatus: string;
        continueVisible: boolean;
        continueArgs: unknown;
        readyStatus: string;
        hasSections: boolean;
        xssExecuted: boolean;
        injectedImages: number;
        sourceText: string;
        failedActionLabel: string;
        outdatedActionLabel: string;
        legacyV1Status: string;
        readsAtSignOut: number;
        readsAfterWait: number;
      }>(`(async () => {
        const meetingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const lateEventId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
        const earlyEventId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        const xssPayload = '<img src=x onerror="window.__XSS__=true">Проверка цитаты';

        // Login
        document.getElementById('email').value = 'alice@example.test';
        document.getElementById('email-form').requestSubmit();
        for (let i = 0; i < 40 && document.getElementById('code-form').hidden; i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('code').value = '123456';
        document.getElementById('code-form').requestSubmit();
        for (let i = 0; i < 60 && document.getElementById('navigation').hidden; i++) await new Promise(r => setTimeout(r, 20));

        // Open History -> meeting detail
        document.getElementById('history-tab').click();
        for (let i = 0; i < 60 && document.querySelectorAll('#history-items button').length === 0; i++) await new Promise(r => setTimeout(r, 20));
        document.querySelector('#history-items button').click();
        for (let i = 0; i < 60 && document.getElementById('review-action').hidden; i++) await new Promise(r => setTimeout(r, 20));

        // 1. Offline / worker_unavailable
        window.__REVIEW_TEST__.queue = [{ state: 'worker_unavailable' }];
        document.getElementById('review-action').click();
        for (let i = 0; i < 40 && !document.getElementById('review-status').textContent.includes('не в сети'); i++) await new Promise(r => setTimeout(r, 20));
        const offlineStatus = document.getElementById('review-status').textContent || '';

        // 2. Pending v2 with chunk/event progress -> then partial on manual check
        window.__REVIEW_TEST__.queue = [
          {
            state: 'pending', reviewVersion: 2, processingStage: 'chunking', workerOnline: true, modelReady: true, modelStatus: 'verified',
            progress: { totalEligibleEvents: 260, excludedEvents: 4, coveredEvents: 100, coveredSegments: 100, totalSegments: 260, plannedChunks: 3, completedChunks: 1, maxChunksBudget: 2 },
          },
          {
            state: 'partial', meetingId, reviewVersion: 2, legacy: false, canContinue: true,
            coverage: { totalEligibleEvents: 260, excludedEvents: 4, coveredEvents: 200, coveredSegments: 200, totalSegments: 260, plannedChunks: 3, completedChunks: 2, maxChunksBudget: 2, complete: false, partial: true, deliveryConfirmed: false, reviewVersion: 2, legacy: false, storedEventsAtLeast: 260, includedEvents: 200, truncated: true },
            items: [{ kind: 'topic', text: 'Ранний блок', evidence: [{ eventId: earlyEventId, quote: 'Первый вопрос начала встречи' }] }],
            questionCoverage: [], observedGaps: [], practiceTopics: [],
          },
        ];
        document.getElementById('review-action').click();
        for (let i = 0; i < 40 && !document.getElementById('review-progress').textContent.includes('1/3'); i++) await new Promise(r => setTimeout(r, 20));
        const pendingStatus = document.getElementById('review-status').textContent || '';
        const pendingProgress = document.getElementById('review-progress').textContent || '';

        // Click "Проверить готовность разбора" to receive partial
        document.getElementById('review-action').click();
        for (let i = 0; i < 40 && document.getElementById('review-continue').hidden; i++) await new Promise(r => setTimeout(r, 20));
        const partialStatus = document.getElementById('review-status').textContent || '';
        const continueVisible = !document.getElementById('review-continue').hidden;

        // 3. Click Continue -> ready v2 with early + late off-first-page quote + XSS payload
        window.__REVIEW_TEST__.queue = [
          {
            state: 'ready', meetingId, reviewVersion: 2, legacy: false, canContinue: false,
            coverage: { totalEligibleEvents: 260, excludedEvents: 4, coveredEvents: 260, coveredSegments: 260, totalSegments: 260, plannedChunks: 3, completedChunks: 3, maxChunksBudget: 3, complete: true, partial: false, deliveryConfirmed: false, reviewVersion: 2, legacy: false, storedEventsAtLeast: 260, includedEvents: 260, truncated: false },
            items: [{ kind: 'observation', text: 'Итог: ' + xssPayload, evidence: [{ eventId: lateEventId, quote: xssPayload }] }],
            questionCoverage: [{ question: 'Стартовый вопрос', status: 'answered', summary: 'Краткий ответ дан', evidence: [{ eventId: earlyEventId, quote: 'Первый вопрос начала встречи' }] }],
            observedGaps: [{ topic: 'Отказоустойчивость', gap: 'Не разобраны сплит-брейн сценарии', evidence: [{ eventId: lateEventId, quote: xssPayload }] }],
            practiceTopics: [{ topic: 'Консенсус', priority: 'high', recommendation: 'Потренировать разбор выборов лидера', evidence: [{ eventId: earlyEventId, quote: 'Первый вопрос начала встречи' }] }],
          },
        ];
        document.getElementById('review-continue').click();
        for (let i = 0; i < 40 && !document.getElementById('review-status').textContent.includes('Полный разбор v2'); i++) await new Promise(r => setTimeout(r, 20));
        const readyStatus = document.getElementById('review-status').textContent || '';
        const continueArgs = window.__REVIEW_TEST__.reviewRequests.at(-1);
        const hasSections = document.querySelectorAll('#review-sections .review-subsection').length === 3;
        const injectedImages = document.querySelectorAll('#history-review img').length;

        // Click late off-first-page quote -> loads exact event via history-event!
        document.querySelector('#review-items button').click();
        for (let i = 0; i < 40 && !document.getElementById('review-source-text').textContent; i++) await new Promise(r => setTimeout(r, 20));
        const sourceText = document.getElementById('review-source-text').textContent || '';
        document.getElementById('review-source-back').click();

        // 3b. Verify failed -> retry, outdated -> re-request, and legacy v1 badge rendering
        window.__REVIEW_TEST__.queue = [{
          state: 'failed', reviewVersion: 2, processingStage: 'failed', failureCode: 'model_timeout',
          progress: { totalEligibleEvents: 260, excludedEvents: 0, coveredEvents: 100, coveredSegments: 100, totalSegments: 260, plannedChunks: 3, completedChunks: 1, maxChunksBudget: 3 },
        }];
        document.getElementById('refresh-history').click();
        for (let i = 0; i < 40 && !document.getElementById('review-progress').textContent.includes('model_timeout'); i++) await new Promise(r => setTimeout(r, 20));
        const failedActionLabel = document.getElementById('review-action').textContent || '';

        window.__REVIEW_TEST__.queue = [{ state: 'outdated' }];
        document.getElementById('refresh-history').click();
        for (let i = 0; i < 40 && !document.getElementById('review-status').textContent.includes('изменились'); i++) await new Promise(r => setTimeout(r, 20));
        const outdatedActionLabel = document.getElementById('review-action').textContent || '';

        window.__REVIEW_TEST__.queue = [{
          state: 'ready', meetingId, reviewVersion: 1, legacy: true,
          coverage: { includedEvents: 100, storedEventsAtLeast: 260, truncated: true, legacy: true, partial: true },
          items: [{ kind: 'topic', text: 'Legacy v1 item', evidence: [{ eventId: earlyEventId, quote: 'Первый вопрос начала встречи' }] }],
        }];
        document.getElementById('refresh-history').click();
        for (let i = 0; i < 40 && !document.getElementById('review-status').textContent.includes('v1'); i++) await new Promise(r => setTimeout(r, 20));
        const legacyV1Status = document.getElementById('review-status').textContent || '';

        // 4. Put review back into pending, then sign out -> verify polling stops immediately!
        window.__REVIEW_TEST__.queue = [{
          state: 'pending', reviewVersion: 2, processingStage: 'queued', workerOnline: true, modelReady: true, modelStatus: 'verified',
          progress: { totalEligibleEvents: 260, excludedEvents: 0, coveredEvents: 0, coveredSegments: 0, totalSegments: 260, plannedChunks: 3, completedChunks: 0, maxChunksBudget: 3 },
        }];
        document.getElementById('refresh-history').click();
        for (let i = 0; i < 40 && !document.getElementById('review-status').textContent.includes('В очереди'); i++) await new Promise(r => setTimeout(r, 20));

        // Switch to Focus and sign out
        document.getElementById('focus-tab').click();
        for (let i = 0; i < 40 && !document.getElementById('open-settings'); i++) await new Promise(r => setTimeout(r, 20));
        document.getElementById('open-settings').click();
        document.getElementById('sign-out').click();
        for (let i = 0; i < 40 && document.getElementById('surface').dataset.view !== 'login'; i++) await new Promise(r => setTimeout(r, 20));
        const readsAtSignOut = window.__REVIEW_TEST__.reviewReads;
        await new Promise(r => setTimeout(r, 2800));
        const readsAfterWait = window.__REVIEW_TEST__.reviewReads;

        return {
          offlineStatus, pendingStatus, pendingProgress, partialStatus, continueVisible,
          continueArgs, readyStatus, hasSections, xssExecuted: Boolean(window.__XSS__),
          injectedImages, sourceText, failedActionLabel, outdatedActionLabel, legacyV1Status,
          readsAtSignOut, readsAfterWait,
        };
      })()`);

      expect(flow.offlineStatus).toContain('не в сети');
      expect(flow.pendingStatus).toContain('Анализ фрагментов встречи');
      expect(flow.pendingProgress).toContain('Чанки: 1/3');
      expect(flow.pendingProgress).toContain('События: 100/260');
      expect(flow.partialStatus).toContain('Частичный разбор v2');
      expect(flow.continueVisible).toBe(true);
      expect(flow.continueArgs).toMatchObject({ continuePartial: true });
      expect(flow.readyStatus).toContain('Полный разбор v2 готов');
      expect(flow.readyStatus).toContain('События: 260/260');
      expect(flow.hasSections).toBe(true);
      expect(flow.xssExecuted).toBe(false);
      expect(flow.injectedImages).toBe(0);
      expect(flow.sourceText).toContain('Финальный вывод:');
      expect(flow.sourceText).toContain('Проверка цитаты');
      expect(flow.failedActionLabel).toContain('Повторить');
      expect(flow.outdatedActionLabel).toContain('Обновить');
      expect(flow.legacyV1Status).toContain('Устаревший частичный разбор (v1)');
      expect(flow.readsAfterWait).toBe(flow.readsAtSignOut);
    } finally {
      await page.close();
    }
  }, 45_000);

  it('core API + cabinet browser: semantic RAG consent/reindex/search modes, review v2 worker health/partial/continue, model reconciliation, and HH demo isolation', async () => {
    resetEvidenceReviewRateLimits();
    const fakeEmbeddings = makeFakeEmbeddingProvider();
    const workerSecret = 'final02-product-review-worker';
    const { db, drop } = await testDb();
    await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8')));
    const filesDir = await mkdtemp(join(tmpdir(), 'ia-final02-files-'));
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const devConfig = {
      ...loadCoreConfig({ NODE_ENV: 'development' }),
      nodeSecret: SECRET,
      reviewWorkerSecret: workerSecret,
      devFixedCode: FIXED_CODE,
      filesDir,
    };
    const app = createCoreApp({
      db,
      signer,
      mailer: { sendCode: async () => undefined },
      config: devConfig,
      log: pino({ level: 'silent' }),
      embeddingProvider: fakeEmbeddings,
    });
    const devUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const prodConfig = {
      ...loadCoreConfig({ NODE_ENV: 'production' }),
      nodeSecret: SECRET,
      reviewWorkerSecret: workerSecret,
      devFixedCode: FIXED_CODE,
      filesDir,
    };
    const prodApp = createCoreApp({
      db,
      signer,
      mailer: { sendCode: async () => undefined },
      config: prodConfig,
      log: pino({ level: 'silent' }),
      embeddingProvider: fakeEmbeddings,
    });
    const csrf = { 'x-cabinet-request': '1' };
    try {
      const email = 'product-owner@example.test';
      const otherEmail = 'product-other@example.test';
      await allowEmail(db, email);
      await allowEmail(db, otherEmail);

      // Login both users (cabinet cookie + bearer token for owner)
      const loginCabinet = async (addr: string) => {
        await app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email: addr } });
        const resp = await app.inject({ method: 'POST', url: '/cabinet/api/auth/confirm', headers: csrf, payload: { email: addr, code: FIXED_CODE } });
        expect(resp.statusCode).toBe(200);
        return {
          userId: resp.json().user.id as string,
          cookie: String(resp.headers['set-cookie']).split(';')[0]!,
        };
      };
      const owner = await loginCabinet(email);
      const other = await loginCabinet(otherEmail);
      await app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email } });
      const bearerResp = await app.inject({
        method: 'POST', url: '/internal/auth/confirm', headers: { 'x-node-secret': SECRET }, payload: { email, code: FIXED_CODE },
      });
      const bearer = bearerResp.json<{ token: string }>().token;

      // 1. Model reconciliation notice via real syncCatalog() on both cabinet /settings and desktop /desktop/v1/models
      const devCatalog = parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8'));
      const saveResp = await app.inject({
        method: 'PUT',
        url: '/desktop/v1/models',
        headers: { authorization: `Bearer ${bearer}` },
        payload: { kind: 'text', key: 'fake-backup' },
      });
      expect(saveResp.statusCode).toBe(200);
      const syncResult = await syncCatalog(db, {
        ...devCatalog,
        models: devCatalog.models.map((model) => ({
          ...model,
          key: model.key === 'fake-backup' ? 'fake-backup-v2' : model.key,
          fallbacks: model.fallbacks?.map((key) => (key === 'fake-backup' ? 'fake-backup-v2' : key)),
        })),
      });
      expect(syncResult.reconciled).toEqual([
        {
          userId: owner.userId,
          kind: 'text',
          previousModel: 'fake-backup',
          reconciledTo: 'fake-smart',
          reason: 'disabled_or_removed',
        },
      ]);
      const desktopModels = (await app.inject({
        url: '/desktop/v1/models', headers: { authorization: `Bearer ${bearer}` },
      })).json();
      expect(desktopModels.choices.text).toBeNull();
      expect(desktopModels.unavailable).toEqual(['text']);
      expect(desktopModels.reconciliationNotices).toEqual([
        { kind: 'text', previousKey: 'fake-backup', fallbackKey: 'fake-smart', reason: 'disabled' },
      ]);
      const cabinetSettings = (await app.inject({
        url: '/cabinet/api/settings', headers: { cookie: owner.cookie },
      })).json();
      expect(cabinetSettings.choices.text).toBeNull();
      expect(cabinetSettings.unavailable).toEqual(['text']);
      expect(cabinetSettings.reconciliationNotices).toEqual([
        { kind: 'text', previousKey: 'fake-backup', fallbackKey: 'fake-smart', reason: 'disabled' },
      ]);
      // Saving a new enabled choice clears the reconciliation notice in both Desktop and Cabinet.
      expect((await app.inject({
        method: 'PUT',
        url: '/desktop/v1/models',
        headers: { authorization: `Bearer ${bearer}` },
        payload: { kind: 'text', key: 'fake-smart' },
      })).statusCode).toBe(200);
      expect((await app.inject({
        url: '/desktop/v1/models', headers: { authorization: `Bearer ${bearer}` },
      })).json().reconciliationNotices).toBeUndefined();
      expect((await app.inject({
        url: '/cabinet/api/settings', headers: { cookie: owner.cookie },
      })).json().reconciliationNotices).toBeUndefined();
      await syncCatalog(db, devCatalog);

      // 2. Semantic RAG opt-in / reindex / search mode / revoke + CSRF + strict schema + zero vector leakage
      const doc = await uploadDocument(db, owner.userId, {
        name: 'consensus.md',
        format: 'md',
        bytes: Buffer.from('Протокол Raft обеспечивает консенсус и выбор лидера через кворум узлов.'),
      });
      await indexNextDocument(db, new AbortController().signal);

      // Without consent, search MUST honestly report lexical mode and documents list shows separate states
      const docsBefore = (await app.inject({ url: '/cabinet/api/documents', headers: { cookie: owner.cookie } })).json();
      expect(docsBefore.semantic).toMatchObject({ enabled: false, providerEnabled: true, modelKey: fakeEmbeddings.modelKey });
      expect(docsBefore.documents[0]).toMatchObject({ id: doc.id, state: 'ready', semanticState: 'not_requested' });
      expect(JSON.stringify(docsBefore)).not.toContain('embedding":[');

      const lexicalSearch = (await app.inject({
        method: 'POST', url: '/cabinet/api/documents/search',
        headers: { cookie: owner.cookie, ...csrf },
        payload: { query: 'quorum leader election' },
      })).json();
      expect(lexicalSearch.mode).toBe('lexical');

      // CSRF protection & strict schema on semantic settings
      expect((await app.inject({
        method: 'POST', url: '/cabinet/api/documents/semantic-settings',
        headers: { cookie: owner.cookie },
        payload: { enabled: true },
      })).statusCode).toBe(403);
      expect((await app.inject({
        method: 'POST', url: '/cabinet/api/documents/semantic-settings',
        headers: { cookie: owner.cookie, ...csrf },
        payload: { enabled: true, providerUrl: 'https://evil.example' },
      })).statusCode).toBe(400);

      // Enable consent with enqueueExisting
      const enabledResp = await app.inject({
        method: 'POST', url: '/cabinet/api/documents/semantic-settings',
        headers: { cookie: owner.cookie, ...csrf },
        payload: { enabled: true, enqueueExisting: true },
      });
      expect(enabledResp.statusCode).toBe(200);
      expect(enabledResp.json()).toMatchObject({ enabled: true, queuedDocuments: 1, providerEnabled: true });

      // Run background semantic indexer
      expect(await indexNextSemanticDocument(db, fakeEmbeddings, new AbortController().signal)).toBe(true);

      const docsAfter = (await app.inject({ url: '/desktop/v1/documents', headers: { authorization: `Bearer ${bearer}` } })).json();
      expect(docsAfter.documents[0]).toMatchObject({ id: doc.id, state: 'ready', semanticState: 'ready', semanticModelKey: fakeEmbeddings.modelKey });

      // Paraphrase query now finds document in semantic/hybrid mode!
      const semanticSearch = (await app.inject({
        method: 'POST', url: '/cabinet/api/documents/search',
        headers: { cookie: owner.cookie, ...csrf },
        payload: { query: 'quorum leader election' },
      })).json();
      expect(['semantic', 'hybrid']).toContain(semanticSearch.mode);
      expect(semanticSearch.results).toEqual([expect.objectContaining({ documentId: doc.id, name: 'consensus.md' })]);

      // Cross-user reindex without consent returns 403; with consent returns 404 (owner isolation)
      expect((await app.inject({
        method: 'POST', url: `/cabinet/api/documents/${doc.id}/reindex`,
        headers: { cookie: other.cookie, ...csrf },
        payload: {},
      })).statusCode).toBe(403);
      await app.inject({
        method: 'POST', url: '/cabinet/api/documents/semantic-settings',
        headers: { cookie: other.cookie, ...csrf },
        payload: { enabled: true },
      });
      expect((await app.inject({
        method: 'POST', url: `/cabinet/api/documents/${doc.id}/reindex`,
        headers: { cookie: other.cookie, ...csrf },
        payload: {},
      })).statusCode).toBe(404);

      // Owner reindex queues doc again
      expect((await app.inject({
        method: 'POST', url: `/cabinet/api/documents/${doc.id}/reindex`,
        headers: { cookie: owner.cookie, ...csrf },
        payload: {},
      })).json()).toMatchObject({ queued: true, semanticState: 'pending' });

      // Revoke clears vectors and resets semanticState without deleting extracted text
      const revokeResp = (await app.inject({
        method: 'POST', url: '/cabinet/api/documents/semantic-settings',
        headers: { cookie: owner.cookie, ...csrf },
        payload: { enabled: false },
      })).json();
      expect(revokeResp).toMatchObject({ enabled: false, deletedVectors: 1 });
      const docsAfterRevoke = (await app.inject({ url: '/cabinet/api/documents', headers: { cookie: owner.cookie } })).json();
      expect(docsAfterRevoke.documents[0]).toMatchObject({ id: doc.id, state: 'ready', semanticState: 'not_requested' });

      // 3. Review v2: worker_unavailable when offline -> pending/ready/chunks when online
      const { meetingId } = await openMeeting(db, { userId: owner.userId, title: 'Review v2 Meeting', now: T0 });
      const events = [
        utter(meetingId, +T0 + 10, 'Начало встречи: обсуждаем архитектуру.'),
        utter(meetingId, +T0 + 20, 'Середина встречи: обсуждаем задержки.'),
        utter(meetingId, +T0 + 30, 'Конец встречи: подводим итоги.'),
      ];
      await ingestEvents(db, events, T0);
      await closeMeeting(db, meetingId, 'user', new Date(+T0 + 100));

      // No heartbeat -> explicit worker_unavailable (never silent start)
      expect((await app.inject({
        method: 'POST', url: `/desktop/v1/history/${meetingId}/review`,
        headers: { authorization: `Bearer ${bearer}` },
      })).json()).toMatchObject({ state: 'worker_unavailable' });

      // Register compatible v2 worker heartbeat
      await recordReviewWorkerHeartbeat(db, {
        workerId: 'worker-v2-test',
        protocolVersion: 2,
        modelStatus: 'verified',
      });

      const requested = (await app.inject({
        method: 'POST', url: `/cabinet/api/meetings/${meetingId}/review`,
        headers: { cookie: owner.cookie, ...csrf },
        payload: { maxChunksBudget: 1 },
      })).json();
      expect(requested).toMatchObject({
        state: 'pending',
        reviewVersion: 2,
        processingStage: 'queued',
        workerOnline: true,
        modelReady: true,
        progress: { totalEligibleEvents: 3, plannedChunks: 1, completedChunks: 0 },
      });

      // Claim & finish chunk + synthesis via v2 worker helpers
      const chunkJob = (await claimEvidenceReviewV2(db, { quietSeconds: 0 })).job;
      expect(chunkJob?.stage).toBe('chunk');
      if (chunkJob?.stage === 'chunk') {
        const output = {
          items: [{ kind: 'topic', text: 'Архитектура и итоги', evidence: [{ eventId: events[0]!.id, quote: 'обсуждаем архитектуру' }, { eventId: events[2]!.id, quote: 'подводим итоги' }] }],
          questionCoverage: [],
          observedGaps: [],
          practiceTopics: [{ topic: 'Задержки', priority: 'high', recommendation: 'Измерить TTFT', evidence: [{ eventId: events[1]!.id, quote: 'обсуждаем задержки' }] }],
        };
        expect((await finishEvidenceReviewChunk(db, {
          meetingId, closureId: chunkJob.closureId, inputRevision: chunkJob.inputRevision,
          ordinal: chunkJob.ordinal, token: chunkJob.token, outcome: 'completed', output,
        })).accepted).toBe(true);
        const synthJob = (await claimEvidenceReviewV2(db, { quietSeconds: 0 })).job;
        expect(synthJob?.stage).toBe('synthesis');
        if (synthJob?.stage === 'synthesis') {
          expect((await finishEvidenceReviewSynthesis(db, {
            meetingId, closureId: synthJob.closureId, inputRevision: synthJob.inputRevision,
            token: synthJob.token, outcome: 'completed', output,
          })).accepted).toBe(true);
        }
      }

      const readyReview = (await app.inject({
        url: `/desktop/v1/history/${meetingId}/review`,
        headers: { authorization: `Bearer ${bearer}` },
      })).json();
      expect(readyReview).toMatchObject({
        state: 'ready',
        reviewVersion: 2,
        coverage: { totalEligibleEvents: 3, coveredEvents: 3, plannedChunks: 1, completedChunks: 1, complete: true, deliveryConfirmed: false },
      });
      const chunksResp = (await app.inject({
        url: `/cabinet/api/meetings/${meetingId}/review/chunks?offset=0&limit=5`,
        headers: { cookie: owner.cookie },
      })).json();
      expect(chunksResp).toMatchObject({ meetingId, reviewVersion: 2, totalChunks: 1 });

      // 4. HH Demo Isolation: non-prod labels simulated + header; production rejects with 403 demo_disabled
      const demoDevResp = await app.inject({
        url: '/cabinet/api/applications/accounts',
        headers: { cookie: owner.cookie },
      });
      expect(demoDevResp.statusCode).toBe(200);
      expect(demoDevResp.headers[APPLICATION_MODE_HEADER]).toBe(DEMO_APPLICATION_MODE);
      expect(demoDevResp.json().simulated).toBe(true);

      const demoProdResp = await prodApp.inject({
        url: '/cabinet/api/applications/accounts',
        headers: { cookie: owner.cookie },
      });
      expect(demoProdResp.statusCode).toBe(403);
      expect(demoProdResp.json()).toMatchObject({ error: 'demo_disabled', simulated: true });

      // Verify cabinet browser UI: semantic RAG opt-in/revoke/search-mode + HH demo_disabled isolation
      const page = await launchChromePage();
      const prevDemoEnv = process.env.ENABLE_DEMO_APPLICATIONS;
      try {
        await app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email } });
        await page.navigate(`${devUrl}/cabinet/`);
        await page.eval(`(async () => {
          const confirm = await fetch('/cabinet/api/auth/confirm', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-cabinet-request': '1' },
            body: JSON.stringify({ email: ${JSON.stringify(email)}, code: ${JSON.stringify(FIXED_CODE)} }),
          });
          if (!confirm.ok) throw new Error('Cabinet confirm failed: ' + confirm.status);
        })()`);
        await page.navigate(`${devUrl}/cabinet/`);

        // Check Documents semantic UI in real browser
        const docsUi = await page.eval<{
          docText: string;
          semanticStatusBefore: string;
          searchModeText: string;
        }>(`(async () => {
          for (let i = 0; i < 400 && document.getElementById('history').hidden; i++) await new Promise(r => setTimeout(r, 25));
          document.getElementById('open-documents').click();
          for (let i = 0; i < 400 && (document.getElementById('documents').hidden || document.querySelectorAll('#document-list li').length === 0); i++) {
            if (document.getElementById('documents').hidden && i % 20 === 0) document.getElementById('open-documents').click();
            await new Promise(r => setTimeout(r, 25));
          }
          const docText = document.querySelector('#document-list li')?.textContent || '';
          const semanticStatusBefore = document.getElementById('semantic-status').textContent || '';
          document.getElementById('document-query').value = 'Raft';
          document.getElementById('search-form').requestSubmit();
          for (let i = 0; i < 400 && !document.getElementById('search-mode').textContent; i++) await new Promise(r => setTimeout(r, 25));
          return {
            docText,
            semanticStatusBefore,
            searchModeText: document.getElementById('search-mode').textContent || '',
          };
        })()`);
        expect(docsUi.docText).toContain('Извлечение: Готов к поиску');
        expect(docsUi.docText).toContain('Семантика: не запрошена');
        expect(docsUi.semanticStatusBefore).toContain('текстовый (лексический)');
        expect(docsUi.searchModeText).toContain('Режим поиска: только текстовый (лексический)');

        // Disable demo workbench via env and verify cabinet browser handles 403 demo_disabled cleanly
        process.env.ENABLE_DEMO_APPLICATIONS = 'false';
        const demoUi = await page.eval<{
          disabledVisible: boolean;
          demoHidden: boolean;
          openBtnHidden: boolean;
          disabledMessage: string;
          hhNotice: string;
        }>(`(async () => {
          document.getElementById('documents-back').click();
          for (let i = 0; i < 60 && document.getElementById('history').hidden; i++) await new Promise(r => setTimeout(r, 25));
          document.getElementById('open-applications').click();
          for (let i = 0; i < 40 && document.getElementById('applications').hidden; i++) await new Promise(r => setTimeout(r, 20));
          await new Promise(r => setTimeout(r, 30));
          document.getElementById('open-application-demo').click();
          for (let i = 0; i < 60 && document.getElementById('application-demo-disabled').hidden; i++) await new Promise(r => setTimeout(r, 25));
          return {
            disabledVisible: !document.getElementById('application-demo-disabled').hidden,
            demoHidden: document.getElementById('application-demo').hidden,
            openBtnHidden: document.getElementById('open-application-demo').hidden,
            disabledMessage: document.getElementById('application-demo-disabled').textContent || '',
            hhNotice: document.querySelector('.hh-setup').textContent || '',
          };
        })()`);
        expect(demoUi.disabledVisible).toBe(true);
        expect(demoUi.demoHidden).toBe(true);
        expect(demoUi.openBtnHidden).toBe(true);
        expect(demoUi.disabledMessage).toContain('отключ');
        expect(demoUi.hhNotice).toContain('официального API hh.ru и серверной синхронизации');
      } finally {
        if (prevDemoEnv === undefined) delete process.env.ENABLE_DEMO_APPLICATIONS;
        else process.env.ENABLE_DEMO_APPLICATIONS = prevDemoEnv;
        await page.close();
      }
    } finally {
      await prodApp.close();
      await app.close();
      await drop();
      await rm(filesDir, { recursive: true, force: true });
    }
  }, 45_000);
});
