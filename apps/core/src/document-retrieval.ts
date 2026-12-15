import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { inAccountTransaction } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import { assertUsageGrant, reserveInTransaction, settleUsage, type UsageTicket } from './entitlements.js';
import type { Db } from './db.js';
import {
  EmbeddingError,
  type EmbeddingBudgetLimits,
  type EmbeddingProvider,
  type EmbeddingResult,
  estimateEmbeddingCostMicros,
  estimateEmbeddingTokens,
  formatPgVector,
  validateEmbeddingVector,
} from './embedding-provider.js';

export const RRF_K = 60;
export const MAX_RETRIEVAL_RESULTS = 4;
export const MAX_CANDIDATE_POOL = 20;
export const MAX_QUERY_TOKENS = 40;
export const MAX_FRAGMENT_CHARS = 1_200;
export const DEFAULT_MAX_COSINE_DISTANCE = 0.62;
export const DEFAULT_CABINET_SEMANTIC_BUDGET_MS = 3_000;
export const DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS = 50;
export const DEFAULT_QUERY_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 512;

export type RetrievalMode = 'semantic' | 'hybrid' | 'lexical';

export interface RankedCandidate {
  documentId: string;
  documentName: string;
  documentVersion?: string;
  ordinal: number;
  text: string;
}

export interface LexicalCandidate extends RankedCandidate {
  lexicalScore: number;
}

export interface SemanticCandidate extends RankedCandidate {
  cosineDistance: number;
}

export interface FusedCandidate extends RankedCandidate {
  rrfScore: number;
  matchedLexical: boolean;
  matchedSemantic: boolean;
  lexicalScore: number;
  cosineDistance?: number;
}

export interface QueryVectorCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  userId: string;
  vector: number[];
  expiresAt: number;
}

