import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { NativeClient, NativeRequestError, type NativeConnectionOptions, type NativeMeetingRef,
  type NativeSessionScope, type NativeSessionAnswer } from '../../../tools/testclient/src/native.js';
import { AudioTrack, isNativeAudioLoss } from '../../../tools/testclient/src/native-audio.js';
import { AccountApi, PublicError, loopback } from './http.js';

// Defined by the sidecar build; source-mode runs keep the normal local configuration.
declare const __REPLIKA_BETA_HOST__: string | undefined;
const packagedOrigin = typeof __REPLIKA_BETA_HOST__ === 'string'
  ? new URL(__REPLIKA_BETA_HOST__.includes('://') ? __REPLIKA_BETA_HOST__ : `https://${__REPLIKA_BETA_HOST__}`) : undefined;

type Args = Record<string, unknown>;
type Request = { id: string; op: string; args?: Args };
type Event = { id: string; event: 'chunk' | 'result' | 'error'; value: unknown };
type Pending = { stop: AbortController; generation: number };
type AudioChannel = 'microphone' | 'system';
const AUDIO_CHANNELS: readonly AudioChannel[] = ['microphone', 'system'];
const PCM_IPC_MAGIC = Buffer.from('RPKA', 'ascii');
const PCM_IPC_HEADER_LEN = 8;
const PCM_IPC_MAX_PAYLOAD = 6_400;
const PCM_QUEUE_MAX_FRAMES = 30; // 0.6 s at 20 ms per frame
const PCM_BATCH_TARGET_BYTES = 2_560; // 80 ms at 16 kHz mono S16LE (matches speech-nexara FRAME_BYTES)
const PCM_BATCH_MAX_WAIT_MS = 80;
const AUDIO_WRITE_TIMEOUT_MS = 1_500;
const AUDIO_RECONNECT_BASE_MS = 500;
const AUDIO_RECONNECT_MAX_MS = 10_000;
const AUDIO_STABLE_RESET_MS = 15_000;

/**
 * Connects to the local binary PCM IPC channel exposed by the Rust `audio::Host`
 * (Unix domain socket on Unix, named pipe on Windows) and routes 640-byte PCM
 * frames to currently authorized track streams.
 */
class NativeAudioPipe {
  private socket?: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly listeners = new Map<AudioChannel, (frame: Buffer) => void>();

  constructor(private readonly ipcPath: string | undefined) {}

  subscribe(track: AudioChannel, onFrame: (frame: Buffer) => void): () => void {
    this.listeners.set(track, onFrame);
    this.ensureConnected();
    return () => {
      if (this.listeners.get(track) === onFrame) this.listeners.delete(track);
      if (this.listeners.size === 0) this.disconnect();
    };
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.disconnect();
  }

  private ensureConnected(): void {
    if (this.closed || !this.ipcPath || this.socket || this.reconnectTimer || this.listeners.size === 0) return;
    const socket = createConnection(this.ipcPath);
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    const onDrop = (): void => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.buffer = Buffer.alloc(0);
      }
      socket.destroy();
      if (!this.closed && this.listeners.size > 0 && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          this.ensureConnected();
        }, 300);
      }
    };
    socket.once('error', onDrop);
    socket.once('close', onDrop);
  }

  private disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    this.buffer = Buffer.alloc(0);
    socket?.destroy();
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= PCM_IPC_HEADER_LEN) {
      const magicIdx = this.buffer.indexOf(PCM_IPC_MAGIC);
      if (magicIdx < 0) {
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 3));
        return;
      }
      if (magicIdx > 0) this.buffer = this.buffer.subarray(magicIdx);
      if (this.buffer.length < PCM_IPC_HEADER_LEN) return;
      const trackWire = this.buffer[4];
      const payloadLen = this.buffer.readUInt16LE(6);
      if (payloadLen === 0 || payloadLen > PCM_IPC_MAX_PAYLOAD || payloadLen % 2 !== 0) {
        this.buffer = this.buffer.subarray(4);
        continue;
      }
      const totalLen = PCM_IPC_HEADER_LEN + payloadLen;
      if (this.buffer.length < totalLen) return;
      const payload = Buffer.from(this.buffer.subarray(PCM_IPC_HEADER_LEN, totalLen));
      this.buffer = this.buffer.subarray(totalLen);
      const track: AudioChannel | undefined = trackWire === 1 ? 'microphone' : trackWire === 2 ? 'system' : undefined;
      if (track) this.listeners.get(track)?.(payload);
    }
  }
}
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const INPUT_MAX_BYTES = 8 * 1024 * 1024;
const ANSWER_REPLAY_MAX_CHARS = 256 * 1024;
const ANSWER_REPLAY_MAX_FRAMES = 4096;
const SESSION_TTL_MS = 10 * 86_400_000;
const BROWSER_LOGIN_TTL_SECONDS = 300;
type SavedSession = { email: string; token: string; expiresAt: number };
type Access = { mode: 'beta' | 'commercial'; policyVersion: string | null; consentRequired: boolean };
type BrowserLogin = { attemptId: string; codeVerifier: string; stop: AbortController;
  handoffId?: string; expiresAt: number; saving?: Promise<void> };

