export const EMBEDDING_MODEL_ID = 'text-embedding-3-small';
export const EMBEDDING_DIMENSIONS = 256;
export const GETAPI_RU_EMBEDDINGS_URL = 'https://api.getapi.ru/v1/embeddings';
export const MAX_EMBEDDING_BATCH_SIZE = 16;
export const MAX_EMBEDDING_INPUT_CHARS = 2_000;
export const MAX_EMBEDDING_RESPONSE_BYTES = 1_048_576;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 10_000;
export const DEFAULT_EMBEDDING_CONCURRENCY = 2;
export const DEFAULT_MAX_REQUESTS_PER_DAY = 10_000;
export const DEFAULT_MAX_TOKENS_PER_DAY = 2_000_000;
export const DEFAULT_MAX_COST_MICROS_PER_DAY = 100_000; // $0.10 equivalent default cap
export const DEFAULT_COST_MICROS_PER_MILLION_TOKENS = 20_000; // $0.02 / 1M tokens

const MIN_VECTOR_NORM = 1e-12;

export type EmbeddingRoute = 'getapi-ru' | 'loopback';

export type EmbeddingErrorCode =
  | 'embedding_disabled'
  | 'embedding_network_blocked'
  | 'embedding_budget_exceeded'
  | 'embedding_timeout'
  | 'embedding_aborted'
  | 'embedding_rate_limited'
  | 'embedding_transient'
  | 'embedding_auth_failed'
  | 'embedding_bad_request'
  | 'embedding_redirect_rejected'
  | 'embedding_response_too_large'
  | 'embedding_invalid_response';

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly transient: boolean;
  readonly ambiguous: boolean;

  constructor(
    code: EmbeddingErrorCode,
    message: string,
    opts?: { transient?: boolean; ambiguous?: boolean },
  ) {
    super(message);
    this.name = 'EmbeddingError';
    this.code = code;
    this.transient = opts?.transient ?? false;
    this.ambiguous = opts?.ambiguous ?? false;
  }
}

export interface EmbeddingBudgetLimits {
  maxRequestsPerDay: number;
  maxTokensPerDay: number;
  maxCostMicrosPerDay: number;
  costMicrosPerMillionTokens: number;
}

export interface EmbeddingConfig extends EmbeddingBudgetLimits {
  enabled: boolean;
  route: EmbeddingRoute;
  apiKey: string;
  loopbackUrl?: string;
  model: string;
  dimensions: number;
  modelKey: string;
  timeoutMs: number;
  maxConcurrency: number;
  maxResponseBytes: number;
  allowNetwork: boolean;
}

export interface EmbeddingUsage {
  promptTokens?: number;
  totalTokens?: number;
}

export interface EmbeddingResult {
  vectors: number[][];
  modelKey: string;
  usage?: EmbeddingUsage;
}

export interface EmbeddingCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  // Recheck the paid permit at dispatch, after waiting for a transport slot.
  beforeDispatch?: () => Promise<void>;
  onDispatch?: () => void;
}

export interface EmbeddingProvider {
  readonly enabled: boolean;
  readonly reportsDispatch?: true;
  readonly modelKey: string;
  readonly dimensions: number;
  readonly maxBatchSize: number;
  readonly budgetLimits: EmbeddingBudgetLimits;
  embed(inputs: readonly string[], options?: EmbeddingCallOptions): Promise<EmbeddingResult>;
  close(): void;
}

export function buildEmbeddingModelKey(route: EmbeddingRoute, model = EMBEDDING_MODEL_ID, dimensions = EMBEDDING_DIMENSIONS): string {
  return `${route}:${model}:${dimensions}`;
}

/** Conservative token estimate (safe for Cyrillic UTF-8 text where BPE averages ~2 chars/token). */
export function estimateEmbeddingTokens(texts: readonly string[]): number {
  let total = 0;
  for (const text of texts) {
    total += Math.max(1, Math.ceil(Math.min(text.length, MAX_EMBEDDING_INPUT_CHARS) / 2));
  }
  return total;
}

export function estimateEmbeddingCostMicros(
  tokens: number,
  costMicrosPerMillionTokens = DEFAULT_COST_MICROS_PER_MILLION_TOKENS,
): number {
  if (tokens <= 0 || costMicrosPerMillionTokens <= 0) return 0;
  return Math.max(1, Math.ceil((tokens * costMicrosPerMillionTokens) / 1_000_000));
}

