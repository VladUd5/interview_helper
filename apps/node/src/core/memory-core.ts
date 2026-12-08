import { verifySessionLease } from './session-lease.js';
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import {
  CoreError, generateKeyPair, newId, signToken,
  type ActiveSession, type EndSessionInput, type SessionMeetingRef, type StartedSession, type StartSessionInput, type ResumeSessionInput, type ResumedSession, type RuntimeCloseInput,
  type CatalogModelDto, type CoreApi, type MeetingEvent, type Snapshot, type TextModel, type UserDto,
} from '@ia/shared';

export interface MemoryCoreOptions {
  /** Forces every login code (DEV_FIXED_CODE). */
  fixedCode?: string;
  /** Clock in milliseconds; tests may substitute it. */
  now?: () => number;
  tokenTtlSec?: number;
  /** Called with every generated (not fixed) login code; for local development only. */
  onCode?: (email: string, code: string) => void;
}

interface MeetingRec { snapshot: Snapshot; open: boolean; session?: { ref: SessionMeetingRef; runtimeId: string } }

/** Mirrors config/catalog.dev.yaml (model names are defined here and copied there), so both cores give the same snapshots. */
const CATALOG: CatalogModelDto[] = ([
  ['fake-speech', 'speech', 'speech-model', 'Подставная речь', 'off', []],
  ['fake-fast', 'text', 'fast-model', 'Подставная быстрая', 'off', ['fake-smart', 'fake-backup']],
  ['fake-smart', 'text', 'smart-model', 'Подставная умная', 'medium', ['fake-fast', 'fake-backup']],
  ['fake-backup', 'text', 'backup-model', 'Подставная запасная', 'off', ['fake-fast', 'fake-smart']],
  ['fake-vision', 'vision', 'vision-model', 'Подставные скриншоты', 'off', ['fake-vision-2', 'fake-vision-3']],
  ['fake-vision-2', 'vision', 'vision-model-2', 'Подставные скриншоты 2', 'off', ['fake-vision', 'fake-vision-3']],
  ['fake-vision-3', 'vision', 'vision-model-3', 'Подставные скриншоты 3', 'off', ['fake-vision', 'fake-vision-2']],
] as const).map(([key, kind, model, title, reasoning, fallbacks]) => ({
  key, kind, provider: 'fake', model, title, reasoning, fallbacks: [...fallbacks],
  firstTokenDeadlineMs: 3000, enabled: true, features: [], medianFirstTokenMs: null,
}));

const text = (key: string): TextModel => {
  const m = CATALOG.find((c) => c.key === key)!;
  return { key, provider: m.provider, model: m.model, reasoning: m.reasoning, firstTokenDeadlineMs: m.firstTokenDeadlineMs };
};

const CODE_RESEND_MS = 60_000;
const CODE_TTL_MS = 10 * 60_000;
const CODE_MAX_WRONG = 5;
const RESUME_EVENTS = 200;
const MAX_CONTEXT_CHARS = 20_000;
const MAX_FILE_BYTES = 10_485_760;
const FILE_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

/** Full in-memory CoreApi, for tests and local runs. */
export class MemoryCore implements CoreApi {
  failing = false;
  /** Accepted events only: of known meetings, each id once (what the real core stores). */
  readonly events: MeetingEvent[] = [];
  /** Raw pushEvents calls, exactly as received (including duplicates and events of unknown meetings). */
  readonly batches: MeetingEvent[][] = [];
  readonly latency: { model: string; firstTokenMs: number; at: number }[] = [];
  readonly closed: [meetingId: string, reason: 'user' | 'node'][] = [];
  readonly files = new Map<string, { meetingId: string; mime: string; data: Buffer }>();
  snapshotOverrides: Partial<Snapshot> = {};
  saveDelayMs = 0;

  private allowed = new Set<string>();
  private denied = new Set<string>();
  private disabledModels = new Set<string>();
  private users = new Map<string, UserDto>();
  private codes = new Map<string, { code: string; sentAt: number; wrong: number }>();
  private languages = new Map<string, string>();
  private contexts = new Map<string, string>();
  private meetings = new Map<string, MeetingRec>();
  private seenEventIds = new Set<string>();
  private readonly sessionSecret = newId();
  private readonly sessionOperations = new Map<string, { digest: string; result: StartedSession | SessionMeetingRef | ResumedSession }>();
  private keys: Promise<{ privatePem: string; jwk: object & { kid: string } }> | null = null;
  private readonly now: () => number;
  private readonly fixedCode: string | undefined;
  private readonly tokenTtlSec: number;
  private readonly onCode: ((email: string, code: string) => void) | undefined;