function resolveSessionPath(env: NodeJS.ProcessEnv): string | null {
  if (env.REPLIKA_DISABLE_SESSION_STORE === '1') return null;
  if (env.REPLIKA_SESSION_PATH?.trim()) return env.REPLIKA_SESSION_PATH.trim();
  if (env.VITEST || env.NODE_ENV === 'test') return null;
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(base, 'replika', 'session.json');
}
function channel(value: unknown): AudioChannel {
  if (value !== 'microphone' && value !== 'system') throw new PublicError('invalid', 'Выберите аудиоканал.');
  return value;
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > limit) {
    throw new PublicError('invalid', 'Проверьте заполненные поля.');
  }
  return value.trim();
}
function encodeHistoryId(value: unknown): string {
  const id = text(value, 200);
  if (id === '.' || id === '..') throw new PublicError('invalid', 'Проверьте заполненные поля.');
  return encodeURIComponent(id);
}
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new PublicError('invalid', 'Неверный номер версии.');
  return Number(value);
}
function scope(args: Args): NativeSessionScope {
  return { meetingId: text(args.meetingId, 200), expectedEpoch: positiveInteger(args.expectedEpoch), commandLease: text(args.commandLease, 8192) };
}
function screenshot(args: Args): { mime: string; image: Buffer; text: string; previewExpiresAtUnixMs: number } {
  const mime = args.mime;
  if (mime !== 'image/png' && mime !== 'image/jpeg') throw new PublicError('invalid', 'Поддерживаются PNG и JPEG.');
  const encoded = text(args.imageBase64, 4 * Math.ceil(IMAGE_MAX_BYTES / 3));
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new PublicError('invalid', 'Неверное изображение.');
  const image = Buffer.from(encoded, 'base64');
  if (!image.length || image.length > IMAGE_MAX_BYTES || image.toString('base64') !== encoded) throw new PublicError('invalid', 'Изображение превышает допустимый размер.');
  const now = Date.now();
  const previewExpiresAtUnixMs = args.previewExpiresAtUnixMs === undefined ? now + 60_000 : positiveInteger(args.previewExpiresAtUnixMs);
  if (previewExpiresAtUnixMs <= now || previewExpiresAtUnixMs > now + 120_000) throw new PublicError('expired', 'Предпросмотр устарел. Сделайте новый снимок.');
  return { mime, image, text: args.text === undefined || args.text === '' ? '' : text(args.text, 4000), previewExpiresAtUnixMs };
}
function page(args: Args, maximum: number): string {
  const query = new URLSearchParams();
  if (args.cursor !== undefined) query.set('cursor', text(args.cursor, 4096));
  if (args.limit !== undefined) {
    const limit = positiveInteger(args.limit);
    if (limit > maximum) throw new PublicError('invalid', 'Неверный размер страницы.');
    query.set('limit', String(limit));
  }
  return query.size ? '?' + query.toString() : '';
}
function publicFailure(error: unknown): { code: string; message: string } {
  if (error instanceof PublicError) return { code: error.code, message: error.message };
  if (error instanceof NativeRequestError) {
    if (error.status === 9 || error.status === 10 || error.status === 6) return { code: 'conflict', message: 'Состояние изменилось. Обновите встречу и повторите действие.' };
    if (error.status === 16) return { code: 'unauthorized', message: 'Сессия истекла. Войдите снова.' };
    if (error.status === 7) return { code: 'forbidden', message: 'Доступ закрыт.' };
    if (error.status === 8) return { code: 'limit', message: 'Достигнут лимит. Повторите позже.' };
    if (error.status === 3) return { code: 'invalid', message: 'Проверьте введённые данные.' };
    if (error.status === 12) return { code: 'unsupported', message: 'Сервер ещё не поддерживает безопасные встречи.' };
  }
  return { code: 'unavailable', message: 'Не удалось выполнить действие. Проверьте соединение с сервером.' };
}

export class DesktopRuntime {
  private client?: NativeClient;
  private signedIn = false;
  private generation = 0;
  private meetingGeneration = 0;
  private mediaScope?: string;
  private readonly audioGeneration = { microphone: 0, system: 0 };
  private transition = false;
  private starting = false;
  private modelWrite = false;
  private stopped = false;
  private readonly pending = new Map<string, Pending>();
  private question?: AbortController;
  private watch?: { stop: AbortController; task: Promise<void> };
  private readonly capture = new Map<AudioChannel, { stop: AbortController; task: Promise<boolean> }>();
  private readonly audioPipe: NativeAudioPipe;
  private readonly api: AccountApi;
  private readonly connection: NativeConnectionOptions;
  private readonly sessionPath: string | null;
  private browserLogin: BrowserLogin | null = null;

