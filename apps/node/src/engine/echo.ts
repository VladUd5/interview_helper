import { normalizeText } from './detector.js';

export const ECHO_WINDOW_MS = 6_000;
export const SINGLE_WORD_ECHO_WINDOW_MS = 3_500;
export const ECHO_TOKEN_OVERLAP = 0.65;
export const REVERSE_ECHO_WINDOW_MS = 2_500;
export const REVERSE_ECHO_TOKEN_OVERLAP = 0.85;

const ECHO_HISTORY_LIMIT = 8;
const MIN_ECHO_CHARS = 3;
const MIN_FUZZY_TOKEN_LEN = 4;
const MIN_PREFIX_MATCH_LEN = 4;
const FUZZY_SIMILARITY_THRESHOLD = 0.75;
const REVERSE_SINGLE_WORD_MAX_MS = 1_500;
const WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

export interface EchoSuppressorOptions {
  windowMs?: number;
  singleWordWindowMs?: number;
  tokenOverlap?: number;
  reverseEnabled?: boolean;
  reverseWindowMs?: number;
  reverseTokenOverlap?: number;
}

interface EchoEntry {
  normalized: string;
  clean: string;
  tokens: string[];
  tokenSet: Set<string>;
  isQuestion: boolean;
  at: number;
}

function extractWords(normalized: string): string[] {
  const matches = normalized.match(WORD_RE);
  if (!matches) return [];
  const out: string[] = [];
  for (const raw of matches) {
    const clean = raw.replace(/’/gu, "'").replace(/ё/gu, 'е');
    if (clean.length >= 2) out.push(clean);
  }
  return out;
}

function cleanPhrase(normalized: string): string {
  return extractWords(normalized).join(' ');
}

function containsWholePhrase(haystackClean: string, needleClean: string): boolean {
  if (!haystackClean || !needleClean) return false;
  return ` ${haystackClean} `.includes(` ${needleClean} `);
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  const prev = new Array<number>(lb + 1);
  const curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= lb; j++) prev[j] = curr[j]!;
  }
  return prev[lb]!;
}

/**
 * Returns true if `word` matches `refWord` either exactly or via bounded fuzzy
 * matching (shared morphological stem/prefix or small edit distance for >= 4 chars).
 */
function wordsMatch(word: string, refWord: string, strict = false): boolean {
  if (word === refWord) return true;
  if (word.length < MIN_FUZZY_TOKEN_LEN || refWord.length < MIN_FUZZY_TOKEN_LEN) return false;

  const minLen = Math.min(word.length, refWord.length);
  const maxLen = Math.max(word.length, refWord.length);
  const lenDiff = maxLen - minLen;

  // Inflection / distorted ending match (e.g. "транзакциями" vs "транзакциях", "сборщик" vs "сборщика").
  if (!strict && minLen >= 5 && lenDiff <= 3) {
    const prefix = commonPrefixLen(word, refWord);
    if (prefix >= MIN_PREFIX_MATCH_LEN && prefix >= maxLen - 2) return true;
  }

  // Normalized Levenshtein similarity for minor STT phonetic artifacts.
  const threshold = strict ? 0.82 : FUZZY_SIMILARITY_THRESHOLD;
  const maxAllowedDist = Math.floor((1 - threshold) * maxLen);
  if (maxAllowedDist < 1 || lenDiff > maxAllowedDist) return false;
  const dist = levenshteinBounded(word, refWord, maxAllowedDist);
  return dist <= maxAllowedDist;
}

function tokenOverlapRatio(candidateTokens: string[], refSet: Set<string>, refList: string[], strict = false): number {
  if (candidateTokens.length === 0 || refList.length === 0) return 0;
  let hits = 0;
  for (const word of candidateTokens) {
    if (refSet.has(word)) {
      hits++;
      continue;
    }
    if (word.length >= MIN_FUZZY_TOKEN_LEN && refList.some((rw) => wordsMatch(word, rw, strict))) {
      hits++;
    }
  }
  return hits / candidateTokens.length;
}