  constructor(opts: MemoryCoreOptions = {}) {
    this.fixedCode = opts.fixedCode;
    this.onCode = opts.onCode;
    this.now = opts.now ?? Date.now;
    this.tokenTtlSec = opts.tokenTtlSec ?? 30 * 24 * 3600;
  }

  static normalize(email: string): string {
    return email.trim().toLowerCase();
  }

  allow(email: string): void { this.allowed.add(MemoryCore.normalize(email)); }
  disallow(email: string): void { this.allowed.delete(MemoryCore.normalize(email)); }
  /** Test helper: refuses the user's meetings regardless of the allow-list. */
  deny(userId: string): void { this.denied.add(userId); }
  /** Test helper: hides a catalog model from catalog(), as disabling it in the real core does. */
  disableModel(key: string): void { this.disabledModels.add(key); }
  lastCode(email: string): string | undefined { return this.codes.get(MemoryCore.normalize(email))?.code; }

  /** Looks up or creates the user of an allowed email (what a successful login does). */
  userByEmail(email: string): UserDto {
    const e = MemoryCore.normalize(email);
    let u = this.users.get(e);
    if (!u) {
      u = { id: newId(), email: e, role: 'user', createdAt: new Date(this.now()).toISOString() };
      this.users.set(e, u);
    }
    return u;
  }

  /** Signs a token of the user (created if needed) with the core's key; for tests, e.g. expired tokens. */
  async issueToken(email: string, o: { ttlSec?: number; nowSec?: number } = {}): Promise<string> {
    const { privatePem, jwk } = await this.keyPair();
    return signToken(privatePem, jwk.kid, this.userByEmail(email), o.ttlSec ?? this.tokenTtlSec,
      o.nowSec ?? Math.floor(this.now() / 1000));
  }

  private keyPair() { return (this.keys ??= generateKeyPair()); }
  private check(): void { if (this.failing) throw new CoreError('unavailable'); }

  async startLogin(email: string): Promise<void> {
    this.check();
    const e = MemoryCore.normalize(email);
    if (!this.allowed.has(e)) throw new CoreError('not_allowed');
    const prev = this.codes.get(e);
    if (prev && this.now() - prev.sentAt < CODE_RESEND_MS) throw new CoreError('code_already_sent');
    const code = this.fixedCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.codes.set(e, { code, sentAt: this.now(), wrong: 0 });
    if (this.fixedCode === undefined) this.onCode?.(e, code);
  }

  async confirmLogin(email: string, code: string): Promise<{ token: string; user: UserDto }> {
    this.check();
    const e = MemoryCore.normalize(email);
    if (!this.allowed.has(e)) throw new CoreError('not_allowed');
    const rec = this.codes.get(e);
    if (!rec) throw new CoreError('invalid_code');
    if (this.now() - rec.sentAt >= CODE_TTL_MS) { this.codes.delete(e); throw new CoreError('invalid_code'); }
    if (rec.wrong >= CODE_MAX_WRONG) throw new CoreError('invalid_code');
    if (rec.code !== code.trim()) { rec.wrong++; throw new CoreError('invalid_code'); }
    this.codes.delete(e);
    return { token: await this.issueToken(e), user: this.userByEmail(e) };
  }

  async jwks(): Promise<{ keys: object[] }> {
    this.check();
    return { keys: [(await this.keyPair()).jwk] };
  }

  async getLanguage(userId: string): Promise<string> { this.check(); return this.languages.get(userId) ?? 'ru'; }
  async setLanguage(userId: string, language: string): Promise<void> {
    this.check();
    if (language !== 'ru' && language !== 'en') throw new CoreError('invalid', 'Язык должен быть ru или en');
    this.languages.set(userId, language);
  }
  async getContext(userId: string): Promise<{ text: string; terms: string[] }> {
    this.check();
    return { text: this.contexts.get(userId) ?? '', terms: [] };
  }
  async setContextText(userId: string, t: string): Promise<void> {
    this.check();
    const clean = t.replaceAll('\u0000', '');
    if (clean.length > MAX_CONTEXT_CHARS) throw new CoreError('invalid', 'Контекст слишком длинный. Не больше 20 000 знаков');
    this.contexts.set(userId, clean);
  }
  async clearContext(userId: string): Promise<void> { this.check(); this.contexts.delete(userId); }

