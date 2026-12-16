import { bearerHeaders } from './runtime-authorization.js';
import type { RuntimeCheck, RuntimeReserve, RuntimeSettle, RuntimeTicket } from './runtime-usage.js';
import { verifySessionLease } from './session-lease.js';
import type { DesktopSummaryClaim, DesktopSummaryFinish, DesktopSummaryResult, DesktopSummaryScope } from '@ia/shared';
import { Agent, fetch } from 'undici';
import {
  CORE_ERROR_STATUS, CoreError, type CatalogModelDto, type CoreApi, type CoreErrorCode, type MeetingEvent, type Snapshot, type UserDto, type ActiveSession, type StartSessionInput, type StartedSession, type EndSessionInput, type SessionMeetingRef, type ResumeSessionInput, type ResumedSession, type RuntimeCloseInput,
} from '@ia/shared';

const DEFAULT_TIMEOUT_MS = 5_000;
const RUNTIME_TIMEOUT_MS = 1_250;
const LONG_TIMEOUT_MS = 10_000;
const MAX_ERROR_MESSAGE_CHARS = 200;
const UNSAFE_ERROR_PATTERN = /(?:\b(?:bearer|token|secret|password|apikey|api_key)\b|sk-[a-z0-9_-]{8,}|(?:postgres|https?):\/\/|\bat\s+\S+:\d+)/i;

function sanitizeErrorMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/[\r\n\u0000-\u001f\u007f]/.test(value)) return undefined;
  const clean = value.trim();
  if (!clean || clean.length > MAX_ERROR_MESSAGE_CHARS || UNSAFE_ERROR_PATTERN.test(clean)) return undefined;
  return clean;
}

interface Call { method: string; path: string; body?: unknown; raw?: { mime: string; data: Buffer }; long?: boolean; signal?: AbortSignal; runtime?: boolean; token?: string; useBearer?: boolean; allowMissing?: boolean }

/** CoreApi over the core's internal HTTP API; every network failure becomes CoreError('unavailable'). */
export class HttpCore implements CoreApi {
  private readonly base: string;
  private readonly secret: string;
  private readonly agent = new Agent({ keepAliveTimeout: 30_000 });

  private readonly timeouts: { default: number; long: number };

  constructor(a: { url: string; secret: string; timeoutMs?: number; longTimeoutMs?: number }) {
    this.timeouts = { default: a.timeoutMs ?? DEFAULT_TIMEOUT_MS, long: a.longTimeoutMs ?? LONG_TIMEOUT_MS };
    this.base = `${a.url.replace(/\/+$/, '')}/internal`;
    this.secret = a.secret;
  }

  private async call<T>(c: Call): Promise<T> {
    const headers: Record<string, string> = { 'x-node-secret': this.secret, ...(c.useBearer === false ? {} : bearerHeaders(c.token)) };
    let body: Buffer | string | undefined;
    if (c.raw) {
      headers['content-type'] = c.raw.mime;
      body = c.raw.data;
    } else if (c.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(c.body);
    }
    let status: number;
    let text: string;
    try {
      const timeout = AbortSignal.timeout(c.runtime ? Math.min(RUNTIME_TIMEOUT_MS, this.timeouts.default) : c.long ? this.timeouts.long : this.timeouts.default);
      const res = await fetch(`${this.base}${c.path}`, {
        method: c.method, headers, ...(body !== undefined ? { body } : {}), dispatcher: this.agent,
        redirect: 'error',
        signal: c.signal ? AbortSignal.any([c.signal, timeout]) : timeout,
      });
      status = res.status;
      text = await res.text();
    } catch {
      throw new CoreError('unavailable');
    }
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (status >= 200 && status < 300) {
      if (json === undefined) throw new CoreError('unavailable');
      return json as T;
    }
    if (status === 404 && c.allowMissing) return undefined as T;
    const e = json && typeof json === 'object' ? (json as { error?: unknown; message?: unknown }) : undefined;
    if (e && typeof e.error === 'string' && Object.hasOwn(CORE_ERROR_STATUS, e.error)
      && CORE_ERROR_STATUS[e.error as CoreErrorCode] === status) {
      throw new CoreError(e.error as CoreErrorCode, sanitizeErrorMessage(e.message));
    }
    if ((status === 401 && (c.runtime || headers.authorization)) || status === 403) {
      throw new CoreError('access_denied', sanitizeErrorMessage(e?.message));
    }
    throw new CoreError('unavailable');
  }

  /** Closes the keep-alive connections. */
  async close(): Promise<void> { await this.agent.close(); }