function makeEntry(rawText: string, normalized: string, at: number): EchoEntry {
  const tokens = extractWords(normalized);
  return {
    normalized,
    clean: tokens.join(' '),
    tokens,
    tokenSet: new Set(tokens),
    isQuestion: /\?[\s"')\]]*$/u.test(rawText.trim()),
    at,
  };
}

/**
 * Tracks recent interviewer (`them`) and candidate (`me`) utterances to suppress
 * acoustic echo (`them -> me`) and strict reverse cross-bleed (`me -> them`).
 */
export class EchoSuppressor {
  private readonly recentThem: EchoEntry[] = [];
  private readonly recentMe: EchoEntry[] = [];
  private readonly windowMs: number;
  private readonly singleWordWindowMs: number;
  private readonly tokenOverlap: number;
  private readonly reverseEnabled: boolean;
  private readonly reverseWindowMs: number;
  private readonly reverseTokenOverlap: number;

  constructor(options: EchoSuppressorOptions = {}) {
    this.windowMs = options.windowMs ?? ECHO_WINDOW_MS;
    this.singleWordWindowMs = options.singleWordWindowMs ?? SINGLE_WORD_ECHO_WINDOW_MS;
    this.tokenOverlap = options.tokenOverlap ?? ECHO_TOKEN_OVERLAP;
    this.reverseEnabled = options.reverseEnabled ?? true;
    this.reverseWindowMs = options.reverseWindowMs ?? REVERSE_ECHO_WINDOW_MS;
    this.reverseTokenOverlap = options.reverseTokenOverlap ?? REVERSE_ECHO_TOKEN_OVERLAP;
  }

  recordThem(text: string, now = Date.now()): void {
    const normalized = normalizeText(text);
    if (!normalized) return;
    this.pruneThem(now);
    const last = this.recentThem.at(-1);
    if (last && last.normalized === normalized) {
      last.at = now;
      return;
    }
    this.recentThem.push(makeEntry(text, normalized, now));
    if (this.recentThem.length > ECHO_HISTORY_LIMIT) this.recentThem.shift();
  }

  recordMe(text: string, now = Date.now()): void {
    if (!this.reverseEnabled) return;
    const normalized = normalizeText(text);
    if (!normalized) return;
    this.pruneMe(now);
    const last = this.recentMe.at(-1);
    if (last && last.normalized === normalized) {
      last.at = now;
      return;
    }
    this.recentMe.push(makeEntry(text, normalized, now));
    if (this.recentMe.length > ECHO_HISTORY_LIMIT) this.recentMe.shift();
  }

  isEcho(meText: string, openThemText = '', now = Date.now()): boolean {
    const normalizedMe = normalizeText(meText);
    if (normalizedMe.length < MIN_ECHO_CHARS) return false;
    this.pruneThem(now);

    const candidates: EchoEntry[] = [...this.recentThem];
    const openNormalized = normalizeText(openThemText);
    if (openNormalized.length >= MIN_ECHO_CHARS) {
      candidates.push(makeEntry(openThemText, openNormalized, now));
    }
    if (candidates.length === 0) return false;

    const meTokens = extractWords(normalizedMe);
    const meClean = meTokens.join(' ');
    if (!meClean && normalizedMe.length < MIN_ECHO_CHARS) return false;

    // Check individual recent `them` utterances and open draft first.
    for (const ref of candidates) {
      const ageMs = now - ref.at;
      if (meTokens.length === 0) {
        if (ageMs <= this.singleWordWindowMs && ref.normalized === normalizedMe) return true;
        continue;
      }
      if (meTokens.length === 1) {
        if (ageMs <= this.singleWordWindowMs) {
          const single = meTokens[0]!;
          if (ref.tokenSet.has(single)) return true;
          if (single.length >= 5 && ref.tokens.some((rw) => wordsMatch(single, rw))) return true;
        }
        continue;
      }
      if (containsWholePhrase(ref.clean, meClean)) return true;
      if (tokenOverlapRatio(meTokens, ref.tokenSet, ref.tokens) >= this.tokenOverlap) return true;
    }

    // Check combined recent window in case STT split or merged chunks differently across lanes.
    if (meTokens.length >= 2 && candidates.length > 1) {
      const combinedSet = new Set<string>();
      const combinedList: string[] = [];
      for (const ref of candidates) {
        for (const token of ref.tokens) {
          if (!combinedSet.has(token)) {
            combinedSet.add(token);
            combinedList.push(token);
          }
        }
      }
      if (tokenOverlapRatio(meTokens, combinedSet, combinedList) >= this.tokenOverlap) return true;
    }

    return false;
  }

  /**
   * Conservative check for reverse cross-bleed (`me -> them`) when both channels are active.
   * Uses a shorter window and higher overlap threshold so genuine interviewer questions
   * or short follow-up clarifications are never suppressed.
   */
  isReverseEcho(themText: string, openMeText = '', now = Date.now()): boolean {
    if (!this.reverseEnabled) return false;
    const normalizedThem = normalizeText(themText);
    if (normalizedThem.length < MIN_ECHO_CHARS) return false;
    this.pruneMe(now);

    const candidates: EchoEntry[] = [...this.recentMe];
    const openNormalized = normalizeText(openMeText);
    if (openNormalized.length >= MIN_ECHO_CHARS) {
      candidates.push(makeEntry(openMeText, openNormalized, now));
    }
    if (candidates.length === 0) return false;

    const themTokens = extractWords(normalizedThem);
    const themClean = cleanPhrase(normalizedThem);
    if (themTokens.length === 0) return false;
    const themIsQuestion = /\?[\s"')\]]*$/u.test(themText.trim());

    for (const ref of candidates) {
      const ageMs = now - ref.at;
      if (ageMs > this.reverseWindowMs) continue;

      // Never suppress a short clarifying question from the interviewer (e.g. "Использовал Redis?")
      // unless almost the entire candidate phrase bled across or the candidate phrase itself was a question.
      if (themIsQuestion && !ref.isQuestion && themTokens.length < Math.max(4, Math.ceil(ref.tokens.length * 0.65))) {
        continue;
      }

      if (themTokens.length === 1) {
        const word = themTokens[0]!;
        if (!themIsQuestion && word.length >= 6 && ageMs <= Math.min(REVERSE_SINGLE_WORD_MAX_MS, this.reverseWindowMs) && ref.tokenSet.has(word)) {
          return true;
        }
        continue;
      }

      if (themTokens.length === 2) {
        if (!themIsQuestion && themClean.length >= 6 && containsWholePhrase(ref.clean, themClean)) {
          return true;
        }
        continue;
      }

      if (containsWholePhrase(ref.clean, themClean)) return true;
      if (tokenOverlapRatio(themTokens, ref.tokenSet, ref.tokens, true) >= this.reverseTokenOverlap) {
        return true;
      }
    }

    return false;
  }

  private pruneThem(now: number): void {
    while (this.recentThem.length > 0 && now - this.recentThem[0]!.at > this.windowMs) {
      this.recentThem.shift();
    }
  }

  private pruneMe(now: number): void {
    while (this.recentMe.length > 0 && now - this.recentMe[0]!.at > this.reverseWindowMs) {
      this.recentMe.shift();
    }
  }
}