  async openMeeting(a: { userId: string; title: string }): Promise<Snapshot> {
    this.check();
    if (this.denied.has(a.userId)) throw new CoreError('access_denied');
    const known = [...this.users.values()].find((u) => u.id === a.userId);
    if (known && !this.allowed.has(known.email)) throw new CoreError('access_denied');
    for (const [id, m] of this.meetings) {
      if (m.open && m.snapshot.userId === a.userId) { m.open = false; this.closed.push([id, 'user']); }
    }
    const snapshot: Snapshot = {
      meetingId: newId(),
      userId: a.userId,
      language: await this.getLanguage(a.userId),
      context: await this.getContext(a.userId),
      models: {
        speech: { key: 'fake-speech', provider: 'fake', model: 'speech-model' },
        text: { primary: text('fake-smart'), fallbacks: [text('fake-fast'), text('fake-backup')] },
        vision: { primary: text('fake-vision'), fallbacks: [text('fake-vision-2'), text('fake-vision-3')] },
        fast: text('fake-fast'),
      },
      settings: { dualAnswer: false },
      ...this.snapshotOverrides,
    };
    this.meetings.set(snapshot.meetingId, { snapshot, open: true });
    return snapshot;
  }

  /** Fake-only counterpart of the account context read; no lifecycle side effects. */
  sessionContext(userId: string): { title: string | null; revision: string } {
    this.check();
    const context = this.contexts.get(userId) ?? '';
    return { title: context ? 'Контекст с сайта' : null,
      revision: createHash('sha256').update(JSON.stringify({ userId, context,
        language: this.languages.get(userId) ?? 'ru', overrides: this.snapshotOverrides,
        models: CATALOG.filter((m) => !this.disabledModels.has(m.key)) })).digest('base64url') };
  }

  async verifySessionCommandLease(a: { userId: string; meetingId: string; epoch: number; commandLease: string }): Promise<number> {
    this.checkSessionOwner(a.userId);
    return verifySessionLease(this.sessionSecret, a.commandLease, a.userId, `${a.meetingId}:${a.epoch}`, this.now());
  }
  async getActiveSession(userId: string): Promise<ActiveSession> {
    this.checkSessionOwner(userId);
    const mine = [...this.meetings.entries()].filter(([, m]) => m.snapshot.userId === userId);
    const entry = mine.find(([, m]) => m.open) ?? mine.at(-1);
    let meeting: SessionMeetingRef | null = null;
    if (entry) {
      const [id, rec] = entry;
      meeting = rec.session ? this.memorySessionRef(rec) : { meetingId: id, title: 'Встреча',
        startedAtUnixMs: 0, state: rec.open ? 'active' : 'closed', epoch: 0,
        contextRevision: '', commandLease: '', canContinue: false, canResume: false };
    }
    return { meeting, startCommandLease: this.sessionLease(userId, 'start') };
  }

  async startSession(a: StartSessionInput): Promise<StartedSession> {
    this.checkSessionOwner(a.userId);
    this.validSessionId(a.opId); this.validSessionId(a.runtimeId);
    if (a.replaceExpectedId !== undefined) this.validSessionId(a.replaceExpectedId);
    this.validateSessionLease(a.commandLease, a.userId, 'start');
    const key = `${a.userId}:${a.opId}`;
    const digest = JSON.stringify(['start', a.commandLease, a.contextRevision, a.replaceExpectedId ?? null]);
    const previous = this.sessionOperations.get(key);
    if (previous) {
      if (previous.digest !== digest) throw new CoreError('not_resumable');
      return structuredClone(previous.result as StartedSession);
    }
    const context = this.sessionContext(a.userId);
    if (context.revision !== a.contextRevision) throw new CoreError('not_resumable');
    const active = [...this.meetings.entries()].filter(([, m]) => m.open && m.snapshot.userId === a.userId);
    if (active.length > 1 || (active[0]?.[0] ?? null) !== (a.replaceExpectedId ?? null)) throw new CoreError('not_resumable');
    const id = newId();
    const snapshot: Snapshot = structuredClone({ meetingId: id, userId: a.userId,
      language: this.languages.get(a.userId) ?? 'ru', context: { text: this.contexts.get(a.userId) ?? '', terms: [] },
      models: { speech: { key: 'fake-speech', provider: 'fake', model: 'speech-model' },
        text: { primary: text('fake-smart'), fallbacks: [text('fake-fast'), text('fake-backup')] },
        vision: { primary: text('fake-vision'), fallbacks: [text('fake-vision-2'), text('fake-vision-3')] },
        fast: text('fake-fast') }, settings: { dualAnswer: false }, ...this.snapshotOverrides });
    // Test overrides may customize configuration but must never override the authenticated ownership/ID.
    snapshot.meetingId = id; snapshot.userId = a.userId;
    const ref: SessionMeetingRef = { meetingId: id, title: context.title ?? 'Встреча', startedAtUnixMs: this.now(),
      state: 'active', epoch: 1, contextRevision: context.revision,
      commandLease: this.sessionLease(a.userId, `${id}:1`), canContinue: false, canResume: true };
    if (active[0]) { active[0][1].open = false; this.closed.push([active[0][0], 'user']); }
    this.meetings.set(id, { snapshot, open: true, session: { ref, runtimeId: a.runtimeId } });
    const result: StartedSession = { meeting: ref, snapshot, runtimeId: a.runtimeId };
    this.sessionOperations.set(key, { digest, result: structuredClone(result) });
    return structuredClone(result);
  }

