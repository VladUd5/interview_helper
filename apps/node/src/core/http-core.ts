import { Agent, fetch } from 'undici';
import {
  CoreError, type CatalogModelDto, type CoreApi, type CoreErrorCode, type MeetingEvent, type Snapshot, type UserDto,
} from '@ia/shared';

const DEFAULT_TIMEOUT_MS = 5_000;
const LONG_TIMEOUT_MS = 10_000;

/** Statuses the core documents for each error code; anything else is treated as the core being unavailable. */
const STATUS: Partial<Record<CoreErrorCode, number>> = {
  not_allowed: 403, access_denied: 403, code_already_sent: 409, not_resumable: 409,
  invalid_code: 400, invalid: 400, not_found: 404,
};

interface Call { method: string; path: string; body?: unknown; raw?: { mime: string; data: Buffer }; long?: boolean }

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
    const headers: Record<string, string> = { 'x-node-secret': this.secret };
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
      const res = await fetch(`${this.base}${c.path}`, {
        method: c.method, headers, ...(body !== undefined ? { body } : {}), dispatcher: this.agent,
        signal: AbortSignal.timeout(c.long ? this.timeouts.long : this.timeouts.default),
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
    const e = json as { error?: unknown; message?: unknown } | undefined;
    if (e && typeof e.error === 'string' && STATUS[e.error as CoreErrorCode] === status) {
      throw new CoreError(e.error as CoreErrorCode, typeof e.message === 'string' ? e.message : undefined);
    }
    throw new CoreError('unavailable');
  }

  /** Closes the keep-alive connections. */
  async close(): Promise<void> { await this.agent.close(); }

  private user = (id: string) => `/users/${encodeURIComponent(id)}`;

  async startLogin(email: string): Promise<void> {
    await this.call({ method: 'POST', path: '/auth/start', body: { email } });
  }
  confirmLogin(email: string, code: string): Promise<{ token: string; user: UserDto }> {
    return this.call({ method: 'POST', path: '/auth/confirm', body: { email, code } });
  }
  jwks(): Promise<{ keys: object[] }> {
    return this.call({ method: 'GET', path: '/auth/jwks' });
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
    await this.call({ method: 'POST', path: '/events', body: { events }, long: true });
  }
  async pushLatency(samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void> {
    await this.call({ method: 'POST', path: '/latency', body: { samples } });
  }
  saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }> {
    return this.call({ method: 'POST', path: `/files?meetingId=${encodeURIComponent(a.meetingId)}`,
      raw: { mime: a.mime, data: a.data }, long: true });
  }
  catalog(): Promise<CatalogModelDto[]> {
    return this.call({ method: 'GET', path: '/catalog' });
  }
}
