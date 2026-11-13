import type { CatalogModelDto, Snapshot, UserDto } from './types.js';
import type { MeetingEvent } from './events.js';

export type CoreErrorCode = 'not_allowed' | 'code_already_sent' | 'invalid_code' | 'access_denied'
  | 'not_resumable' | 'not_found' | 'invalid' | 'unavailable';

export class CoreError extends Error {
  constructor(public code: CoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'CoreError';
  }
}

export interface CoreApi {
  startLogin(email: string): Promise<void>;
  confirmLogin(email: string, code: string): Promise<{ token: string; user: UserDto }>;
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
  saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }>;
  catalog(): Promise<CatalogModelDto[]>;
}
