import type { CatalogModelDto, Snapshot, UserDto } from './types.js';
import type { MeetingEvent } from './events.js';
import type { DesktopSummaryClaim, DesktopSummaryFinish, DesktopSummaryResult, DesktopSummaryScope } from './desktop-account.js';

export type CoreErrorCode = 'not_allowed' | 'code_already_sent' | 'invalid_code' | 'access_denied'
  | 'not_resumable' | 'not_found' | 'invalid' | 'unavailable';

export class CoreError extends Error {
  constructor(public code: CoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'CoreError';
  }
}

/** Additive desktop lifecycle; legacy methods retain their original semantics. */
export interface SessionMeetingRef {
  meetingId: string;
  title: string;
  startedAtUnixMs: number;
  state: 'active' | 'closed';
  epoch: number;
  contextRevision: string;
  commandLease: string;
  canContinue: boolean;
  canResume: boolean;
  speechModel?: string;
  textModel?: string;
  visionModel?: string;
}
export interface ActiveSession {
  meeting: SessionMeetingRef | null;
  startCommandLease: string;
}
export interface StartSessionInput {
  userId: string;
  commandLease: string;
  opId: string;
  contextRevision: string;
  replaceExpectedId?: string;
  /** Trusted node incarnation, never accepted from public RPC input. */
  runtimeId: string;
}
export interface StartedSession {
  meeting: SessionMeetingRef;
  snapshot: Snapshot;
  runtimeId: string;
}
export interface ResumeSessionInput {
  userId: string;
  meetingId: string;
  expectedEpoch: number;
  contextRevision: string;
  commandLease: string;
  opId: string;
  runtimeId: string;
}
export interface ResumedSession extends StartedSession { events: MeetingEvent[] }
export interface RuntimeCloseInput {
  userId: string; meetingId: string; expectedEpoch: number; runtimeId: string; reason: 'user' | 'node';
}
export interface EndSessionInput {
  userId: string;
  meetingId: string;
  expectedEpoch: number;
  commandLease: string;
  opId: string;
}

export interface TransportProbeSample { provider: string; rttMs: number | null; at: number }

export interface CoreApi {
  /** Node-local verification of a core-issued opaque meeting lease; returns server expiry. */
  verifySessionCommandLease?(a: { userId: string; meetingId: string; epoch: number; commandLease: string }): Promise<number>;
  resumeSession?(a: ResumeSessionInput): Promise<ResumedSession>;
  closeSessionRuntime?(a: RuntimeCloseInput): Promise<{ closed: boolean }>;
  getActiveSession?(userId: string, signal?: AbortSignal): Promise<ActiveSession>;
  startSession?(a: StartSessionInput): Promise<StartedSession>;
  endSession?(a: EndSessionInput): Promise<SessionMeetingRef>;
  claimDesktopSummary?(a: DesktopSummaryScope, signal?: AbortSignal): Promise<DesktopSummaryClaim>;
  finishDesktopSummary?(a: DesktopSummaryFinish, signal?: AbortSignal): Promise<DesktopSummaryResult>;
  startLogin(email: string, clientIp?: string): Promise<void>;
  confirmLogin(email: string, code: string, clientIp?: string): Promise<{ token: string; user: UserDto }>;
  jwks(): Promise<{ keys: object[] }>;
  getLanguage(userId: string): Promise<string>;
  setLanguage(userId: string, language: string): Promise<void>;
  getContext(userId: string): Promise<{ text: string; terms: string[] }>;
  setContextText(userId: string, text: string): Promise<void>;
  clearContext(userId: string): Promise<void>;
  openMeeting(a: { userId: string; title: string }): Promise<Snapshot>;
  resumeMeeting(meetingId: string): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }>;
  closeMeeting(meetingId: string, reason: 'user' | 'node'): Promise<void>;
  pushEvents(events: MeetingEvent[]): Promise<void>;
  pushLatency(samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void>;
  pushTransportProbes?(samples: TransportProbeSample[]): Promise<void>;
  saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }>;
  catalog(): Promise<CatalogModelDto[]>;
}
