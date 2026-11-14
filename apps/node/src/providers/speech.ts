import type { Lane } from '@ia/shared';

export type SpeechSignal =
  | { kind: 'draft'; text: string }                                    // the text is still changing
  | { kind: 'piece'; text: string; confidence: number; startSec: number; endSec: number }   // final piece
  | { kind: 'pause' }                                                  // the speaker went quiet (~200 ms)
  | { kind: 'utterance_end' }                                          // silence of ~1 s
  | { kind: 'closed'; error?: Error };                                 // connection closed

/** Audio is PCM 16 kHz mono 16 bit: 32 000 bytes per second. */
export interface SpeechStream { write(pcm: Buffer): void; close(): void }

/** startSec/endSec of a piece are positions in the audio sent over this connection. */
export interface SpeechOpen { lane: Lane; model: string; language: string; terms: string[]; onSignal(s: SpeechSignal): void }
export interface SpeechProvider { open(o: SpeechOpen): SpeechStream }