  async readRuntimeMode(signal?: AbortSignal): Promise<'beta' | 'commercial' | undefined> {
    const r = await this.call<{ mode?: unknown; runtimeVersion?: unknown } | undefined>({
      method: 'GET', path: '/runtime/mode', runtime: true, allowMissing: true, useBearer: false, signal,
    });
    if (!r) return;
    if (r.runtimeVersion !== 1 || (r.mode !== 'commercial' && r.mode !== 'beta')) throw new CoreError('unavailable');
    return r.mode;
  }
  async verifyRuntimeAccount(userId: string, token: string, requireConsent: boolean, signal?: AbortSignal): Promise<void> {
    const r = await this.call<{ user?: { id?: unknown } }>({
      method: 'POST', path: '/auth/verify', body: { userId, requireConsent }, token, runtime: true, signal,
    });
    if (r?.user?.id !== userId) throw new CoreError('access_denied');
  }
  async checkRuntime(body: RuntimeCheck, token: string, signal: AbortSignal): Promise<void> {
    const r = await this.call<{ ok?: unknown }>({ method: 'POST', path: '/runtime/check', body, token, signal, runtime: true });
    if (r?.ok !== true) throw new CoreError('unavailable');
  }
  reserveRuntime(body: RuntimeReserve, token: string, signal: AbortSignal): Promise<RuntimeTicket> {
    return this.call({ method: 'POST', path: '/runtime/reserve', body, token, signal, runtime: true });
  }
  async settleRuntime(body: RuntimeSettle, signal: AbortSignal): Promise<void> {
    await this.call({ method: 'POST', path: '/runtime/settle', body, signal, runtime: true, useBearer: false });
  }

  private user = (id: string) => `/users/${encodeURIComponent(id)}`;

  async startLogin(email: string, clientIp?: string): Promise<void> {
    await this.call({ method: 'POST', useBearer: false, path: '/auth/start', body: clientIp ? { email, clientIp } : { email } });
  }
  confirmLogin(email: string, code: string, clientIp?: string): Promise<{ token: string; user: UserDto }> {
    return this.call({ method: 'POST', useBearer: false, path: '/auth/confirm', body: clientIp ? { email, code, clientIp } : { email, code } });
  }
  jwks(): Promise<{ keys: object[] }> {
    return this.call({ method: 'GET', useBearer: false, path: '/auth/jwks' });
  }
  async getLanguage(userId: string): Promise<string> {
    return (await this.call<{ language: string }>({ method: 'GET', path: `${this.user(userId)}/language` })).language;
  }
  async setLanguage(userId: string, language: string): Promise<void> {
    await this.call({ method: 'PUT', path: `${this.user(userId)}/language`, body: { language } });
  }
  getContext(userId: string): Promise<{ text: string; terms: string[] }> {
    return this.call({ method: 'GET', path: `${this.user(userId)}/context` });
  }
  async setContextText(userId: string, text: string): Promise<void> {
    await this.call({ method: 'PUT', path: `${this.user(userId)}/context`, body: { text } });
  }
  async clearContext(userId: string): Promise<void> {
    await this.call({ method: 'DELETE', path: `${this.user(userId)}/context` });
  }
  async verifySessionCommandLease(a: { userId: string; meetingId: string; epoch: number; commandLease: string }): Promise<number> {
    return verifySessionLease(this.secret, a.commandLease, a.userId, `${a.meetingId}:${a.epoch}`, Date.now());
  }
  getActiveSession(userId: string, signal?: AbortSignal): Promise<ActiveSession> {
    return this.call({ method: 'GET', path: `/desktop/active?userId=${encodeURIComponent(userId)}`, signal });
  }
  resumeSession(a: ResumeSessionInput): Promise<ResumedSession> {
    return this.call({ method: 'POST', path: '/desktop/resume', body: a });
  }
  closeSessionRuntime(a: RuntimeCloseInput): Promise<{ closed: boolean }> {
    return this.call({ method: 'POST', useBearer: false, path: '/desktop/runtime-close', body: a });
  }
  startSession(a: StartSessionInput): Promise<StartedSession> {
    return this.call({ method: 'POST', path: '/desktop/start', body: a });
  }
  endSession(a: EndSessionInput): Promise<SessionMeetingRef> {
    return this.call({ method: 'POST', path: '/desktop/end', body: a });
  }
  claimDesktopSummary(a: DesktopSummaryScope, signal?: AbortSignal): Promise<DesktopSummaryClaim> {
    return this.call({ method: 'POST', path: '/desktop/summary/claim', body: a, signal });
  }
  finishDesktopSummary(a: DesktopSummaryFinish, signal?: AbortSignal): Promise<DesktopSummaryResult> {
    return this.call({ method: 'POST', path: '/desktop/summary/finish', body: a, signal });
  }
  openMeeting(a: { userId: string; title: string }): Promise<Snapshot> {
    return this.call({ method: 'POST', path: '/meetings', body: a });
  }
  resumeMeeting(meetingId: string): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }> {
    return this.call({ method: 'GET', path: `/meetings/${encodeURIComponent(meetingId)}/resume` });
  }
  async closeMeeting(meetingId: string, reason: 'user' | 'node'): Promise<void> {
    await this.call({ method: 'POST', path: `/meetings/${encodeURIComponent(meetingId)}/close`, body: { reason } });
  }
  async pushEvents(events: MeetingEvent[]): Promise<void> {
    await this.call({ method: 'POST', useBearer: false, path: '/events', body: { events }, long: true });
  }
  async pushLatency(samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void> {
    await this.call({ method: 'POST', useBearer: false, path: '/latency', body: { samples } });
  }
  async pushTransportProbes(samples: import('@ia/shared').TransportProbeSample[]): Promise<void> {
    await this.call({ method: 'POST', useBearer: false, path: '/transport-latency', body: { samples } });
  }
  saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }> {
    return this.call({ method: 'POST', path: `/files?meetingId=${encodeURIComponent(a.meetingId)}`,
      raw: { mime: a.mime, data: a.data }, long: true });
  }
  catalog(): Promise<CatalogModelDto[]> {
    return this.call({ method: 'GET', useBearer: false, path: '/catalog' });
  }
}
