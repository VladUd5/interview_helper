import type { MeetingEvent } from './events.js';
import type { Snapshot, TextChoice } from './types.js';

/** Desktop account API. Revisions and cursors are opaque to clients. */
export interface DesktopContext {
  title: string | null;
  revision: string;
}

export interface DesktopContextResponse { context: DesktopContext }

export interface DesktopMeetingSummary {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  state: 'active' | 'closed';
}

export interface DesktopHistoryResponse {
  meetings: DesktopMeetingSummary[];
  nextCursor: string | null;
}

export interface DesktopHistoryDetailResponse {
  meeting: DesktopMeetingSummary;
  events: MeetingEvent[];
  nextCursor: string | null;
}

export const DESKTOP_SUMMARY_MAX_CHARS = 6_000;
export interface DesktopSummaryResult {
  state: 'not_applicable' | 'empty' | 'missing' | 'pending' | 'ready' | 'failed' | 'outdated';
  text?: string;
}
export interface DesktopSummaryScope { userId: string; meetingId: string }
export type DesktopSummaryClaim = { summary: DesktopSummaryResult }
  | { job: { token: string; language: Snapshot['language']; choice: TextChoice; source: string } };
export interface DesktopSummaryFinish extends DesktopSummaryScope { token: string; text: string | null }