/** Strictly allows only numeric-loopback HTTP(S) OpenAI-compatible embeddings endpoints. */
export function validateLoopbackEndpoint(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new EmbeddingError('embedding_bad_request', 'Invalid loopback embedding URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EmbeddingError('embedding_bad_request', 'Loopback embedding URL must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new EmbeddingError('embedding_bad_request', 'Loopback embedding URL must not contain credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') {
    throw new EmbeddingError('embedding_bad_request', 'Loopback embedding URL must target numeric loopback 127.0.0.1 or [::1]');
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    throw new EmbeddingError('embedding_bad_request', 'Loopback embedding URL must include an explicit path');
  }
  return parsed.toString();
}

export function validateEmbeddingVector(raw: unknown, expectedDimensions = EMBEDDING_DIMENSIONS): number[] {
  if (!Array.isArray(raw) || raw.length !== expectedDimensions) {
    throw new EmbeddingError('embedding_invalid_response', 'Invalid embedding vector length');
  }
  let normSq = 0;
  const vector = new Array<number>(expectedDimensions);
  for (let i = 0; i < expectedDimensions; i += 1) {
    const value = raw[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new EmbeddingError('embedding_invalid_response', 'Embedding vector contains non-finite value');
    }
    vector[i] = value;
    normSq += value * value;
  }
  if (!Number.isFinite(normSq) || Math.sqrt(normSq) <= MIN_VECTOR_NORM) {
    throw new EmbeddingError('embedding_invalid_response', 'Embedding vector has zero norm');
  }
  return vector;
}

export function formatPgVector(vector: readonly number[], expectedDimensions = EMBEDDING_DIMENSIONS): string {
  const valid = validateEmbeddingVector(vector, expectedDimensions);
  return `[${valid.join(',')}]`;
}

function parseBool(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parseIntBound(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function isTestEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === 'test';
}

export function loadEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const routeRaw = env.RAG_EMBEDDING_ROUTE?.trim().toLowerCase();
  const route: EmbeddingRoute = routeRaw === 'loopback' ? 'loopback' : 'getapi-ru';
  const enabled = parseBool(env.RAG_EMBEDDING_ENABLED);
  const apiKey = env.RAG_EMBEDDING_API_KEY?.trim() ?? '';
  const loopbackUrl = env.RAG_EMBEDDING_LOOPBACK_URL?.trim() || undefined;
  const allowNetwork = isTestEnv(env) ? parseBool(env.RAG_EMBEDDING_ALLOW_NETWORK_IN_TEST) : true;

  return {
    enabled,
    route,
    apiKey,
    loopbackUrl,
    model: EMBEDDING_MODEL_ID,
    dimensions: EMBEDDING_DIMENSIONS,
    modelKey: buildEmbeddingModelKey(route, EMBEDDING_MODEL_ID, EMBEDDING_DIMENSIONS),
    timeoutMs: parseIntBound(env.RAG_EMBEDDING_TIMEOUT_MS, DEFAULT_EMBEDDING_TIMEOUT_MS, 500, 60_000),
    maxConcurrency: parseIntBound(env.RAG_EMBEDDING_MAX_CONCURRENCY, DEFAULT_EMBEDDING_CONCURRENCY, 1, 8),
    maxResponseBytes: parseIntBound(env.RAG_EMBEDDING_MAX_RESPONSE_BYTES, MAX_EMBEDDING_RESPONSE_BYTES, 4_096, 4 * 1_048_576),
    maxRequestsPerDay: parseIntBound(env.RAG_EMBEDDING_MAX_REQUESTS_PER_DAY, DEFAULT_MAX_REQUESTS_PER_DAY, 0, 1_000_000),
    maxTokensPerDay: parseIntBound(env.RAG_EMBEDDING_MAX_TOKENS_PER_DAY, DEFAULT_MAX_TOKENS_PER_DAY, 0, 1_000_000_000),
    maxCostMicrosPerDay: parseIntBound(env.RAG_EMBEDDING_MAX_COST_MICROS_PER_DAY, DEFAULT_MAX_COST_MICROS_PER_DAY, 0, 1_000_000_000),
    costMicrosPerMillionTokens: parseIntBound(
      env.RAG_EMBEDDING_COST_MICROS_PER_MILLION_TOKENS,
      DEFAULT_COST_MICROS_PER_MILLION_TOKENS,
      0,
      10_000_000,
    ),
    allowNetwork,
  };
}

export function createDisabledEmbeddingProvider(modelKey = buildEmbeddingModelKey('getapi-ru')): EmbeddingProvider {
  const budgetLimits: EmbeddingBudgetLimits = {
    maxRequestsPerDay: 0,
    maxTokensPerDay: 0,
    maxCostMicrosPerDay: 0,
    costMicrosPerMillionTokens: DEFAULT_COST_MICROS_PER_MILLION_TOKENS,
  };
  return {
    enabled: false,
    modelKey,
    dimensions: EMBEDDING_DIMENSIONS,
    maxBatchSize: MAX_EMBEDDING_BATCH_SIZE,
    budgetLimits,
    async embed() {
      throw new EmbeddingError('embedding_disabled', 'Semantic embeddings are disabled');
    },
    close() {
      // Nothing to release.
    },
  };
}

async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('aborted');
  }
  const headerLength = response.headers.get('content-length');
  if (headerLength !== null) {
    const parsedLength = Number(headerLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new EmbeddingError('embedding_response_too_large', 'Embedding response exceeds maximum size');
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new EmbeddingError('embedding_response_too_large', 'Embedding response exceeds maximum size');
    }
    return buffer.toString('utf8');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new Error('aborted');
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new EmbeddingError('embedding_response_too_large', 'Embedding response exceeds maximum size');
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function parseEmbeddingsResponse(
  rawText: string,
  expectedCount: number,
  expectedModel: string,
  expectedDimensions: number,
): { vectors: number[][]; usage?: EmbeddingUsage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new EmbeddingError('embedding_invalid_response', 'Malformed JSON from embedding provider');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new EmbeddingError('embedding_invalid_response', 'Invalid embedding payload object');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.model !== 'string' || record.model !== expectedModel) {
    throw new EmbeddingError('embedding_invalid_response', 'Unexpected embedding model in response');
  }
  if (!Array.isArray(record.data) || record.data.length !== expectedCount) {
    throw new EmbeddingError('embedding_invalid_response', 'Embedding response cardinality mismatch');
  }
  const vectors = new Array<number[] | undefined>(expectedCount);
  for (const item of record.data) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new EmbeddingError('embedding_invalid_response', 'Invalid embedding entry');
    }
    const entry = item as Record<string, unknown>;
    const idx = entry.index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= expectedCount) {
      throw new EmbeddingError('embedding_invalid_response', 'Invalid embedding index');
    }
    if (vectors[idx] !== undefined) {
      throw new EmbeddingError('embedding_invalid_response', 'Duplicate embedding index');
    }
    vectors[idx] = validateEmbeddingVector(entry.embedding, expectedDimensions);
  }
  const resolved: number[][] = [];
  for (let i = 0; i < expectedCount; i += 1) {
    const vec = vectors[i];
    if (!vec) {
      throw new EmbeddingError('embedding_invalid_response', 'Missing embedding index');
    }
    resolved.push(vec);
  }

  let usage: EmbeddingUsage | undefined;
  if (typeof record.usage === 'object' && record.usage !== null && !Array.isArray(record.usage)) {
    const u = record.usage as Record<string, unknown>;
    const promptTokens = typeof u.prompt_tokens === 'number' && Number.isInteger(u.prompt_tokens) && u.prompt_tokens >= 0
      ? u.prompt_tokens : undefined;
    const totalTokens = typeof u.total_tokens === 'number' && Number.isInteger(u.total_tokens) && u.total_tokens >= 0
      ? u.total_tokens : undefined;
    if (promptTokens !== undefined || totalTokens !== undefined) {
      usage = { promptTokens, totalTokens };
    }
  }
  return { vectors: resolved, usage };
}

function isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const text = `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`.toLowerCase();
  return text.includes('redirect');
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function createEmbeddingProvider(
  partial: Partial<EmbeddingConfig>,
  deps?: { fetch?: typeof globalThis.fetch; now?: () => Date },
): EmbeddingProvider {
  const defaults = loadEmbeddingConfig({});
  const route: EmbeddingRoute = partial.route ?? defaults.route;
  const model = partial.model ?? EMBEDDING_MODEL_ID;
  const dimensions = partial.dimensions ?? EMBEDDING_DIMENSIONS;
  if (model !== EMBEDDING_MODEL_ID) {
    throw new EmbeddingError('embedding_bad_request', 'Unsupported embedding model');
  }
  if (dimensions !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError('embedding_bad_request', 'Unsupported embedding dimension');
  }
  const modelKey = partial.modelKey ?? buildEmbeddingModelKey(route, model, dimensions);
  const enabled = partial.enabled ?? false;
  if (!enabled) {
    return createDisabledEmbeddingProvider(modelKey);
  }

  const endpoint = route === 'getapi-ru'
    ? GETAPI_RU_EMBEDDINGS_URL
    : validateLoopbackEndpoint(partial.loopbackUrl ?? '');
  const apiKey = partial.apiKey?.trim() ?? '';
  if (route === 'getapi-ru' && !apiKey) {
    throw new EmbeddingError('embedding_auth_failed', 'RAG_EMBEDDING_API_KEY is required for getapi-ru route');
  }

  const timeoutMs = Math.max(50, Math.min(60_000, partial.timeoutMs ?? defaults.timeoutMs));
  const maxConcurrency = Math.max(1, Math.min(8, partial.maxConcurrency ?? defaults.maxConcurrency));
  const maxResponseBytes = Math.max(1_024, Math.min(4 * 1_048_576, partial.maxResponseBytes ?? defaults.maxResponseBytes));
  const budgetLimits: EmbeddingBudgetLimits = {
    maxRequestsPerDay: Math.max(0, partial.maxRequestsPerDay ?? defaults.maxRequestsPerDay),
    maxTokensPerDay: Math.max(0, partial.maxTokensPerDay ?? defaults.maxTokensPerDay),
    maxCostMicrosPerDay: Math.max(0, partial.maxCostMicrosPerDay ?? defaults.maxCostMicrosPerDay),
    costMicrosPerMillionTokens: Math.max(0, partial.costMicrosPerMillionTokens ?? defaults.costMicrosPerMillionTokens),
  };
  const allowNetwork = partial.allowNetwork ?? !isTestEnv(process.env);
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const nowFn = deps?.now ?? (() => new Date());

  let closed = false;
  let activeCount = 0;
  const inFlight = new Set<AbortController>();
  type Waiter = { resolve: () => void; reject: (err: Error) => void; signal?: AbortSignal; onAbort?: () => void };
  const waiters: Waiter[] = [];

  let usageDay = utcDayKey(nowFn());
  let usedRequests = 0;
  let usedTokens = 0;
  let usedCostMicros = 0;

  function reserveLocalBudget(texts: readonly string[]): void {
    const today = utcDayKey(nowFn());
    if (today !== usageDay) {
      usageDay = today;
      usedRequests = 0;
      usedTokens = 0;
      usedCostMicros = 0;
    }
    const estTokens = estimateEmbeddingTokens(texts);
    const estCost = estimateEmbeddingCostMicros(estTokens, budgetLimits.costMicrosPerMillionTokens);
    if (
      usedRequests + 1 > budgetLimits.maxRequestsPerDay
      || usedTokens + estTokens > budgetLimits.maxTokensPerDay
      || usedCostMicros + estCost > budgetLimits.maxCostMicrosPerDay
    ) {
      throw new EmbeddingError('embedding_budget_exceeded', 'Embedding daily budget limit reached');
    }
    usedRequests += 1;
    usedTokens += estTokens;
    usedCostMicros += estCost;
  }

  function acquireSlot(signal?: AbortSignal): Promise<void> {
    if (closed) {
      return Promise.reject(new EmbeddingError('embedding_aborted', 'Embedding provider closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new EmbeddingError('embedding_aborted', 'Embedding request aborted'));
    }
    if (activeCount < maxConcurrency) {
      activeCount += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new EmbeddingError('embedding_aborted', 'Embedding request aborted'));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiters.push(waiter);
    });
  }

  function releaseSlot(): void {
    while (waiters.length > 0) {
      const next = waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (closed || next.signal?.aborted) {
        next.reject(new EmbeddingError('embedding_aborted', 'Embedding request aborted'));
        continue;
      }
      next.resolve();
      return;
    }
    activeCount = Math.max(0, activeCount - 1);
  }

  return {
    enabled: true,
    modelKey,
    dimensions,
    maxBatchSize: MAX_EMBEDDING_BATCH_SIZE,
    budgetLimits,

    reportsDispatch: true,

    async embed(inputs, options) {
      if (closed) {
        throw new EmbeddingError('embedding_aborted', 'Embedding provider closed');
      }
      if (inputs.length === 0 || inputs.length > MAX_EMBEDDING_BATCH_SIZE) {
        throw new EmbeddingError('embedding_bad_request', 'Invalid embedding batch size');
      }
      if (!deps?.fetch && !allowNetwork) {
        throw new EmbeddingError('embedding_network_blocked', 'Embedding network calls are disabled in test mode');
      }

      const cleaned = inputs.map((item) => item.trim().slice(0, MAX_EMBEDDING_INPUT_CHARS));
      if (cleaned.some((item) => item.length === 0)) {
        throw new EmbeddingError('embedding_bad_request', 'Embedding input must not be empty');
      }

      await acquireSlot(options?.signal);
      const callController = new AbortController();
      inFlight.add(callController);
      const effectiveTimeoutMs = Math.max(50, Math.min(timeoutMs, options?.timeoutMs ?? timeoutMs));
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        callController.abort();
      }, effectiveTimeoutMs);
      timer.unref?.();

      const onParentAbort = () => callController.abort();
      options?.signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        if (options?.signal?.aborted || closed) {
          throw new EmbeddingError('embedding_aborted', 'Embedding request aborted');
        }
        await options?.beforeDispatch?.();
        if (callController.signal.aborted || closed) {
          throw new EmbeddingError('embedding_aborted', 'Embedding request aborted');
        }
        reserveLocalBudget(cleaned);

        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json',
        };
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`;
        }

        let response: Response;
        try {
          options?.onDispatch?.();
          response = await fetchFn(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model,
              input: cleaned,
              dimensions,
              encoding_format: 'float',
            }),
            redirect: 'error',
            signal: callController.signal,
          });
        } catch (error) {
          if (timedOut) {
            throw new EmbeddingError('embedding_timeout', 'Embedding request timed out', {
              transient: true,
              ambiguous: true,
            });
          }
          if (callController.signal.aborted || options?.signal?.aborted || closed) {
            throw new EmbeddingError('embedding_aborted', 'Embedding request aborted', {
              transient: false,
              ambiguous: true,
            });
          }
          if (isRedirectError(error)) {
            throw new EmbeddingError('embedding_redirect_rejected', 'Embedding provider redirect rejected', {
              transient: false,
            });
          }
          throw new EmbeddingError('embedding_transient', 'Embedding provider transport failure', {
            transient: true,
            ambiguous: true,
          });
        }

        if (response.redirected || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => undefined);
          throw new EmbeddingError('embedding_redirect_rejected', 'Embedding provider redirect rejected', {
            transient: false,
          });
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 401 || response.status === 403) {
            throw new EmbeddingError('embedding_auth_failed', 'Embedding provider authentication failed', {
              transient: false,
            });
          }
          if (response.status === 429) {
            throw new EmbeddingError('embedding_rate_limited', 'Embedding provider rate limited', {
              transient: true,
            });
          }
          if (response.status === 408 || response.status >= 500) {
            throw new EmbeddingError('embedding_transient', 'Embedding provider temporary error', {
              transient: true,
              ambiguous: true,
            });
          }
          throw new EmbeddingError('embedding_bad_request', 'Embedding provider rejected request', {
            transient: false,
          });
        }

        let rawText: string;
        try {
          rawText = await readBoundedText(response, maxResponseBytes, callController.signal);
        } catch (error) {
          if (error instanceof EmbeddingError) throw error;
          if (timedOut) {
            throw new EmbeddingError('embedding_timeout', 'Embedding response timed out', {
              transient: true,
              ambiguous: true,
            });
          }
          if (callController.signal.aborted || options?.signal?.aborted || closed) {
            throw new EmbeddingError('embedding_aborted', 'Embedding request aborted', {
              transient: false,
              ambiguous: true,
            });
          }
          throw new EmbeddingError('embedding_transient', 'Embedding provider transport failure', {
            transient: true,
            ambiguous: true,
          });
        }
        const { vectors, usage } = parseEmbeddingsResponse(rawText, cleaned.length, model, dimensions);
        return { vectors, modelKey, usage };
      } finally {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onParentAbort);
        inFlight.delete(callController);
        releaseSlot();
      }
    },

    close() {
      closed = true;
      for (const controller of inFlight) {
        controller.abort();
      }
      inFlight.clear();
      while (waiters.length > 0) {
        const waiter = waiters.shift()!;
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort);
        }
        waiter.reject(new EmbeddingError('embedding_aborted', 'Embedding provider closed'));
      }
    },
  };
}