  async resumeSession(a: ResumeSessionInput): Promise<ResumedSession> {
    this.checkSessionOwner(a.userId);
    this.validSessionId(a.opId); this.validSessionId(a.meetingId); this.validSessionId(a.runtimeId);
    if (!Number.isSafeInteger(a.expectedEpoch) || a.expectedEpoch < 1 || a.expectedEpoch >= Number.MAX_SAFE_INTEGER
      || typeof a.contextRevision !== 'string' || !a.contextRevision) throw new CoreError('invalid');
    this.validateSessionLease(a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`);
    const key = `${a.userId}:${a.opId}`;
    const digest = JSON.stringify(['resume', a.meetingId, a.expectedEpoch, a.contextRevision, a.commandLease]);
    const previous = this.sessionOperations.get(key);
    if (previous) {
      if (previous.digest !== digest) throw new CoreError('not_resumable');
      return structuredClone(previous.result as ResumedSession);
    }
    const active = [...this.meetings.entries()].filter(([, m]) => m.open && m.snapshot.userId === a.userId);
    const rec = active[0]?.[1];
    if (active.length !== 1 || active[0]![0] !== a.meetingId || !rec?.session
      || rec.session.ref.epoch !== a.expectedEpoch || rec.session.ref.contextRevision !== a.contextRevision) throw new CoreError('not_resumable');
    const epoch = a.expectedEpoch + 1;
    rec.session = { runtimeId: a.runtimeId, ref: { ...rec.session.ref, epoch,
      commandLease: this.sessionLease(a.userId, `${a.meetingId}:${epoch}`), canContinue: false, canResume: true } };
    const events = this.events.filter((e) => e.meetingId === a.meetingId && ['utterance', 'request', 'answer'].includes(e.type))
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).slice(-RESUME_EVENTS);
    const result: ResumedSession = { meeting: this.memorySessionRef(rec), snapshot: structuredClone(rec.snapshot),
      events: structuredClone(events), runtimeId: a.runtimeId };
    this.sessionOperations.set(key, { digest, result: structuredClone(result) });
    return result;
  }

  async closeSessionRuntime(a: RuntimeCloseInput): Promise<{ closed: boolean }> {
    this.check();
    const rec = this.meetings.get(a.meetingId);
    if (!rec?.open || rec.snapshot.userId !== a.userId || rec.session?.ref.epoch !== a.expectedEpoch
      || rec.session.runtimeId !== a.runtimeId) return { closed: false };
    rec.open = false; this.closed.push([a.meetingId, a.reason]);
    return { closed: true };
  }

  async endSession(a: EndSessionInput): Promise<SessionMeetingRef> {
    this.checkSessionOwner(a.userId);
    this.validSessionId(a.opId); this.validSessionId(a.meetingId);
    if (!Number.isSafeInteger(a.expectedEpoch) || a.expectedEpoch < 1) throw new CoreError('invalid');
    this.validateSessionLease(a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`);
    const key = `${a.userId}:${a.opId}`;
    const digest = JSON.stringify(['end', a.meetingId, a.expectedEpoch, a.commandLease]);
    const previous = this.sessionOperations.get(key);
    if (previous) {
      if (previous.digest !== digest) throw new CoreError('not_resumable');
      return structuredClone(previous.result as SessionMeetingRef);
    }
    const rec = this.meetings.get(a.meetingId);
    if (!rec || rec.snapshot.userId !== a.userId) throw new CoreError('not_found');
    if (rec.session?.ref.epoch !== a.expectedEpoch) throw new CoreError('not_resumable');
    if (rec.open) { rec.open = false; this.closed.push([a.meetingId, 'user']); }
    const result = this.memorySessionRef(rec);
    this.sessionOperations.set(key, { digest, result: structuredClone(result) });
    return result;
  }

