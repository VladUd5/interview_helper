import { normalizeText } from './detector.js';

export const ECHO_WINDOW_MS = 6_000;
export const SINGLE_WORD_ECHO_WINDOW_MS = 3_500;
const ECHO_HISTORY_LIMIT = 8;
const ECHO_TOKEN_OVERLAP = 0.65;
const MIN_ECHO_CHARS = 3;

interface EchoEntry {
  normalized: string;
  tokens: Set<string>;
  at: number;
}

function tokenize(normalized: string): Set<string> {
  const words = normalized.split(/\s+/).filter((w) => w.length >= 2);
  return new Set(words);
}

function tokenOverlapRatio(candidate: Set<string>, reference: Set<string>): number {
  if (candidate.size === 0 || reference.size === 0) return 0;
  let hits = 0;
  for (const word of candidate) {
    if (reference.has(word)) hits++;
  }
  return hits / candidate.size;
}

/**
 * Tracks recent interviewer (`them`) utterances and suppresses acoustic echo
 * bleeding from speakers into the user's microphone (`me`) lane.
 */
export class EchoSuppressor {
  private readonly recent: EchoEntry[] = [];

  recordThem(text: string, now = Date.now()): void {
    const normalized = normalizeText(text);
    if (!normalized) return;
    this.prune(now);
    this.recent.push({ normalized, tokens: tokenize(normalized), at: now });
    if (this.recent.length > ECHO_HISTORY_LIMIT) this.recent.shift();
  }

  isEcho(meText: string, openThemText = '', now = Date.now()): boolean {
    const normalizedMe = normalizeText(meText);
    if (normalizedMe.length < MIN_ECHO_CHARS) return false;
    this.prune(now);

    const candidates: EchoEntry[] = [...this.recent];
    const openNormalized = normalizeText(openThemText);
    if (openNormalized.length >= MIN_ECHO_CHARS) {
      candidates.push({ normalized: openNormalized, tokens: tokenize(openNormalized), at: now });
    }
    if (candidates.length === 0) return false;

    const meTokens = tokenize(normalizedMe);

    // Check individual recent `them` utterances and open draft first.
    for (const ref of candidates) {
      const ageMs = now - ref.at;
      if (meTokens.size <= 1) {
        if (ageMs <= SINGLE_WORD_ECHO_WINDOW_MS && (ref.normalized === normalizedMe || ref.normalized.includes(normalizedMe))) {
          return true;
        }
        continue;
      }
      if (ref.normalized.includes(normalizedMe)) return true;
      if (tokenOverlapRatio(meTokens, ref.tokens) >= ECHO_TOKEN_OVERLAP) return true;
    }

    // Check combined recent window in case STT split or merged chunks differently across lanes.
    if (meTokens.size >= 2 && candidates.length > 1) {
      const combinedTokens = new Set<string>();
      for (const ref of candidates) {
        for (const token of ref.tokens) combinedTokens.add(token);
      }
      if (tokenOverlapRatio(meTokens, combinedTokens) >= ECHO_TOKEN_OVERLAP) return true;
    }

    return false;
  }

  private prune(now: number): void {
    while (this.recent.length > 0 && now - this.recent[0]!.at > ECHO_WINDOW_MS) {
      this.recent.shift();
    }
  }
}