  constructor(private readonly emit: (event: Event) => void, env: NodeJS.ProcessEnv = process.env) {
    this.sessionPath = resolveSessionPath(env);
    this.audioPipe = new NativeAudioPipe(env.REPLIKA_AUDIO_IPC_PATH?.trim() || undefined);
    if (packagedOrigin) {
      if (packagedOrigin.protocol !== 'https:') throw new PublicError('configuration', 'Сервер требует HTTPS.');
      this.connection = { addr: `${packagedOrigin.hostname}:${packagedOrigin.port || '443'}`, secure: true };
      this.api = new AccountApi(packagedOrigin.origin);
      return;
    }
    const addr = env.IA_DESKTOP_NODE_ADDR ?? '127.0.0.1:50051';
    const rawHost = /^(\[[^\]]+\]|[^:]+):\d+$/.exec(addr)?.[1] ?? '';
    const tls = env.IA_DESKTOP_NODE_TLS;
    if (tls !== undefined && tls !== '0' && tls !== '1') throw new PublicError('configuration', 'Неверная настройка TLS.');
    this.connection = { addr, secure: tls === '1' || (tls !== '0' && !loopback(rawHost)), caFile: env.IA_DESKTOP_CA_FILE };
    this.api = new AccountApi(env.IA_DESKTOP_CORE_URL ?? 'http://127.0.0.1:8090', env.IA_DESKTOP_CA_FILE);
  }

  async handle(request: Request): Promise<void> {
    if (this.pending.has(request.id)) return;
    if (this.pending.size >= 32 && !['cancel', 'browser-login-cancel', 'sign-out', 'shutdown'].includes(request.op)) {
      this.emit({ id: request.id, event: 'error', value: { code: 'limit', message: 'Слишком много одновременных операций.' } });
      return;
    }
    const pending = { stop: new AbortController(), generation: this.generation };
    this.pending.set(request.id, pending);
    try {
      if (this.stopped) throw new PublicError('closed', 'Приложение закрывается.');
      const value = await this.run(request, pending);
      if (pending.stop.signal.aborted || pending.generation !== this.generation) throw new PublicError('cancelled', 'Операция отменена.');
      this.emit({ id: request.id, event: 'result', value });
    } catch (error) {
      this.emit({ id: request.id, event: 'error', value: publicFailure(
        pending.stop.signal.aborted || pending.generation !== this.generation ? new PublicError('cancelled', 'Операция отменена.') : error) });
    } finally { this.pending.delete(request.id); }
  }

  private async readSavedSession(): Promise<SavedSession | null> {
    if (!this.sessionPath) return null;
    try {
      const raw = JSON.parse(await readFile(this.sessionPath, 'utf8')) as Partial<SavedSession>;
      if (typeof raw.token !== 'string' || !raw.token || typeof raw.email !== 'string'
        || typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt) || raw.expiresAt <= Date.now()) {
        await this.clearSavedSession();
        return null;
      }
      return { email: raw.email, token: raw.token, expiresAt: raw.expiresAt };
    } catch { return null; }
  }

  private async saveSession(email: string, token: string, generation: number): Promise<void> {
    if (!this.sessionPath) return;
    const tmpPath = `${this.sessionPath}.${process.pid}.${generation}.tmp`;
    try {
      await mkdir(dirname(this.sessionPath), { recursive: true, mode: 0o700 });
      await chmod(dirname(this.sessionPath), 0o700).catch(() => {});
      const payload: SavedSession = { email, token, expiresAt: Date.now() + SESSION_TTL_MS };
      await writeFile(tmpPath, JSON.stringify(payload), { mode: 0o600 });
      await chmod(tmpPath, 0o600);
      if (!this.signedIn || this.stopped || generation !== this.generation) {
        await rm(tmpPath, { force: true }).catch(() => {});
        return;
      }
      await rename(tmpPath, this.sessionPath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
      /* Never block login if local disk is read-only. */
    }
  }

  private async clearSavedSession(): Promise<void> {
    if (!this.sessionPath) return;
    try { await rm(this.sessionPath, { force: true }); } catch { /* Ignore cleanup failure. */ }
  }

  private async accountAccess(client: NativeClient, signal: AbortSignal): Promise<Access & { legacy?: true }> {
    try {
      return await this.api.get('/desktop/v1/account/access', client.getAccessToken(), signal) as Access;
    } catch (error) {
      if (!(error instanceof PublicError) || error.code !== 'not_found') throw error;
      return { mode: 'beta', policyVersion: null, consentRequired: false, legacy: true };
    }
  }

  private async preflight(client: NativeClient, op: 'start' | 'resume' | 'authorize-capture', args: Args, pending: Pending): Promise<void> {
    if (args.permittedUse !== true || (args.version !== null && typeof args.version !== 'string')) {
      throw new PublicError('permission-required', 'Подтвердите разрешённое использование перед встречей.');
    }
    const signal = pending.stop.signal;
    const access = await this.accountAccess(client, signal);
    if (access.consentRequired || access.policyVersion !== args.version) {
      throw new PublicError('consent-required', 'Условия изменились. Откройте проверку ещё раз.');
    }
    if (access.legacy || op === 'authorize-capture') return;
    const response = await this.api.post('/desktop/v1/account/preflight', client.getAccessToken(), signal, {
      operation: op, opId: text(args.opId, 128), version: args.version,
      ...(op === 'start' && args.goalId !== undefined ? { goalId: text(args.goalId, 64) } : {}),
    }) as { ok?: unknown };
    if (response?.ok !== true) throw new PublicError('protocol', 'Не удалось сохранить подтверждение.');
  }

  private authenticate(): NativeClient {
    if (!this.client || !this.signedIn) throw new PublicError('unauthorized', 'Сначала войдите в аккаунт.');
    return this.client;
  }
  private check(pending: Pending): void {
    if (pending.stop.signal.aborted || pending.generation !== this.generation || this.stopped) throw new PublicError('cancelled', 'Операция отменена.');
  }
  private async stopMedia(): Promise<void> {
    ++this.meetingGeneration;
    this.mediaScope = undefined;
    this.question?.abort();
    await this.stopWatch();
    await this.stopCapture();
  }
  private async stopWatch(): Promise<void> {
    const watch = this.watch;
    watch?.stop.abort();
    await watch?.task.catch(() => undefined);
    if (this.watch === watch) this.watch = undefined;
  }
  private async stopCapture(track?: AudioChannel): Promise<void> {
    const tracks = track ? [track] : AUDIO_CHANNELS;
    const pending: Promise<unknown>[] = [];
    for (const item of tracks) {
      ++this.audioGeneration[item];
      const capture = this.capture.get(item);
      capture?.stop.abort();
      if (capture) pending.push(capture.task);
    }
    await Promise.allSettled(pending);
  }
  private async run(request: Request, pending: Pending): Promise<unknown> {
    const { op } = request;
    const args = request.args ?? {};
    if (op === 'cancel') {
      const id = text(args.requestId, 128);
      this.pending.get(id)?.stop.abort();
      return { cancelled: true };
    }
    if (op === 'sign-out' || op === 'shutdown') {
      const token = op === 'sign-out' && this.signedIn ? this.authenticate().getAccessToken() : null;
      const saving = this.browserLogin?.saving;
      ++this.generation;
      pending.generation = this.generation;
      for (const item of this.pending.values()) if (item !== pending) item.stop.abort();
      this.signedIn = false;
      this.browserLogin?.stop.abort();
      this.browserLogin = null;
      this.client?.close(); this.client = undefined;
      await this.stopMedia();
      if (op === 'sign-out') {
        await saving;
        await this.clearSavedSession();
        if (token) {
          try {
            await this.api.post('/desktop/v1/account/logout', token,
              AbortSignal.any([pending.stop.signal, AbortSignal.timeout(4_000)]));
          } catch (error) {
            const serverRevoked = error instanceof PublicError && ['unauthorized', 'forbidden'].includes(error.code);
            const legacy = error instanceof PublicError && error.code === 'not_found';
            if (!serverRevoked && !legacy) return { signedIn: false, serverRevoked: false };
          }
        }
      }
      if (op === 'shutdown') this.stopped = true;
      return { signedIn: false };
    }
    if (op === 'check-update') {
      const currentVersion = typeof args.currentVersion === 'string' ? args.currentVersion.trim() : '';
      try {
        const signal = AbortSignal.any([pending.stop.signal, AbortSignal.timeout(4_000)]);
        const payload = await this.api.getPublic('/api/public/desktop/latest', signal) as {
          version?: unknown; notes?: unknown;
        } | null;
        const latestVersion = typeof payload?.version === 'string' ? payload.version.trim() : '';
        const notes = typeof payload?.notes === 'string' ? payload.notes.trim() || null : null;
        const parse = (v: string): { major: number; minor: number; patch: number; pre: string | null } | null => {
          const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
          return match
            ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? null }
            : null;
        };
        const cur = parse(currentVersion);
        const lat = parse(latestVersion);
        const updateAvailable = Boolean(cur && lat && (
          // Do not offer pre-release builds to stable installations.
          !(cur.pre === null && lat.pre !== null) && (
            lat.major > cur.major
            || (lat.major === cur.major && lat.minor > cur.minor)
            || (lat.major === cur.major && lat.minor === cur.minor && lat.patch > cur.patch)
            || (lat.major === cur.major && lat.minor === cur.minor && lat.patch === cur.patch
              && cur.pre !== null && (lat.pre === null || lat.pre > cur.pre))
          )
        ));
        return { updateAvailable, currentVersion, latestVersion, notes };
      } catch {
        return { updateAvailable: false, currentVersion, latestVersion: '', notes: null };
      }
    }
    if (op === 'restore-session') {
      if (this.signedIn) return { restored: true };
      if (this.transition) return { restored: false };
      this.transition = true;
      try {
        const saved = await this.readSavedSession();
        if (!saved) return { restored: false };
        const client = this.client ??= new NativeClient(this.connection);
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.api.get('/desktop/v1/models', saved.token, pending.stop.signal);
            this.check(pending);
            client.restoreToken(saved.token);
            this.signedIn = true;
            return { restored: true, email: saved.email };
          } catch (error) {
            if (this.signedIn || pending.stop.signal.aborted || pending.generation !== this.generation) {
              return { restored: false };
            }
            const authRejected = error instanceof PublicError && (error.code === 'unauthorized' || error.code === 'forbidden');
            if (authRejected) {
              client.close();
              if (this.client === client) this.client = undefined;
              await this.clearSavedSession();
              return { restored: false };
            }
            if (attempt === 0) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 1_500);
                pending.stop.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
              });
              if (!pending.stop.signal.aborted && !this.signedIn && pending.generation === this.generation) continue;
            }
            if (!this.signedIn && pending.generation === this.generation) {
              client.close();
              if (this.client === client) this.client = undefined;
            }
            return { restored: false };
          }
        }
        return { restored: false };
      } finally {
        this.transition = false;
      }
    }
    if (op === 'browser-login-start') {
      if (this.signedIn) throw new PublicError('conflict', 'Сначала выйдите из аккаунта.');
      if (this.transition) throw new PublicError('busy', 'Дождитесь завершения операции.');
      this.browserLogin?.stop.abort();
      const codeVerifier = randomBytes(32).toString('base64url');
      const current: BrowserLogin = {
        attemptId: text(args.attemptId, 64), codeVerifier, stop: new AbortController(), expiresAt: 0,
      };
      this.browserLogin = current;
      const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
      const signal = AbortSignal.any([pending.stop.signal, current.stop.signal]);
      const response = await this.api.postPublic('/desktop/v1/auth/browser/start', signal, { codeChallenge }) as {
        handoffId?: unknown; expiresInSec?: unknown;
      };
      this.check(pending);
      if (current.stop.signal.aborted) throw new PublicError('cancelled', 'Вход отменён.');
      if (typeof response.handoffId !== 'string' || !response.handoffId) {
        throw new PublicError('protocol', 'Неверный ответ сервера.');
      }
      const expiresInSec = typeof response.expiresInSec === 'number' && Number.isFinite(response.expiresInSec) && response.expiresInSec > 0
        ? Math.min(response.expiresInSec, BROWSER_LOGIN_TTL_SECONDS) : BROWSER_LOGIN_TTL_SECONDS;
      current.handoffId = response.handoffId;
      current.expiresAt = Date.now() + expiresInSec * 1000;
      return { handoffId: response.handoffId, expiresInSec };
    }
    if (op === 'browser-login-cancel') {
      const current = this.browserLogin;
      if (!current || current.attemptId !== args.attemptId) return { cancelled: false };
      this.browserLogin = null;
      current.stop.abort();
      if (current.saving) {
        const token = this.signedIn ? this.authenticate().getAccessToken() : null;
        this.signedIn = false;
        this.client?.close(); this.client = undefined;
        await current.saving;
        await this.clearSavedSession();
        if (token) await this.api.post('/desktop/v1/account/logout', token,
          AbortSignal.any([pending.stop.signal, AbortSignal.timeout(4_000)])).catch(() => undefined);
      }
      return { cancelled: true };
    }
    if (op === 'browser-login-poll') {
      const current = this.browserLogin;
      if (!current || current.attemptId !== args.attemptId || !current.handoffId || current.expiresAt <= Date.now()) {
        throw new PublicError('expired', 'Срок входа через браузер истёк. Попробуйте снова.');
      }
      if (this.signedIn && current.saving) return { status: 'approved' };
      if (this.transition || this.signedIn) return { status: 'pending' };
      try {
        const signal = AbortSignal.any([pending.stop.signal, current.stop.signal]);
        const response = await this.api.postPublic('/desktop/v1/auth/browser/poll', signal, {
          handoffId: current.handoffId,
          codeVerifier: current.codeVerifier,
        }) as { status?: unknown; token?: unknown; user?: { email?: unknown } };
        this.check(pending);
        if (current.stop.signal.aborted) throw new PublicError('cancelled', 'Вход отменён.');
        if (response.status === 'pending') return { status: 'pending' };
        if (response.status !== 'approved' || typeof response.token !== 'string' || !response.token) {
          throw new PublicError('protocol', 'Неверный ответ сервера.');
        }
        if (this.transition) return { status: 'pending' };
        this.transition = true;
        try {
          const client = this.client ??= new NativeClient(this.connection);
          client.restoreToken(response.token);
          this.signedIn = true;
          current.codeVerifier = '';
          const email = typeof response.user?.email === 'string' ? response.user.email : '';
          current.saving = this.saveSession(email, response.token, pending.generation);
          await current.saving;
          if (current.stop.signal.aborted) throw new PublicError('cancelled', 'Вход отменён.');
          return { status: 'approved' };
        } finally {
          this.transition = false;
        }
      } catch (error) {
        if (error instanceof PublicError && (error.code === 'expired' || error.code === 'not_found' || error.code === 'forbidden')) {
          if (this.browserLogin === current) this.browserLogin = null;
        }
        throw error;
      }
    }
    if (op === 'password-login') {
      if (this.signedIn || this.transition || this.browserLogin) throw new PublicError('busy', 'Дождитесь завершения входа.');
      this.transition = true;
      try {
        const email = text(args.email, 320);
        const { password } = args;
        if (typeof password !== 'string' || !password.length || password.length > 128) {
          throw new PublicError('invalid', 'Проверьте почту и пароль.');
        }
        const response = await this.api.postPublic('/desktop/v1/auth/password', pending.stop.signal, { email, password }) as {
          token?: unknown; user?: { email?: unknown };
        };
        this.check(pending);
        if (typeof response?.token !== 'string' || !response.token) throw new PublicError('protocol', 'Неверный ответ сервера.');
        const client = this.client ??= new NativeClient(this.connection);
        client.restoreToken(response.token);
        this.signedIn = true;
        await this.saveSession(typeof response.user?.email === 'string' ? response.user.email : email, response.token, pending.generation);
        return { signedIn: true };
      } catch (error) {
        if (error instanceof PublicError && error.code === 'unauthorized') {
          throw new PublicError('invalid-credentials', 'Неверная почта или пароль. Если пароль не создан, войдите по коду.');
        }
        if (error instanceof PublicError && error.code === 'not_found') {
          throw new PublicError('unsupported', 'Сервер не поддерживает вход по паролю. Войдите по коду или через браузер.');
        }
        throw error;
      } finally { this.transition = false; }
    }
    if (op === 'request-code' || op === 'confirm-code' || op === 'start' || op === 'end' || op === 'resume') {
      if (this.transition || (op === 'start' && this.modelWrite)) throw new PublicError('busy', 'Дождитесь завершения операции.');
      this.transition = true;
      if (op === 'start') this.starting = true;
      try {
        if (op === 'request-code' || op === 'confirm-code') {
          if (this.signedIn) throw new PublicError('conflict', 'Сначала выйдите из аккаунта.');
          const email = text(args.email, 320);
          const client = this.client ??= new NativeClient(this.connection);
          if (op === 'request-code') { await client.requestLoginCode(email); return { sent: true }; }
          try {
            await client.confirmLogin(email, text(args.code, 32));
            this.check(pending);
          } catch (error) {
            client.close();
            if (this.client === client) this.client = undefined;
            throw error;
          }
          this.signedIn = true;
          await this.saveSession(email, client.getAccessToken(), pending.generation);
          return { signedIn: true };
        }
        const client = this.authenticate();
        // Older source-mode workers are also used by protocol fixtures. The
        // Tauri host requires confirmation; commercial Core independently
        // requires the recorded operation before creating or resuming it.
        if ((op === 'start' || op === 'resume') && (packagedOrigin || args.permittedUse !== undefined)) {
          await this.preflight(client, op, args, pending);
        }
        await this.stopMedia();
        this.check(pending);
        if (op === 'start') return await client.startSession({
          commandLease: text(args.commandLease, 8192), opId: text(args.opId, 128),
          contextRevision: text(args.contextRevision, 256),
          ...(args.replaceExpectedId === undefined ? {} : { replaceExpectedId: text(args.replaceExpectedId, 200) }),
        });
        if (op === 'resume') return await client.resumeSession({ ...scope(args), opId: text(args.opId, 128),
          contextRevision: text(args.contextRevision, 256) });
        return await client.endSession({ meetingId: text(args.meetingId, 200), expectedEpoch: positiveInteger(args.expectedEpoch),
          commandLease: text(args.commandLease, 8192), opId: text(args.opId, 128) });
      } finally { this.transition = false; if (op === 'start') this.starting = false; }
    }
    if (op === 'audio-sources') {
      return {
        microphone: [{ id: 'default', label: 'Системное по умолчанию' }],
        system: [{ id: 'default', label: 'Системное по умолчанию' }],
      };
    }
    if (op === 'audio-level') {
      throw new PublicError('unsupported', 'Измерение уровня выполняется нативным аудиомодулем.');
    }
    const client = this.authenticate();
    if (this.browserLogin?.saving) this.browserLogin = null;
    if (op === 'account-access') return await this.accountAccess(client, pending.stop.signal);
    if (op === 'account-consent') return await this.api.post('/desktop/v1/account/consent', client.getAccessToken(), pending.stop.signal,
      { version: text(args.version, 160) });
    if (op === 'account-goal') return await this.api.get('/desktop/v1/account/goal', client.getAccessToken(), pending.stop.signal);
    if (op === 'billing') return await this.api.get('/desktop/v1/billing', client.getAccessToken(), pending.stop.signal);
    if (op === 'authorize-capture') {
      await this.preflight(client, op, args, pending);
      const expected = scope(args);
      const { meeting } = await client.getActiveMeeting();
      this.check(pending);
      if (!meeting?.canContinue || meeting.meetingId !== expected.meetingId || meeting.epoch !== expected.expectedEpoch) {
        throw new PublicError('conflict', 'Состояние встречи изменилось. Откройте проверку ещё раз.');
      }
      return meeting;
    }
    if (op === 'active') {
      const generation = this.meetingGeneration;
      const result = await client.getActiveMeeting();
      this.check(pending);
      if (generation !== this.meetingGeneration || this.transition) {
        throw new PublicError('conflict', 'Состояние встречи изменилось. Обновите его.');
      }
      const next = result.meeting?.canContinue ? `${result.meeting.meetingId}:${result.meeting.epoch}` : undefined;
      if (this.mediaScope !== undefined && this.mediaScope !== next) await this.stopMedia();
      return result;
    }
    if (op === 'models') return await this.api.get('/desktop/v1/models', client.getAccessToken(), pending.stop.signal);
    if (op === 'models-set') {
      if (this.starting || this.modelWrite) throw new PublicError('busy', 'Дождитесь завершения операции.');
      if (args.kind !== 'speech' && args.kind !== 'text' && args.kind !== 'vision' && args.kind !== 'fast') throw new PublicError('invalid', 'Выберите тип модели.');
      const key = args.key;
      if (key !== null && (typeof key !== 'string' || !key.length || key.length > 256 || key.includes('\0'))) {
        throw new PublicError('invalid', 'Выберите профиль.');
      }
      this.modelWrite = true;
      try { return await this.api.put('/desktop/v1/models', { kind: args.kind, key }, client.getAccessToken(), pending.stop.signal); }
      finally { this.modelWrite = false; }
    }
    if (op === 'dual-answer-set') {
      if (this.starting || this.modelWrite) throw new PublicError('busy', 'Дождитесь завершения операции.');
      this.modelWrite = true;
      try { return await this.api.put('/desktop/v1/settings/dual-answer', { enabled: Boolean(args.enabled) }, client.getAccessToken(), pending.stop.signal); }
      finally { this.modelWrite = false; }
    }
    if (op === 'reasoning-set') {
      if (this.starting || this.modelWrite) throw new PublicError('busy', 'Дождитесь завершения операции.');
      if (args.kind !== 'fast' && args.kind !== 'text' && args.kind !== 'vision') {
        throw new PublicError('invalid', 'Выберите тип модели.');
      }
      const effort = args.effort;
      if (effort !== null && effort !== 'off' && effort !== 'low' && effort !== 'medium') {
        throw new PublicError('invalid', 'Выберите режим Effort.');
      }
      this.modelWrite = true;
      try { return await this.api.put('/desktop/v1/settings/reasoning', { kind: args.kind, effort }, client.getAccessToken(), pending.stop.signal); }
      finally { this.modelWrite = false; }
    }
    if (op === 'context') return await this.api.get('/desktop/v1/context', client.getAccessToken(), pending.stop.signal);
    if (op === 'contexts') return await this.api.get('/desktop/v1/contexts', client.getAccessToken(), pending.stop.signal);
    if (op === 'context-activate') {
      if (this.starting || this.transition) throw new PublicError('busy', 'Дождитесь завершения операции.');
      const id = text(args.id, 64);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        throw new PublicError('invalid', 'Выберите контекст.');
      }
      return await this.api.post('/desktop/v1/contexts/' + encodeURIComponent(id) + '/activate', client.getAccessToken(), pending.stop.signal);
    }
    if (op === 'context-local') {
      if (this.starting || this.transition) throw new PublicError('busy', 'Дождитесь завершения операции.');
      const title = text(args.title, 200);
      if (typeof args.text !== 'string' || args.text.includes('\0') || args.text.length > 20_000) {
        throw new PublicError('invalid', 'Контекст слишком длинный. Не больше 20 000 знаков.');
      }
      return await this.api.post('/desktop/v1/contexts/local', client.getAccessToken(), pending.stop.signal, { title, text: args.text });
    }
    if (op === 'history') return await this.api.get('/desktop/v1/history' + page(args, 100), client.getAccessToken(), pending.stop.signal);
    if (op === 'history-detail') return await this.api.get('/desktop/v1/history/' + encodeURIComponent(text(args.meetingId, 200)) + page(args, 100), client.getAccessToken(), pending.stop.signal);
    if (op === 'history-summary') return await this.api.get('/desktop/v1/history/' + encodeURIComponent(text(args.meetingId, 200)) + '/summary', client.getAccessToken(), pending.stop.signal);
    if (op === 'history-review' || op === 'history-review-request') {
      const path = '/desktop/v1/history/' + encodeHistoryId(args.meetingId) + '/review';
      if (op === 'history-review') {
        return await this.api.get(path, client.getAccessToken(), pending.stop.signal);
      }
      const reviewBody: Record<string, unknown> = {};
      if (typeof args.continuePartial === 'boolean') reviewBody.continuePartial = args.continuePartial;
      if (typeof args.additionalChunks === 'number' && Number.isInteger(args.additionalChunks) && args.additionalChunks > 0) {
        reviewBody.additionalChunks = args.additionalChunks;
      }
      return await this.api.post(
        path,
        client.getAccessToken(),
        pending.stop.signal,
        Object.keys(reviewBody).length > 0 ? reviewBody : undefined,
      );
    }
    if (op === 'history-event') return await this.api.get('/desktop/v1/history/' + encodeHistoryId(args.meetingId)
      + '/events/' + encodeHistoryId(args.eventId), client.getAccessToken(), pending.stop.signal);
    if (op === 'history-turn') return await this.api.get('/desktop/v1/history/' + encodeURIComponent(text(args.meetingId, 200))
      + '/turns/' + encodeURIComponent(text(args.turnId, 200)), client.getAccessToken(), pending.stop.signal);
    if (op === 'history-material') {
      const path = '/desktop/v1/history/' + encodeURIComponent(text(args.meetingId, 200))
        + '/turns/' + encodeURIComponent(text(args.turnId, 200)) + '/material';
      const query = new URLSearchParams({ documentId: text(args.documentId, 200),
        version: text(args.version, 128), fragmentId: text(args.fragmentId, 128) });
      return await this.api.get(path + '?' + query, client.getAccessToken(), pending.stop.signal);
    }
    if (op === 'history-delete') return await this.api.delete('/desktop/v1/history/' + encodeURIComponent(text(args.meetingId, 200)), client.getAccessToken(), pending.stop.signal);
    if (op === 'summarize') return await client.summarizeSession(text(args.meetingId, 200));
    if (op === 'watch-stop') { await this.stopWatch(); return { watching: false }; }
    if (op === 'watch-start') return this.startWatch(request.id, args, pending);
    if (op === 'set-auto') {
      if (this.transition) throw new PublicError('busy', 'Дождитесь завершения операции.');
      if (typeof args.enabled !== 'boolean') throw new PublicError('invalid', 'Выберите режим автоответа.');
      return await client.setAutoAnswer({ ...scope(args), opId: text(args.opId, 128), enabled: args.enabled });
    }
    if (op === 'ask' || op === 'ask-last' || op === 'ask-image' || op === 'audio-start') {
      if (this.transition) throw new PublicError('busy', 'Дождитесь завершения операции.');
      const meetingId = text(args.meetingId, 200);
      const generation = this.meetingGeneration;
      const audioGeneration = op === 'audio-start' ? this.audioGeneration[channel(args.track)] : undefined;
      const active = await client.getActiveMeeting();
      this.check(pending);
      if (generation !== this.meetingGeneration || this.transition || active.meeting?.meetingId !== meetingId ||
          active.meeting.epoch !== positiveInteger(args.expectedEpoch) || !active.meeting.canContinue) {
        throw new PublicError('conflict', 'Эту встречу нельзя продолжить. Обновите её состояние.');
      }
      if (op === 'audio-start') return await this.startAudio(request.id, active.meeting, args, pending, generation, audioGeneration!);
      if (this.question) throw new PublicError('busy', 'Дождитесь текущего ответа.');
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, pending.stop.signal]);
      this.question = stop;
      this.mediaScope = `${meetingId}:${active.meeting.epoch}`;
      try {
        let answerFrames: NativeSessionAnswer[] | undefined = [];
        let replayChars = 0;
        const emit = (answer: NativeSessionAnswer): void => {
          if (!signal.aborted && generation === this.meetingGeneration && pending.generation === this.generation && !this.stopped) {
            // Forward each original delta once on the live channel.
            this.emit({ id: request.id, event: 'chunk', value: { ...answer, text: answer.textDelta } });
            if (answerFrames) {
              replayChars += JSON.stringify(answer).length;
              if (replayChars > ANSWER_REPLAY_MAX_CHARS || answerFrames.length >= ANSWER_REPLAY_MAX_FRAMES) answerFrames = undefined;
              else answerFrames.push(answer);
            }
          }
        };
        if (op === 'ask-last') await client.askLast({ ...scope(args), opId: text(args.opId, 128),
          expectedQuestionId: text(args.expectedQuestionId, 200) }, emit, signal);
        else if (op === 'ask-image') await client.askImage({ ...scope(args), opId: text(args.opId, 128), ...screenshot(args) }, emit, signal);
        else await client.askSessionText({ ...scope(args), opId: text(args.opId, 128), text: text(args.text, 4000) }, emit, signal);
        // The invoke result and WebView channel are delivered independently. Keep
        // a bounded, in-memory copy for reconciling a late or incomplete channel.
        return { complete: true, answerFrames };
      } catch (error) {
        if (signal.aborted || generation !== this.meetingGeneration) throw new PublicError('cancelled', 'Ответ отменён. Полученный текст сохранён.');
        throw error;
      } finally { if (this.question === stop) this.question = undefined; }
    }
    if (op === 'audio-stop') {
      const track = channel(args.track);
      await this.stopCapture(track);
      return { recording: false, track };
    }
    throw new PublicError('unsupported', 'Неизвестное действие.');
  }

  private startWatch(id: string, args: Args, pending: Pending): unknown {
    if (this.transition || this.watch) throw new PublicError('busy', 'Наблюдение уже запущено или состояние изменяется.');
    const request = { ...scope(args), afterSeq: args.afterSeq === undefined || args.afterSeq === 0 ? 0 : positiveInteger(args.afterSeq) };
    this.mediaScope = `${request.meetingId}:${request.expectedEpoch}`;
    const client = this.authenticate();
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, pending.stop.signal]);
    const generation = this.meetingGeneration;
    const emit = (value: unknown): void => {
      if (!signal.aborted && generation === this.meetingGeneration && pending.generation === this.generation && !this.stopped) this.emit({ id, event: 'chunk', value });
    };
    // Dispatch only after handle() has emitted the acknowledgement. Persistent events keep the start ID.
    const task = new Promise<void>((resolve, reject) => setImmediate(() => {
      if (signal.aborted) { resolve(); return; }
      client.watchSession(request, (event) => emit(event), signal).then(resolve, reject);
    })).catch((error: unknown) => { emit({ kind: 'watch-error', ...publicFailure(error) }); });
    this.watch = { stop, task };
    void task.finally(() => {
      if (this.watch?.stop === stop) {
        this.watch = undefined;
        this.emit({ id, event: 'chunk', value: { kind: 'watch-stopped' } });
      }
    });
    return { watching: true };
  }

  private async startAudio(id: string, meeting: NativeMeetingRef, args: Args, pending: Pending, generation: number, audioGeneration: number): Promise<unknown> {
    const track = channel(args.track);
    if (args.sourceId !== undefined) text(args.sourceId, 512);
    if (this.capture.has(track)) throw new PublicError('busy', 'Запись этого канала уже запущена.');
    if (audioGeneration !== this.audioGeneration[track] || generation !== this.meetingGeneration) {
      throw new PublicError('cancelled', 'Операция отменена.');
    }
    this.mediaScope = `${meeting.meetingId}:${meeting.epoch}`;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, pending.stop.signal]);
    const emit = (value: unknown) => {
      if (!signal.aborted && generation === this.meetingGeneration && audioGeneration === this.audioGeneration[track] && pending.generation === this.generation && !this.stopped) {
        this.emit({ id, event: 'chunk', value });
      }
    };
    const client = this.authenticate();
    const session = { meetingId: meeting.meetingId, expectedEpoch: meeting.epoch, commandLease: meeting.commandLease };
    const audioTrack = track === 'microphone' ? AudioTrack.MICROPHONE : AudioTrack.SYSTEM;

    const task = this.streamNativeAudio(client, session, track, audioTrack, signal, emit)
      .catch(() => { emit({ kind: 'audio-loss', message: 'Запись прервана.', track }); return true; });

    this.capture.set(track, { stop, task });
    void task.finally(() => {
      if (this.capture.get(track)?.stop === stop) {
        this.capture.delete(track);
        this.emit({ id, event: 'chunk', value: { kind: 'audio-stopped', track } });
      }
    });
    return { connecting: true, track };
  }

  /**
   * Streams 640-byte PCM frames from the native Rust audio IPC pipe into the
   * gRPC session audio stream with unlimited exponential-backoff reconnects
   * (stopped only on explicit abort or fatal session/auth error).
   */
  private async streamNativeAudio(
    client: NativeClient,
    session: NativeSessionScope,
    track: AudioChannel,
    audioTrack: AudioTrack,
    signal: AbortSignal,
    emit: (value: unknown) => void,
  ): Promise<boolean> {
    const queue: Buffer[] = [];
    let wakeReader: (() => void) | undefined;
    const unsubscribe = this.audioPipe.subscribe(track, (frame) => {
      if (signal.aborted) return;
      if (queue.length >= PCM_QUEUE_MAX_FRAMES) queue.shift();
      queue.push(frame);
      if (wakeReader) {
        const wake = wakeReader;
        wakeReader = undefined;
        wake();
      }
    });

    const nextFrame = (attemptSignal: AbortSignal): Promise<Buffer | null> => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (attemptSignal.aborted) return Promise.resolve(null);
      return new Promise<Buffer | null>((resolve) => {
        const onAbort = (): void => {
          if (wakeReader === onWake) wakeReader = undefined;
          resolve(null);
        };
        const onWake = (): void => {
          attemptSignal.removeEventListener('abort', onAbort);
          resolve(queue.shift() ?? null);
        };
        wakeReader = onWake;
        attemptSignal.addEventListener('abort', onAbort, { once: true });
      });
    };

    const nextChunk = async (attemptSignal: AbortSignal): Promise<Buffer | null> => {
      const first = await nextFrame(attemptSignal);
      if (!first || attemptSignal.aborted) return null;
      if (first.length >= PCM_BATCH_TARGET_BYTES) return first;

      const batch: Buffer[] = [first];
      let totalBytes = first.length;
      const deadline = Date.now() + PCM_BATCH_MAX_WAIT_MS;

      const drainAvailable = (): boolean => {
        while (queue.length > 0 && totalBytes < PCM_BATCH_TARGET_BYTES) {
          const peek = queue[0]!;
          if (totalBytes + peek.length > PCM_IPC_MAX_PAYLOAD) return true;
          queue.shift();
          batch.push(peek);
          totalBytes += peek.length;
        }
        return totalBytes >= PCM_BATCH_TARGET_BYTES;
      };

      while (!drainAvailable()) {
        if (attemptSignal.aborted) return null;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        const woke = await new Promise<'frame' | 'timeout' | 'abort'>((resolve) => {
          let settled = false;
          const finish = (reason: 'frame' | 'timeout' | 'abort'): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            attemptSignal.removeEventListener('abort', onAbort);
            if (wakeReader === onWake) wakeReader = undefined;
            resolve(reason);
          };
          const onAbort = (): void => finish('abort');
          const onWake = (): void => finish('frame');
          const timer = setTimeout(() => finish('timeout'), remainingMs);
          wakeReader = onWake;
          attemptSignal.addEventListener('abort', onAbort, { once: true });
        });
        if (woke === 'abort' || attemptSignal.aborted) return null;
        if (woke === 'timeout') {
          drainAvailable();
          break;
        }
      }

      if (attemptSignal.aborted) return null;
      return batch.length === 1 ? batch[0]! : Buffer.concat(batch);
    };

    let lost = false;
    let attempt = 0;
    try {
      while (!signal.aborted) {
        const attemptStop = new AbortController();
        const attemptSignal = AbortSignal.any([signal, attemptStop.signal]);
        const audio = client.openSessionAudio(
          session,
          audioTrack,
          ({ text }) => emit({ kind: 'utterance', text, track }),
          attemptSignal,
        );
        void audio.done.catch(() => attemptStop.abort());
        let readyAt: number | undefined;
        try {
          await audio.ready;
          readyAt = Date.now();
          if (!signal.aborted) emit({ kind: 'audio-ready', track });
          while (!attemptSignal.aborted) {
            const chunk = await nextChunk(attemptSignal);
            if (!chunk || attemptSignal.aborted) break;
            const writeTimer = setTimeout(() => audio.cancel(), AUDIO_WRITE_TIMEOUT_MS);
            try {
              await audio.write(chunk);
            } finally {
              clearTimeout(writeTimer);
            }
          }
          if (signal.aborted) {
            await audio.finish().catch(() => undefined);
            return lost;
          }
        } catch (error) {
          audio.cancel();
          if (signal.aborted) return lost;
          lost = true;
          emit({ kind: 'audio-loss', message: 'Часть аудио не передана. Переподключаем…', track });
          if (error instanceof NativeRequestError && [7, 9, 10, 16].includes(error.status)) {
            return lost;
          }
          if (!isNativeAudioLoss(error) && error instanceof PublicError) {
            return lost;
          }
        } finally {
          attemptStop.abort();
        }

        if (signal.aborted) return lost;
        if (readyAt !== undefined && Date.now() - readyAt >= AUDIO_STABLE_RESET_MS) {
          attempt = 0;
        }
        const delayMs = Math.min(AUDIO_RECONNECT_BASE_MS * (2 ** Math.min(attempt, 5)), AUDIO_RECONNECT_MAX_MS);
        attempt += 1;
        await new Promise<void>((resolve) => {
          const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return lost;
    } finally {
      unsubscribe();
      queue.length = 0;
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    ++this.generation;
    this.browserLogin?.stop.abort();
    this.browserLogin = null;
    for (const pending of this.pending.values()) pending.stop.abort();
    this.client?.close(); this.client = undefined; this.signedIn = false;
    await this.stopMedia();
    this.audioPipe.close();
  }
}

// Tauri owns these pipes. There is no TCP listener, shell command interface or renderer-provided endpoint.
let closing = false;
let runtime: DesktopRuntime;
const stop = (): void => {
  if (closing) return;
  closing = true;
  process.stdin.pause();
  void runtime?.shutdown().finally(() => process.exit(0));
};
function emit(event: Event): void {
  if (closing) return;
  if (process.stdout.writableLength > 1024 * 1024) { stop(); return; }
  process.stdout.write(JSON.stringify(event) + '\n');
}
// An inherited Node development setting must not turn off HTTPS verification.
if (packagedOrigin) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
try { runtime = new DesktopRuntime(emit); }
catch {
  // Do not include environment, paths, addresses, token or raw exception diagnostics.
  process.stderr.write('Desktop runtime configuration is invalid.\n');
  process.exit(1);
}
let input = Buffer.alloc(0);
const seen = new Set<string>();
process.stdin.on('data', (chunk: Buffer) => {
  if (closing) return;
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const newline = input.indexOf(10);
    if (newline < 0) break;
    if (newline > INPUT_MAX_BYTES) { stop(); return; }
    const line = input.subarray(0, newline).toString('utf8');
    input = input.subarray(newline + 1);
    let message: unknown;
    try { message = JSON.parse(line); } catch { stop(); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) { stop(); return; }
    const request = message as Request;
    if (typeof request.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)
      || typeof request.op !== 'string' || request.op.length > 64
      || (request.args !== undefined && (!request.args || typeof request.args !== 'object' || Array.isArray(request.args)))) { stop(); return; }
    // Duplicate commands never execute twice. Keep a bounded FIFO window so long-lived sessions never exit at 100k requests.
    if (seen.has(request.id)) { stop(); return; }
    if (seen.size >= 4_096) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(request.id);
    void runtime.handle(request).finally(() => { if (request.op === 'shutdown') stop(); });
  }
  if (input.length > INPUT_MAX_BYTES) stop();
});
process.stdin.on('end', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