  private memorySessionRef(rec: MeetingRec): SessionMeetingRef {
    const ref = rec.session!.ref;
    return { ...ref, state: rec.open ? 'active' : 'closed', canContinue: false, canResume: rec.open,
      commandLease: this.sessionLease(rec.snapshot.userId, `${ref.meetingId}:${ref.epoch}`) };
  }
  private checkSessionOwner(userId: string): void {
    this.check();
    this.validSessionId(userId);
    const user = [...this.users.values()].find((u) => u.id === userId);
    if (this.denied.has(userId) || (user && !this.allowed.has(user.email))) throw new CoreError('access_denied');
  }
  private validSessionId(id: string): void {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new CoreError('invalid');
  }
  private sessionLease(owner: string, scope: string): string {
    const payload = Buffer.from(JSON.stringify({ owner, scope, expires: this.now() + 5 * 60_000, window: newId() })).toString('base64url');
    return `${payload}.${createHmac('sha256', this.sessionSecret).update(`desktop-command-v1.${payload}`).digest('base64url')}`;
  }
  private validateSessionLease(value: string, owner: string, scope: string): void {
    if (typeof value !== 'string' || value.length > 2048) throw new CoreError('not_resumable');
    const [payload, signature, extra] = value.split('.');
    if (!payload || !signature || extra !== undefined) throw new CoreError('not_resumable');
    const wanted = createHmac('sha256', this.sessionSecret).update(`desktop-command-v1.${payload}`).digest();
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new CoreError('not_resumable');
    let claims: { owner: string; scope: string; expires: number };
    try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims; }
    catch { throw new CoreError('not_resumable'); }
    if (claims.owner !== owner || claims.scope !== scope || !Number.isSafeInteger(claims.expires) || claims.expires <= this.now()) throw new CoreError('not_resumable');
  }

  async resumeMeeting(meetingId: string): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }> {
    this.check();
    const m = this.meetings.get(meetingId);
    if (!m || !m.open || m.session) throw new CoreError('not_resumable');
    const mine = this.events.filter((e) => e.meetingId === meetingId).sort((x, y) => x.at - y.at);
    const feed = mine.filter((e) => e.type === 'utterance' || e.type === 'request' || e.type === 'answer').slice(-RESUME_EVENTS);
    const state = (kind: string) => mine.filter((e) => e.type === 'service' && e.kind === kind).slice(-1);
    const events = [...feed, ...state('meeting_open'), ...state('auto_answer')].sort((x, y) => x.at - y.at);
    return { snapshot: m.snapshot, events };
  }

  async closeMeeting(meetingId: string, reason: 'user' | 'node'): Promise<void> {
    this.check();
    const m = this.meetings.get(meetingId);
    if (m?.session) return;
    if (m) m.open = false;
    this.closed.push([meetingId, reason]);
  }

  async pushEvents(events: MeetingEvent[]): Promise<void> {
    this.check();
    this.batches.push(events);
    for (const raw of events) {
      const e = JSON.parse(JSON.stringify(raw).replaceAll('\\u0000', '')) as MeetingEvent;
      const meeting = this.meetings.get(e.meetingId);
      if (!meeting || this.seenEventIds.has(e.id) || (meeting.session && e.epoch !== meeting.session.ref.epoch)) continue;
      this.seenEventIds.add(e.id);
      this.events.push(e);
    }
  }

  async pushLatency(samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void> {
    this.check();
    this.latency.push(...samples);
  }

  async saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }> {
    this.check();
    if (this.saveDelayMs > 0) await new Promise((r) => setTimeout(r, this.saveDelayMs));
    const ext = FILE_EXT[a.mime];
    if (!ext) throw new CoreError('invalid', 'Допустимы только изображения jpeg и png');
    if (a.data.length > MAX_FILE_BYTES) throw new CoreError('invalid', 'Файл слишком большой. Не больше 10 МБ');
    if (!this.meetings.has(a.meetingId)) throw new CoreError('not_found', 'Встреча не найдена');
    const key = `${a.meetingId}/${newId()}.${ext}`;
    this.files.set(key, a);
    return { key };
  }

  async catalog(): Promise<CatalogModelDto[]> {
    this.check();
    return CATALOG
      .map((m) => ({ ...m, fallbacks: [...m.fallbacks] }))
      .filter((m) => !this.disabledModels.has(m.key));
  }
}
