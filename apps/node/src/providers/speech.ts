import type { Lane } from '@ia/shared';

export type SpeechSignal =
  | { kind: 'draft'; text: string; speaker?: string }                  // the text is still changing
  | { kind: 'piece'; text: string; confidence: number; startSec: number; endSec: number; speaker?: string } // final piece
  | { kind: 'transcript'; text: string; startSec: number; endSec: number; firstWordMs?: number; speaker?: string } // immutable provider text, including its exact spacing
  | { kind: 'speech_ended'; endSec: number; turn?: number }                           // provisional silence; the turn may resume
  | { kind: 'speech_resumed'; turn: number; startSec: number }        // same turn resumed after provisional silence
  | { kind: 'turn_end'; text: string; startSec: number; endSec: number; confidence?: number; turn?: number; speaker?: string } // authoritative provider boundary
  | { kind: 'status'; state: 'connecting' | 'connected' | 'reconnecting' | 'unavailable'; rttMs?: number; lostAudioBytes?: number }
  | { kind: 'pause' }                                                  // the speaker went quiet (~200 ms)
  | { kind: 'utterance_end' }                                          // silence of ~1 s
  | { kind: 'closed'; error?: Error; billedMs?: number };              // connection closed; optional provider-reported billing duration

/** Audio is PCM 16 kHz mono 16 bit: 32 000 bytes per second. */
export interface SpeechStream {
  write(pcm: Buffer): void;
  close(): void;
  /** Immediate cutoff for revoked/expired authorization, without sending buffered audio. */
  abort?(): void;
}

/** startSec/endSec of a piece are positions in the audio sent over this connection. */
export interface SpeechOpen { lane: Lane; model: string; language: string; terms: string[]; diarize?: boolean; onSignal(s: SpeechSignal): void }
export interface SpeechProvider { readonly authoritativeTurns?: true; open(o: SpeechOpen): SpeechStream; shutdown?(): Promise<void> }
