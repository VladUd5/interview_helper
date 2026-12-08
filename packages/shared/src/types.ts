export type Lane = 'me' | 'them';
export type Verdict = 'question' | 'not_question' | 'unsure';
export type Reasoning = 'off' | 'low' | 'medium' | 'high';
export type RequestKind = 'auto' | 'ask' | 'text' | 'screenshot';
export type AnswerOutcome = 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed';

export interface TextModel { key: string; provider: string; model: string; reasoning: Reasoning; firstTokenDeadlineMs: number }
export interface TextChoice { primary: TextModel; fallbacks: [TextModel, TextModel] }
export interface SpeechModel { key: string; provider: string; model: string }

export interface Snapshot {
  meetingId: string; userId: string;
  language: string;
  context: { text: string; terms: string[] };
  models: { speech: SpeechModel; text: TextChoice; vision: TextChoice; fast: TextModel };
  settings: { dualAnswer: boolean };
}

/** Answer timestamps, epoch milliseconds by the node clock. */
export interface AnswerMarks {
  speechEnd?: number; pause?: number; decision?: number; request?: number;
  modelFirst?: number; firstTokenMs?: number; confirm?: number; clientFirst?: number; end?: number;
}

export interface UserDto { id: string; email: string; role: 'user' | 'admin'; createdAt: string }
export interface CatalogModelDto {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  reasoning: Reasoning; features: string[]; fallbacks: string[]; firstTokenDeadlineMs: number; enabled: boolean;
  medianFirstTokenMs: number | null;
}