export class QueryVectorCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: QueryVectorCacheOptions) {
    this.ttlMs = Math.max(1_000, options?.ttlMs ?? DEFAULT_QUERY_CACHE_TTL_MS);
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_QUERY_CACHE_MAX_ENTRIES);
    this.now = options?.now ?? (() => Date.now());
  }

  private key(userId: string, modelKey: string, query: string): string {
    return `${userId}\0${modelKey}\0${query.trim()}`;
  }

  get(userId: string, modelKey: string, query: string): number[] | undefined {
    const k = this.key(userId, modelKey, query);
    const entry = this.entries.get(k);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(k);
      return undefined;
    }
    // Refresh LRU order.
    this.entries.delete(k);
    this.entries.set(k, entry);
    return entry.vector.slice();
  }

  set(userId: string, modelKey: string, query: string, vector: readonly number[]): void {
    const k = this.key(userId, modelKey, query);
    const now = this.now();
    if (this.entries.has(k)) {
      this.entries.delete(k);
    } else if (this.entries.size >= this.maxEntries) {
      // Drop expired first, then oldest LRU entry.
      for (const [existingKey, existing] of this.entries) {
        if (existing.expiresAt <= now) this.entries.delete(existingKey);
      }
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(k, {
      userId,
      vector: vector.slice(),
      expiresAt: now + this.ttlMs,
    });
  }

  clearForUser(userId: string): number {
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.userId === userId) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  clearAll(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const defaultQueryVectorCache = new QueryVectorCache();

const STOP_WORDS = new Set([
  // English common stop words
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
  'how', 'what', 'when', 'where', 'why', 'who', 'which', 'can', 'could', 'would', 'should', 'does',
  'did', 'not', 'but', 'into', 'about', 'your', 'you', 'our', 'they', 'their', 'them', 'there',
  'been', 'being', 'will', 'also', 'than', 'then', 'only', 'just', 'more', 'some', 'such', 'very',
  // Russian common stop words
  'что', 'как', 'это', 'для', 'или', 'при', 'без', 'под', 'над', 'про', 'все', 'его', 'она', 'они',
  'нас', 'вас', 'так', 'уже', 'еще', 'ещё', 'был', 'была', 'были', 'есть', 'нет', 'чем', 'кто',
  'где', 'когда', 'почему', 'можно', 'нужно', 'если', 'тоже', 'только', 'будет', 'быть', 'мой',
  'моя', 'мои', 'ваш', 'наш', 'этого', 'этой', 'этих', 'который', 'которая', 'которые', 'между',
]);

export interface QueryLexicalTokens {
  tokens: string[];
  tsQuery: string;
}

/** Extracts normalized Russian/English tokens and a safe parameterized OR-tsquery string. */
export function extractLexicalTokens(query: string): QueryLexicalTokens {
  const raw = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((token) => token.length >= 2)
    .slice(0, MAX_QUERY_TOKENS);
  if (raw.length === 0) return { tokens: [], tsQuery: '' };
  const meaningful = raw.filter((token) => !STOP_WORDS.has(token));
  const tokens = meaningful.length > 0 ? meaningful : raw;
  const tsQuery = tokens.join(' | ');
  return { tokens, tsQuery };
}

export function fuseRankedCandidates(
  lexical: readonly LexicalCandidate[],
  semantic: readonly SemanticCandidate[],
  options?: { limit?: number; k?: number; semanticActive?: boolean },
): { results: FusedCandidate[]; mode: RetrievalMode } {
  const limit = options?.limit ?? MAX_RETRIEVAL_RESULTS;
  const k = options?.k ?? RRF_K;
  const semanticActive = options?.semanticActive ?? false;

  const byKey = new Map<string, FusedCandidate>();
  const keyOf = (item: RankedCandidate) => `${item.documentId}:${item.ordinal}`;

  lexical.forEach((item, index) => {
    const rank = index + 1;
    const key = keyOf(item);
    byKey.set(key, {
      documentId: item.documentId,
      documentName: item.documentName,
      documentVersion: item.documentVersion,
      ordinal: item.ordinal,
      text: item.text,
      rrfScore: 1 / (k + rank),
      matchedLexical: true,
      matchedSemantic: false,
      lexicalScore: item.lexicalScore,
    });
  });

  semantic.forEach((item, index) => {
    const rank = index + 1;
    const key = keyOf(item);
    const existing = byKey.get(key);
    const semContrib = 1 / (k + rank);
    if (existing) {
      existing.rrfScore += semContrib;
      existing.matchedSemantic = true;
      existing.cosineDistance = item.cosineDistance;
    } else {
      byKey.set(key, {
        documentId: item.documentId,
        documentName: item.documentName,
        documentVersion: item.documentVersion,
        ordinal: item.ordinal,
        text: item.text,
        rrfScore: semContrib,
        matchedLexical: false,
        matchedSemantic: true,
        lexicalScore: 0,
        cosineDistance: item.cosineDistance,
      });
    }
  });

  const sorted = [...byKey.values()].sort((a, b) => {
    const scoreDiff = b.rrfScore - a.rrfScore;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (a.cosineDistance !== undefined && b.cosineDistance !== undefined) {
      const distDiff = a.cosineDistance - b.cosineDistance;
      if (Math.abs(distDiff) > 1e-12) return distDiff;
    }
    const lexDiff = b.lexicalScore - a.lexicalScore;
    if (Math.abs(lexDiff) > 1e-12) return lexDiff;
    if (a.documentId !== b.documentId) return a.documentId < b.documentId ? -1 : 1;
    return a.ordinal - b.ordinal;
  });

  const results = sorted.slice(0, limit);

  let mode: RetrievalMode;
  if (!semanticActive) {
    mode = 'lexical';
  } else if (results.length === 0) {
    mode = 'hybrid';
  } else {
    const anySemantic = results.some((r) => r.matchedSemantic);
    const anyLexical = results.some((r) => r.matchedLexical);
    if (anySemantic && anyLexical) mode = 'hybrid';
    else if (anySemantic) mode = 'semantic';
    else mode = 'lexical';
  }

  return { results, mode };
}

type QueryDb = Pick<Db, 'query'>;
const COMMERCIAL_EMBEDDING_TIMEOUT_MS = 10_000;

export interface DbBudgetReservationOptions {
  limits: EmbeddingBudgetLimits;
  userLimits?: Partial<EmbeddingBudgetLimits>;
  now?: Date;
}

/**
 * Atomically reserves daily request/token/cost budget in PostgreSQL before an external embedding call.
 * Locks global scope before per-user scope to guarantee deadlock-free concurrent reservations.
 */
export async function reserveDbEmbeddingBudget(
  db: Db,
  userId: string,
  texts: readonly string[],
  options: DbBudgetReservationOptions,
): Promise<void> {
  await inAccountTransaction(db, async client => {
    await lockEmbeddingOwner(client, userId);
    await reserveDbEmbeddingBudgetInTransaction(client, userId, texts, options);
  });
}

async function reserveDbEmbeddingBudgetInTransaction(
  client: QueryDb, userId: string, texts: readonly string[], options: DbBudgetReservationOptions,
): Promise<void> {
  const now = options.now ?? new Date();
  const day = now.toISOString().slice(0, 10);
  const estTokens = estimateEmbeddingTokens(texts);
  const estCost = estimateEmbeddingCostMicros(estTokens, options.limits.costMicrosPerMillionTokens);

  const scopes: { scope: string; maxReq: number; maxTok: number; maxCost: number }[] = [
    {
      scope: 'global',
      maxReq: options.limits.maxRequestsPerDay,
      maxTok: options.limits.maxTokensPerDay,
      maxCost: options.limits.maxCostMicrosPerDay,
    },
    {
      scope: `user:${userId}`,
      maxReq: options.userLimits?.maxRequestsPerDay ?? options.limits.maxRequestsPerDay,
      maxTok: options.userLimits?.maxTokensPerDay ?? options.limits.maxTokensPerDay,
      maxCost: options.userLimits?.maxCostMicrosPerDay ?? options.limits.maxCostMicrosPerDay,
    },
  ];

  for (const entry of scopes) {
    const result = await client.query(
      `insert into embedding_usage_daily (day,scope,requests,estimated_tokens,estimated_cost_micros)
       select $1::date,$2::text,1,$3::bigint,$4::bigint
       where $5::int >= 1 and $3::bigint <= $6::bigint and $4::bigint <= $7::bigint
       on conflict (day,scope) do update set requests=embedding_usage_daily.requests+1,
         estimated_tokens=embedding_usage_daily.estimated_tokens+excluded.estimated_tokens,
         estimated_cost_micros=embedding_usage_daily.estimated_cost_micros+excluded.estimated_cost_micros,
         updated_at=now()
       where embedding_usage_daily.requests+1 <= $5
         and embedding_usage_daily.estimated_tokens+excluded.estimated_tokens <= $6
         and embedding_usage_daily.estimated_cost_micros+excluded.estimated_cost_micros <= $7`,
      [day, entry.scope, estTokens, estCost, entry.maxReq, entry.maxTok, entry.maxCost],
    );
    if (!result.rowCount) throw new EmbeddingError('embedding_budget_exceeded', 'Embedding daily budget limit reached');
  }
}

async function lockEmbeddingOwner(client: QueryDb, userId: string): Promise<void> {
  const { rowCount } = await client.query('select 1 from users where id=$1 for no key update', [userId]);
  const { rows: [account] } = await client.query<{ state: string }>(
    'select state from account_access where user_id=$1', [userId],
  );
  if (!rowCount || account?.state === 'deleting') throw new CoreError('access_denied');
}

async function embeddingConsent(client: QueryDb, userId: string, expected?: string): Promise<string> {
  const { rows: [setting] } = await client.query<{ enabled: boolean; revision: string }>(
    'select enabled,updated_at::text as revision from user_embedding_settings where user_id=$1', [userId],
  );
  if (!setting?.enabled || (expected && setting.revision !== expected)) throw new CoreError('access_denied');
  return setting.revision;
}

type EmbeddingFence = (client: QueryDb) => Promise<void>;

export async function embedWithBudget(
  db: Db,
  userId: string,
  texts: readonly string[],
  provider: EmbeddingProvider,
  options: Omit<DbBudgetReservationOptions, 'limits'> & {
    operationKey: string; signal: AbortSignal; timeoutMs?: number; fence?: EmbeddingFence;
  },
): Promise<{ result: EmbeddingResult; ticketId?: string; consentRevision?: string }> {
  const now = options.now ?? new Date();
  const commercial = commercialPolicy(db).mode === 'commercial';
  const budget = { ...options, now, limits: provider.budgetLimits };
  let ticket: UsageTicket | undefined;
  let consentRevision: string | undefined;
  if (commercial) {
    ({ ticket, consentRevision } = await inAccountTransaction(db, async client => {
      const reservation = await reserveInTransaction(db, client, {
        userId, kind: 'embedding_requests', operationKey: options.operationKey,
        // Embedding model IDs aren't selectable chat/speech catalog keys.
        provider: provider.modelKey,
      }, now);
      if (!reservation || reservation.duplicate) throw new CoreError('access_denied');
      const consentRevision = await embeddingConsent(client, userId);
      await options.fence?.(client);
      options.signal.throwIfAborted();
      await reserveDbEmbeddingBudgetInTransaction(client, userId, texts, budget);
      options.signal.throwIfAborted();
      return { ticket: reservation, consentRevision };
    }));
  } else {
    await reserveDbEmbeddingBudget(db, userId, texts, budget);
  }

  let dispatched = false;
  const verify = async (permit: UsageTicket) => {
    await inAccountTransaction(db, async client => {
      await assertUsageGrant(db, client, userId, permit.id);
      await embeddingConsent(client, userId, consentRevision);
      await options.fence?.(client);
    });
  };
  try {
    options.signal.throwIfAborted();
    let signal = options.signal;
    const permit = ticket;
    if (permit) {
      const remainingMs = Math.min(COMMERCIAL_EMBEDDING_TIMEOUT_MS, Date.parse(permit.expiresAt) - Date.now());
      if (remainingMs <= 0) throw new CoreError('access_denied');
      signal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
      // Injected transports must also be fenced even if they don't implement the dispatch hook.
      if (!provider.reportsDispatch) await verify(permit);
      signal.throwIfAborted();
    }
    dispatched = !provider.reportsDispatch;
    const result = await provider.embed(texts, { signal, timeoutMs: options.timeoutMs,
      ...(permit ? {
        beforeDispatch: () => verify(permit),
        onDispatch: () => { dispatched = true; },
      } : {}),
    });
    signal.throwIfAborted();
    if (ticket) {
      const actualTokens = result.usage?.totalTokens ?? result.usage?.promptTokens;
      if (actualTokens !== undefined && Number.isSafeInteger(actualTokens) && actualTokens >= 0) {
        await db.query('update usage_reservations set actual_input_tokens=$3 where id=$1 and user_id=$2',
          [ticket.id, userId, actualTokens]);
      }
    }
    return { result, ticketId: ticket?.id, consentRevision };
  } finally {
    if (ticket) await settleUsage(db, userId, ticket.id, dispatched ? 1 : 0);
  }
}

export interface RetrievalOptions {
  embeddingProvider?: EmbeddingProvider;
  queryCache?: QueryVectorCache;
  semanticBudgetMs?: number;
  maxCosineDistance?: number;
  signal?: AbortSignal;
  userBudgetLimits?: Partial<EmbeddingBudgetLimits>;
  now?: Date;
}

/**
 * Resolves a 256-dim query vector from scoped cache or provider within a strict deadline.
 * Returns undefined on budget exhaustion, timeout, abort, or provider failure so caller degrades cleanly to lexical.
 */
export async function resolveQueryEmbeddingWithinBudget(
  db: Db,
  userId: string,
  query: string,
  provider: EmbeddingProvider,
  options: {
    budgetMs: number;
    queryCache: QueryVectorCache;
    signal?: AbortSignal;
    userBudgetLimits?: Partial<EmbeddingBudgetLimits>;
    now?: Date;
    fence?: EmbeddingFence;
  },
): Promise<string | undefined> {
  if (!provider.enabled || options.signal?.aborted) return undefined;
  const trimmed = query.trim();
  if (!trimmed) return undefined;

  const cached = options.queryCache.get(userId, provider.modelKey, trimmed);
  if (cached) {
    return formatPgVector(cached, provider.dimensions);
  }
  const deadline = new AbortController();
  const onParentAbort = () => deadline.abort();
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => deadline.abort(), Math.max(15, options.budgetMs));
  timer.unref?.();

  const compute = async () => {
    const { result, ticketId, consentRevision } = await embedWithBudget(db, userId, [trimmed], provider, {
      operationKey: `embedding-query:${randomUUID()}`,
      signal: deadline.signal, timeoutMs: Math.max(50, options.budgetMs),
      userLimits: options.userBudgetLimits, now: options.now, fence: options.fence,
    });
    const vector = validateEmbeddingVector(result.vectors[0], provider.dimensions);
    await inAccountTransaction(db, async client => {
      if (ticketId) await assertUsageGrant(db, client, userId, ticketId);
      else await lockEmbeddingOwner(client, userId);
      await embeddingConsent(client, userId, consentRevision);
      if (ticketId) await options.fence?.(client);
      deadline.signal.throwIfAborted();
      options.queryCache.set(userId, provider.modelKey, trimmed, vector);
    });
    return formatPgVector(vector, provider.dimensions);
  };
  let finishOnAbort: () => void = () => {};
  const aborted = new Promise<undefined>(resolve => {
    finishOnAbort = () => resolve(undefined);
    deadline.signal.addEventListener('abort', finishOnAbort, { once: true });
  });
  try {
    return await Promise.race([compute(), aborted]);
  } catch {
    // Graceful degradation to lexical fallback; never leak provider errors or content.
    return undefined;
  } finally {
    clearTimeout(timer);
    deadline.signal.removeEventListener('abort', finishOnAbort);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

/** Parameterized Russian/English lexical search over owned ready documents (cabinet scope). */
export async function searchCabinetLexical(
  db: Db,
  userId: string,
  query: string,
  limit = MAX_CANDIDATE_POOL,
): Promise<LexicalCandidate[]> {
  const { tokens, tsQuery } = extractLexicalTokens(query);
  if (tokens.length === 0 || !tsQuery) return [];

  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '1500ms'");
    const { rows } = await client.query<{
      document_id: string;
      document_name: string;
      digest: string;
      ordinal: number;
      text: string;
      lexical_score: number;
    }>(
      `select
         d.id as document_id,
         left(d.name, 200) as document_name,
         d.digest,
         f.ordinal,
         left(f.text, $5) as text,
         (
           coalesce(ts_rank_cd(to_tsvector('russian', left(f.text, $5)), to_tsquery('russian', $3)), 0)
           + coalesce(ts_rank_cd(to_tsvector('english', left(f.text, $5)), to_tsquery('english', $3)), 0)
           + coalesce(ts_rank_cd(to_tsvector('simple', left(f.text, $5)), to_tsquery('simple', $3)), 0)
           + (tok.hits::float8 / greatest(array_length($2::text[], 1), 1))
         )::float8 as lexical_score
       from documents d
       join document_fragments f on f.document_id = d.id
       cross join lateral (
         select count(*) as hits
         from unnest($2::text[]) as kw(token)
         where (length(kw.token) >= 4 and strpos(lower(left(f.text, $5)), kw.token) > 0)
            or (to_tsvector('simple', left(f.text, $5)) @@ to_tsquery('simple', kw.token))
       ) tok
       where d.user_id = $1
         and d.state = 'ready'
         and (
           tok.hits > 0
           or to_tsvector('russian', left(f.text, $5)) @@ to_tsquery('russian', $3)
           or to_tsvector('english', left(f.text, $5)) @@ to_tsquery('english', $3)
         )
       order by lexical_score desc, d.id asc, f.ordinal asc
       limit $4`,
      [userId, tokens, tsQuery, limit, MAX_FRAGMENT_CHARS],
    );
    await client.query('commit');
    return rows.map((r) => ({
      documentId: r.document_id,
      documentName: r.document_name,
      documentVersion: r.digest,
      ordinal: r.ordinal,
      text: r.text,
      lexicalScore: Number(r.lexical_score),
    }));
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Learned 256-dim cosine search over owned ready + semantic-ready documents matching exact model_key. */
export async function searchCabinetSemantic(
  db: Db,
  userId: string,
  modelKey: string,
  queryVectorPg: string,
  maxCosineDistance = DEFAULT_MAX_COSINE_DISTANCE,
  limit = MAX_CANDIDATE_POOL,
): Promise<SemanticCandidate[]> {
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '1500ms'");
    const { rows } = await client.query<{
      document_id: string;
      document_name: string;
      digest: string;
      ordinal: number;
      text: string;
      distance: number;
    }>(
      `select
         d.id as document_id,
         left(d.name, 200) as document_name,
         d.digest,
         f.ordinal,
         left(f.text, $6) as text,
         (e.embedding operator(public.<=>) $3::public.vector(256))::float8 as distance
       from documents d
       join user_embedding_settings ues on ues.user_id = d.user_id and ues.enabled = true
       join document_fragments f on f.document_id = d.id
       join document_fragment_embeddings e
         on e.document_id = f.document_id
        and e.ordinal = f.ordinal
        and e.model_key = $2
       where d.user_id = $1
         and d.state = 'ready'
         and d.semantic_state = 'ready'
         and d.semantic_model_key = $2
         and (e.embedding operator(public.<=>) $3::public.vector(256)) <= $4
       order by distance asc, d.id asc, f.ordinal asc
       limit $5`,
      [userId, modelKey, queryVectorPg, maxCosineDistance, limit, MAX_FRAGMENT_CHARS],
    );
    await client.query('commit');
    return rows.map((r) => ({
      documentId: r.document_id,
      documentName: r.document_name,
      documentVersion: r.digest,
      ordinal: r.ordinal,
      text: r.text,
      cosineDistance: Number(r.distance),
    }));
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function hasCabinetSemanticScope(db: QueryDb, userId: string, modelKey: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `select true as ok
     from documents d
     join user_embedding_settings ues on ues.user_id = d.user_id and ues.enabled = true
     where d.user_id = $1
       and d.state = 'ready'
       and d.semantic_state = 'ready'
       and d.semantic_model_key = $2
     limit 1`,
    [userId, modelKey],
  );
  return rows.length > 0;
}

export interface CabinetSearchResponse {
  mode: RetrievalMode;
  results: { text: string; documentId: string; name: string }[];
  fragments: string[];
}

export async function searchCabinetHybrid(
  db: Db,
  userId: string,
  query: string,
  options?: RetrievalOptions,
): Promise<CabinetSearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) return { mode: 'lexical', results: [], fragments: [] };

  const provider = options?.embeddingProvider;
  const queryCache = options?.queryCache ?? defaultQueryVectorCache;
  const maxCosineDistance = options?.maxCosineDistance ?? DEFAULT_MAX_COSINE_DISTANCE;
  const semanticBudgetMs = options?.semanticBudgetMs ?? DEFAULT_CABINET_SEMANTIC_BUDGET_MS;

  const [lexical, semanticEligible] = await Promise.all([
    searchCabinetLexical(db, userId, trimmed),
    provider?.enabled ? hasCabinetSemanticScope(db, userId, provider.modelKey) : Promise.resolve(false),
  ]);

  let semantic: SemanticCandidate[] = [];
  let semanticActive = false;

  if (provider?.enabled && semanticEligible) {
    const queryVectorPg = await resolveQueryEmbeddingWithinBudget(db, userId, trimmed, provider, {
      budgetMs: semanticBudgetMs,
      queryCache,
      signal: options?.signal,
      userBudgetLimits: options?.userBudgetLimits,
      now: options?.now,
      fence: async client => {
        if (!(await hasCabinetSemanticScope(client, userId, provider.modelKey))) throw new CoreError('access_denied');
      },
    });
    if (queryVectorPg) {
      try {
        semantic = await searchCabinetSemantic(db, userId, provider.modelKey, queryVectorPg, maxCosineDistance);
        semanticActive = true;
      } catch {
        semantic = [];
        semanticActive = false;
      }
    }
  }

  const { results: fused, mode } = fuseRankedCandidates(lexical, semantic, {
    limit: MAX_RETRIEVAL_RESULTS,
    k: RRF_K,
    semanticActive,
  });

  const results = fused.map((item) => ({
    text: item.text,
    documentId: item.documentId,
    name: item.documentName,
  }));

  return {
    mode,
    results,
    fragments: results.map((r) => r.text),
  };
}

/** Parameterized Russian/English lexical lookup strictly against active meeting's pinned snapshot. */
export async function searchDesktopPinnedLexical(
  db: Db,
  input: { userId: string; meetingId: string; query: string },
  limit = MAX_CANDIDATE_POOL,
): Promise<LexicalCandidate[]> {
  const { tokens, tsQuery } = extractLexicalTokens(input.query);
  if (tokens.length === 0 || !tsQuery) return [];

  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '100ms'");
    const { rows } = await client.query<{
      document_id: string;
      document_name: string;
      digest: string;
      ordinal: number;
      text: string;
      lexical_score: number;
    }>(
      `select
         d.id as document_id,
         left(coalesce(nullif(pinned->>'name', ''), 'Материал'), 200) as document_name,
         d.digest,
         (fragment->>'ordinal')::integer as ordinal,
         left(fragment->>'text', $5) as text,
         (
           coalesce(ts_rank_cd(to_tsvector('russian', left(fragment->>'text', $5)), to_tsquery('russian', $4)), 0)
           + coalesce(ts_rank_cd(to_tsvector('english', left(fragment->>'text', $5)), to_tsquery('english', $4)), 0)
           + coalesce(ts_rank_cd(to_tsvector('simple', left(fragment->>'text', $5)), to_tsquery('simple', $4)), 0)
           + (tok.hits::float8 / greatest(array_length($3::text[], 1), 1))
         )::float8 as lexical_score
       from meetings m
       cross join lateral jsonb_array_elements(coalesce(m.session_snapshot->'documents', '[]'::jsonb)) pinned
       join documents d
         on d.id::text = pinned->>'id'
        and d.user_id = m.user_id
        and d.digest = pinned->>'digest'
        and d.state = 'ready'
       cross join lateral jsonb_array_elements(coalesce(pinned->'fragments', '[]'::jsonb)) fragment
       cross join lateral (
         select count(*) as hits
         from unnest($3::text[]) as kw(token)
         where (length(kw.token) >= 4 and strpos(lower(left(fragment->>'text', $5)), kw.token) > 0)
            or (to_tsvector('simple', left(fragment->>'text', $5)) @@ to_tsquery('simple', kw.token))
       ) tok
       where m.id = $1
         and m.user_id = $2
         and m.state = 'active'
         and m.session_epoch is not null
         and pinned->>'state' = 'ready'
         and length(fragment->>'text') > 0
         and fragment->>'ordinal' ~ '^\\d+$'
         and (
           tok.hits > 0
           or to_tsvector('russian', left(fragment->>'text', $5)) @@ to_tsquery('russian', $4)
           or to_tsvector('english', left(fragment->>'text', $5)) @@ to_tsquery('english', $4)
         )
       order by lexical_score desc, d.id asc, (fragment->>'ordinal')::integer asc
       limit $6`,
      [input.meetingId, input.userId, tokens, tsQuery, MAX_FRAGMENT_CHARS, limit],
    );
    await client.query('commit');
    return rows.map((r) => ({
      documentId: r.document_id,
      documentName: r.document_name,
      documentVersion: r.digest,
      ordinal: Number(r.ordinal),
      text: r.text,
      lexicalScore: Number(r.lexical_score),
    }));
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function hasDesktopPinnedSemanticScope(
  db: QueryDb,
  input: { userId: string; meetingId: string; modelKey: string },
): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `select true as ok
     from meetings m
     join user_embedding_settings ues on ues.user_id = m.user_id and ues.enabled = true
     cross join lateral jsonb_array_elements(coalesce(m.session_snapshot->'documents', '[]'::jsonb)) pinned
     join documents d
       on d.id::text = pinned->>'id'
      and d.user_id = m.user_id
      and d.digest = pinned->>'digest'
      and d.state = 'ready'
      and d.semantic_state = 'ready'
      and d.semantic_model_key = $3
     where m.id = $1
       and m.user_id = $2
       and m.state = 'active'
       and m.session_epoch is not null
       and pinned->>'state' = 'ready'
     limit 1`,
    [input.meetingId, input.userId, input.modelKey],
  );
  return rows.length > 0;
}

/**
 * Learned 256-dim semantic search strictly pinned to active owned meeting's snapshot.
 * Verifies current document existence, digest, owner consent, model_key, AND exact pinned fragment text match
 * before ever using a stored vector. Always returns immutable pinned text, never mutable live text.
 */
export async function searchDesktopPinnedSemantic(
  db: Db,
  input: {
    userId: string;
    meetingId: string;
    modelKey: string;
    queryVectorPg: string;
    maxCosineDistance?: number;
    limit?: number;
  },
): Promise<SemanticCandidate[]> {
  const maxCosineDistance = input.maxCosineDistance ?? DEFAULT_MAX_COSINE_DISTANCE;
  const limit = input.limit ?? MAX_CANDIDATE_POOL;

  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '100ms'");
    const { rows } = await client.query<{
      document_id: string;
      document_name: string;
      digest: string;
      ordinal: number;
      text: string;
      distance: number;
    }>(
      `select
         d.id as document_id,
         left(coalesce(nullif(pinned->>'name', ''), 'Материал'), 200) as document_name,
         d.digest,
         (fragment->>'ordinal')::integer as ordinal,
         left(fragment->>'text', $5) as text,
         (e.embedding operator(public.<=>) $4::public.vector(256))::float8 as distance
       from meetings m
       join user_embedding_settings ues on ues.user_id = m.user_id and ues.enabled = true
       cross join lateral jsonb_array_elements(coalesce(m.session_snapshot->'documents', '[]'::jsonb)) pinned
       join documents d
         on d.id::text = pinned->>'id'
        and d.user_id = m.user_id
        and d.digest = pinned->>'digest'
        and d.state = 'ready'
        and d.semantic_state = 'ready'
        and d.semantic_model_key = $3
       cross join lateral jsonb_array_elements(coalesce(pinned->'fragments', '[]'::jsonb)) fragment
       join document_fragments f
         on f.document_id = d.id
        and fragment->>'ordinal' ~ '^\\d+$'
        and f.ordinal = (fragment->>'ordinal')::integer
        and f.text = fragment->>'text'
       join document_fragment_embeddings e
         on e.document_id = f.document_id
        and e.ordinal = f.ordinal
        and e.model_key = $3
       where m.id = $1
         and m.user_id = $2
         and m.state = 'active'
         and m.session_epoch is not null
         and pinned->>'state' = 'ready'
         and length(fragment->>'text') > 0
         and (e.embedding operator(public.<=>) $4::public.vector(256)) <= $6
       order by distance asc, d.id asc, (fragment->>'ordinal')::integer asc
       limit $7`,
      [input.meetingId, input.userId, input.modelKey, input.queryVectorPg, MAX_FRAGMENT_CHARS, maxCosineDistance, limit],
    );
    await client.query('commit');
    return rows.map((r) => ({
      documentId: r.document_id,
      documentName: r.document_name,
      documentVersion: r.digest,
      ordinal: Number(r.ordinal),
      text: r.text,
      cosineDistance: Number(r.distance),
    }));
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface DesktopHybridSearchResult {
  mode: RetrievalMode;
  candidates: FusedCandidate[];
}

/**
 * Runs lexical pinned lookup in parallel with semantic eligibility check, then runs bounded-deadline
 * semantic query embedding + 256-dim cosine lookup. If semantic exceeds desktop budget or fails,
 * cancels the semantic request and returns valid lexical fallback immediately with mode 'lexical'.
 */
export async function searchDesktopPinnedHybrid(
  db: Db,
  input: { userId: string; meetingId: string; query: string },
  options?: RetrievalOptions,
): Promise<DesktopHybridSearchResult> {
  const trimmed = input.query.trim();
  if (!trimmed) return { mode: 'lexical', candidates: [] };

  const provider = options?.embeddingProvider;
  const queryCache = options?.queryCache ?? defaultQueryVectorCache;
  const maxCosineDistance = options?.maxCosineDistance ?? DEFAULT_MAX_COSINE_DISTANCE;
  const semanticBudgetMs = options?.semanticBudgetMs ?? DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS;

  const startedAt = Date.now();
  const [lexical, semanticEligible] = await Promise.all([
    searchDesktopPinnedLexical(db, input),
    provider?.enabled
      ? hasDesktopPinnedSemanticScope(db, {
        userId: input.userId,
        meetingId: input.meetingId,
        modelKey: provider.modelKey,
      })
      : Promise.resolve(false),
  ]);

  let semantic: SemanticCandidate[] = [];
  let semanticActive = false;

  if (provider?.enabled && semanticEligible && !options?.signal?.aborted) {
    const elapsedMs = Date.now() - startedAt;
    const remainingBudgetMs = semanticBudgetMs - elapsedMs;
    if (remainingBudgetMs >= 15) {
      const queryVectorPg = await resolveQueryEmbeddingWithinBudget(db, input.userId, trimmed, provider, {
        budgetMs: remainingBudgetMs,
        queryCache,
        signal: options?.signal,
        userBudgetLimits: options?.userBudgetLimits,
        now: options?.now,
        fence: async client => {
          if (!(await hasDesktopPinnedSemanticScope(client, { ...input, modelKey: provider.modelKey }))) {
            throw new CoreError('access_denied');
          }
        },
      });
      if (queryVectorPg && !options?.signal?.aborted) {
        try {
          semantic = await searchDesktopPinnedSemantic(db, {
            userId: input.userId,
            meetingId: input.meetingId,
            modelKey: provider.modelKey,
            queryVectorPg,
            maxCosineDistance,
          });
          semanticActive = true;
        } catch {
          semantic = [];
          semanticActive = false;
        }
      }
    }
  }

  const { results, mode } = fuseRankedCandidates(lexical, semantic, {
    limit: MAX_RETRIEVAL_RESULTS,
    k: RRF_K,
    semanticActive,
  });

  return { mode, candidates: results };
}
