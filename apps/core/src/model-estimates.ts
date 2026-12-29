export type UserReasoningEffort = 'off' | 'low' | 'medium';

export interface ModelEstimate {
  supportedEfforts: readonly UserReasoningEffort[];
  estimatedTtftMs: Record<UserReasoningEffort, number>;
}

/**
 * Estimated TTFT (ms) from public benchmarks (Artificial Analysis / OpenRouter / vendor docs),
 * without running live inference probes.
 */
const MODEL_ESTIMATES: Record<string, ModelEstimate> = {
  'openai/gpt-oss-120b': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 450, low: 450, medium: 1100 },
  },
  'deepseek/deepseek-v4.1-flash': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 350, low: 850, medium: 1600 },
  },
  'anthropic/claude-haiku-5.5': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 450, low: 950, medium: 2100 },
  },
  'openai/gpt-6-luna': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 500, low: 1100, medium: 2400 },
  },
  'google/gemini-3.8-flash': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 600, low: 600, medium: 1500 },
  },
  'openai/gpt-4.1-mini': {
    supportedEfforts: ['off'],
    estimatedTtftMs: { off: 650, low: 650, medium: 650 },
  },
  'qwen/qwen3.8-omni-flash': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 900, low: 1600, medium: 2900 },
  },
  'x-ai/grok-4.3': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 1000, low: 1800, medium: 3200 },
  },
  'anthropic/claude-sonnet-5.6': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 1400, low: 1400, medium: 3200 },
  },
  'openai/gpt-6-sol': {
    supportedEfforts: ['off', 'low', 'medium'],
    estimatedTtftMs: { off: 1200, low: 2400, medium: 4500 },
  },
};

export function getModelEstimate(modelId: string): ModelEstimate | null {
  return Object.hasOwn(MODEL_ESTIMATES, modelId) ? MODEL_ESTIMATES[modelId]! : null;
}

export function normalizeReasoningEffort(modelId: string, requested: UserReasoningEffort): UserReasoningEffort {
  const est = getModelEstimate(modelId);
  if (!est) return requested;
  if (est.supportedEfforts.includes(requested)) return requested;
  if (requested === 'off' && est.supportedEfforts.includes('low')) return 'low';
  if (requested === 'medium' && est.supportedEfforts.includes('low')) return 'low';
  return est.supportedEfforts[0]!;
}
