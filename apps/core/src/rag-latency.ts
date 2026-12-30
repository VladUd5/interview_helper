export const MAX_EFFECTIVE_CONTEXT_CHARS = 20_000;
export const MAX_EFFECTIVE_RAG_CHARS = 4_800;
export const MAX_RAG_FRAGMENTS_PER_PROMPT = 4;
export const MAX_RAG_FRAGMENT_CHARS = 1_200;
export const LEXICAL_SEARCH_OVERHEAD_MS = 15;
export const SEMANTIC_SEARCH_OVERHEAD_MS = 55;
export const CHARS_PER_TOKEN = 3.5;
export const PREFILL_MS_PER_1K_CHARS = 35;
export const LOW_LATENCY_IMPACT_MAX_MS = 250;
export const MEDIUM_LATENCY_IMPACT_MAX_MS = 600;

export type RagLatencyLevel = 'low' | 'medium' | 'high';

export interface RagLatencyInput {
  contextChars: number;
  readyDocuments: number;
  readyFragments: number;
  readyChars: number;
  semanticEnabled: boolean;
  baseTtftMs?: number | null;
}

export interface RagLatencyEstimate {
  searchOverheadMs: number;
  effectiveRagChars: number;
  effectiveContextChars: number;
  estimatedPromptTokens: number;
  prefillOverheadMs: number;
  addedLatencyMs: number;
  level: RagLatencyLevel;
  levelLabel: string;
  totalEstimatedTtftMs: number | null;
}

const LEVEL_LABELS: Record<RagLatencyLevel, string> = {
  low: 'Минимальное влияние',
  medium: 'Умеренное влияние',
  high: 'Заметное влияние',
};

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Deterministic estimate of how active meeting context and ready RAG documents
 * affect time-to-first-token (TTFT).
 */
export function estimateRagLatencyImpact(input: RagLatencyInput): RagLatencyEstimate {
  const readyDocuments = clampNonNegativeInt(input.readyDocuments);
  const readyFragments = clampNonNegativeInt(input.readyFragments);
  const readyChars = clampNonNegativeInt(input.readyChars);
  const rawContextChars = clampNonNegativeInt(input.contextChars);

  const searchOverheadMs = readyDocuments === 0
    ? 0
    : (input.semanticEnabled ? SEMANTIC_SEARCH_OVERHEAD_MS : LEXICAL_SEARCH_OVERHEAD_MS);

  const effectiveRagChars = readyDocuments === 0
    ? 0
    : Math.min(
      readyChars,
      Math.min(readyFragments, MAX_RAG_FRAGMENTS_PER_PROMPT) * MAX_RAG_FRAGMENT_CHARS,
      MAX_EFFECTIVE_RAG_CHARS,
    );

  const effectiveContextChars = Math.max(0, Math.min(rawContextChars, MAX_EFFECTIVE_CONTEXT_CHARS));
  const totalAddedChars = effectiveContextChars + effectiveRagChars;
  const estimatedPromptTokens = Math.round(totalAddedChars / CHARS_PER_TOKEN);
  const prefillOverheadMs = Math.round((totalAddedChars / 1_000) * PREFILL_MS_PER_1K_CHARS);
  const addedLatencyMs = searchOverheadMs + prefillOverheadMs;

  const level: RagLatencyLevel = addedLatencyMs < LOW_LATENCY_IMPACT_MAX_MS
    ? 'low'
    : addedLatencyMs <= MEDIUM_LATENCY_IMPACT_MAX_MS
      ? 'medium'
      : 'high';

  const baseTtftMs = input.baseTtftMs != null && Number.isFinite(input.baseTtftMs) && input.baseTtftMs >= 0
    ? Math.round(input.baseTtftMs)
    : null;

  return {
    searchOverheadMs,
    effectiveRagChars,
    effectiveContextChars,
    estimatedPromptTokens,
    prefillOverheadMs,
    addedLatencyMs,
    level,
    levelLabel: LEVEL_LABELS[level],
    totalEstimatedTtftMs: baseTtftMs !== null ? baseTtftMs + addedLatencyMs : null,
  };
}
