import type { Reasoning } from '@ia/shared';

export type ChatPart = { type: 'text'; text: string } | { type: 'image'; mime: 'image/jpeg' | 'image/png'; data: Buffer };
export interface ChatMessage { role: 'user' | 'assistant'; parts: ChatPart[] }
export interface TextRequest { model: string; reasoning: Reasoning; system: string; messages: ChatMessage[]; maxTokens?: number; signal: AbortSignal }
export type TextEvent = { type: 'delta'; text: string } | { type: 'usage'; in: number; out: number; cost?: number };
export interface TextAnswerSections { short: string; detail: string }
export interface TextProvider {
  stream(req: TextRequest): AsyncIterable<TextEvent>;
  answerSections?(req: TextRequest): Promise<TextAnswerSections>;
  warm?(): Promise<void>;
  transportProbe?(): Promise<{ rttMs: number | null; at: number }>;
}
/** Throws for an unknown provider name. */
export type TextProviders = (provider: string) => TextProvider;
