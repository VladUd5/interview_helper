import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { allowEmail } from '../src/auth/codes.js';
import { openMeeting } from '../src/meetings.js';
import { buildPinnedSnapshot } from '../src/snapshot.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_ID,
  EmbeddingError,
  GETAPI_RU_EMBEDDINGS_URL,
  type EmbeddingProvider,
  buildEmbeddingModelKey,
  createEmbeddingProvider,
  loadEmbeddingConfig,
  validateLoopbackEndpoint,
} from '../src/embedding-provider.js';
import {
  DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS,
  QueryVectorCache,
  fuseRankedCandidates,
} from '../src/document-retrieval.js';
import { loadCoreConfig } from '../src/config.js';
import { createCoreApp } from '../src/http.js';
import { browserScript } from '../src/cabinet-browser.js';
import {
  claimSemanticDocument,
  deleteDocument,
  findDocumentFragments,
  getSemanticConsent,
  indexNextDocument,
  indexNextSemanticDocument,
  listDocuments,
  requestDocumentReindex,
  searchCabinetDocuments,
  setSemanticConsent,
  uploadDocument,
} from '../src/documents.js';
import {
  findDesktopDocumentFragments,
  readDesktopAnswerFragment,
  searchDesktopDocuments,
} from '../src/desktop-documents.js';
import { startJobs } from '../src/jobs.js';
import { insertContext, insertUser, TEST_URL, testDb } from './helpers/db.js';
import { captureLog } from './helpers/log.js';
import { T0 } from './helpers/meetings.js';

/** Creates a unit-normalized 256-dim vector with non-zero weights on chosen axes. */
function makeUnitVector(weights: Record<number, number>): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const [axisStr, weight] of Object.entries(weights)) {
    vec[Number(axisStr)] = weight;
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) throw new Error('Zero test vector');
  return vec.map((v) => v / norm);
}

/**
 * Deterministic topic-space embedding function (zero network calls) for testing real semantic paraphrase
 * retrieval across Russian/English synonyms and technical acronyms vs unrelated text.
 */
const CONCEPT_CLUSTERS: { axis: number; patterns: RegExp[] }[] = [
  // 0: Database MVCC / transactions / WAL / isolation
  { axis: 10, patterns: [/mvcc|snapshot isolation|write-ahead|wal\b|vacuum|postgres|транзакц|журнал предзапис|многоверсионн|изоляци.*снимк|субд/i] },
  // 1: Distributed caching / invalidation / TTL / Redis
  { axis: 20, patterns: [/redis|cache invalidation|stale read|ttl\b|кэш|инвалидац|устаревш.*данн|прогрев.*памяти|быстр.*буфер/i] },
  // 2: Kubernetes / container orchestration / pods / probes
  { axis: 30, patterns: [/kubernetes|k8s|liveness|readiness|pod\b|оркестрац.*контейнер|проверк.*готовност|перезапуск.*подов|кластер.*контейнер/i] },
  // 3: gRPC / protobuf / streaming RPC
  { axis: 40, patterns: [/grpc|protobuf|http\/2|bidirectional stream|двунаправленн.*поток|бинарн.*контракт|удалённ.*вызов.*процедур|сериализац.*схем/i] },
  // 4: OAuth2 / JWT / PKCE / auth security
  { axis: 50, patterns: [/oauth2|pkce|jwks|jwt\b|bearer|ротац.*ключ|подпис.*токен|делегирован.*доступ|безопасн.*авторизац/i] },
  // 5: Observability / OpenTelemetry / p95 latency / SLO
  { axis: 60, patterns: [/opentelemetry|slo\b|p95|tail latency|tracing|хвостов.*задержк|трассировк.*запрос|целев.*уровн.*сервис|метрик.*отклик/i] },
  // 6: Message brokers / Kafka / backpressure / idempotency
  { axis: 70, patterns: [/kafka|dead[- ]letter|backpressure|idempotent consumer|брокер.*сообщен|обратн.*давлен|повторн.*доставк|идемпотентн.*обработ/i] },
  // 7: CI/CD / blue-green / canary rollout / rollback
  { axis: 80, patterns: [/ci\/cd|canary|blue[- ]green|rollback|канареечн.*выкатк|откат.*релиз|непрерывн.*поставк|поэтапн.*выпуск/i] },
  // 8: Rate limiting / circuit breaker / resilience
  { axis: 90, patterns: [/token bucket|circuit breaker|rate limit|ограничен.*частот|предохранител.*сбо|защит.*перегрузк|троттлинг/i] },
  // 9: Frontend performance / hydration / Core Web Vitals / LCP
  { axis: 100, patterns: [/lcp\b|hydration|core web vitals|bundle splitting|отрисовк.*главн.*элемент|гидратац|разделен.*бандл|ускорен.*загрузк.*страниц/i] },
  // 10: Unrelated topic A (culinary)
  { axis: 150, patterns: [/sourdough|croissant|выпечк|тесто|рецепт.*пирог|круассан/i] },
  // 11: Unrelated topic B (marine biology)
  { axis: 170, patterns: [/whale|coral reef|океанограф|дельфин|глубоководн.*рыб/i] },
  // 12: Unrelated topic C (gardening)
  { axis: 190, patterns: [/bonsai|pruning|садоводств|теплиц|полив.*орхиде/i] },
  // 13: Unrelated topic D (astronomy)
  { axis: 210, patterns: [/exoplanet|nebula|созвезди|телескоп.*туманност/i] },
];

function semanticTopicVector(text: string): number[] {
  const weights: Record<number, number> = {};
  for (const cluster of CONCEPT_CLUSTERS) {
    let hits = 0;
    for (const pattern of cluster.patterns) {
      if (pattern.test(text)) hits += 1;
    }
    if (hits > 0) {
      weights[cluster.axis] = 1.0 + 0.1 * hits;
      weights[cluster.axis + 1] = 0.25;
    }
  }
  if (Object.keys(weights).length === 0) {
    // Orthogonal fallback axis based on deterministic hash so unmatched text never falsely matches clusters.
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
    const axis = 220 + (hash % 35);
    weights[axis] = 1.0;
  }
  return makeUnitVector(weights);
}

function createMockFetch(
  handler: (body: { model: string; input: string[]; dimensions: number; encoding_format: string }, init?: RequestInit) => Response | Promise<Response>,
): typeof globalThis.fetch {
  return (async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as {
      model: string;
      input: string[];
      dimensions: number;
      encoding_format: string;
    };
    return handler(parsed, init);
  }) as typeof globalThis.fetch;
}

function okEmbeddingsResponse(inputs: string[], vecFn: (text: string) => number[] = semanticTopicVector, model = EMBEDDING_MODEL_ID): Response {
  const payload = {
    object: 'list',
    model,
    data: inputs.map((text, index) => ({
      object: 'embedding',
      index,
      embedding: vecFn(text),
    })),
    usage: { prompt_tokens: inputs.length * 10, total_tokens: inputs.length * 10 },
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeSemanticProvider(options?: {
  modelKey?: string;
  vecFn?: (text: string) => number[];
  delayMs?: number;
  maxRequestsPerDay?: number;
  maxTokensPerDay?: number;
  maxCostMicrosPerDay?: number;
  onCall?: (inputs: string[], signal?: AbortSignal) => void;
}): { provider: EmbeddingProvider; calls: string[][] } {
  const calls: string[][] = [];
  const vecFn = options?.vecFn ?? semanticTopicVector;
  const fetchFn = createMockFetch(async (body, init) => {
    calls.push([...body.input]);
    options?.onCall?.(body.input, init?.signal ?? undefined);
    if (options?.delayMs && options.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    return okEmbeddingsResponse(body.input, vecFn);
  });

  const provider = createEmbeddingProvider(
    {
      enabled: true,
      route: 'getapi-ru',
      apiKey: 'test-only-rag-key',
      modelKey: options?.modelKey ?? buildEmbeddingModelKey('getapi-ru'),
      maxRequestsPerDay: options?.maxRequestsPerDay ?? 1_000,
      maxTokensPerDay: options?.maxTokensPerDay ?? 1_000_000,
      maxCostMicrosPerDay: options?.maxCostMicrosPerDay ?? 1_000_000,
    },
    { fetch: fetchFn },
  );
  return { provider, calls };
}

describe('FINAL-02 §3.2: Real Semantic/Hybrid RAG', () => {
  let db: Db;
  let drop: () => Promise<void>;
  let userCounter = 0;

  beforeAll(async () => {
    ({ db, drop } = await testDb());
    await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
  });

  afterAll(async () => {
    await drop();
  });

  async function createTestUser(prefix = 'rag'): Promise<string> {
    const label = `${prefix}_${++userCounter}_${randomUUID().slice(0, 8)}`;
    const id = await insertUser(db, label);
    await insertContext(db, label);
    await allowEmail(db, `${label}@example.com`);
    return id;
  }

  describe('1. Migrations (fresh, baseline upgrade, idempotence, DB constraints)', () => {
    it('fresh migration applies 012_semantic_rag.sql idempotently and enforces schema CHECK constraints', async () => {
      const schema = `t_rag_fresh_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const admin = new pg.Client({ connectionString: TEST_URL });
      await admin.connect();
      await admin.query(`create schema ${schema}`);
      const freshDb = createDb(TEST_URL, schema);
      try {
        const applied = await migrate(freshDb);
        expect(applied).toContain('012_semantic_rag.sql');
        expect(await migrate(freshDb)).toEqual([]);

        // Re-running 012_semantic_rag.sql directly must also be idempotent.
        const sql012 = readFileSync(new URL('../src/migrations/012_semantic_rag.sql', import.meta.url), 'utf8');
        await expect(freshDb.query(sql012)).resolves.toBeDefined();

        const userId = await insertUser(freshDb, 'constraints_user');
        const doc = await uploadDocument(freshDb, userId, {
          name: 'constraints.txt',
          format: 'txt',
          bytes: Buffer.from('PostgreSQL constraints check fixture'),
        });
        await indexNextDocument(freshDb, new AbortController().signal);

        // Invalid semantic_state rejected.
        await expect(
          freshDb.query("update documents set semantic_state = 'bogus' where id = $1", [doc.id]),
        ).rejects.toThrow(/documents_semantic_state_check/);

        // Negative attempts rejected.
        await expect(
          freshDb.query('update documents set semantic_attempts = -1 where id = $1', [doc.id]),
        ).rejects.toThrow(/documents_semantic_attempts_check/);

        // Lease consistency: processing without lease_token/lease_until rejected.
        await expect(
          freshDb.query(
            "update documents set semantic_state = 'processing', semantic_model_key = 'm1' where id = $1",
            [doc.id],
          ),
        ).rejects.toThrow(/documents_semantic_lease_check/);

        // Lease consistency: non-processing WITH lease_token rejected.
        await expect(
          freshDb.query(
            "update documents set semantic_state = 'pending', semantic_lease_token = $2, semantic_lease_until = now() where id = $1",
            [doc.id, randomUUID()],
          ),
        ).rejects.toThrow(/documents_semantic_lease_check/);

        // Ready without model_key rejected.
        await expect(
          freshDb.query(
            "update documents set semantic_state = 'ready', semantic_model_key = null where id = $1",
            [doc.id],
          ),
        ).rejects.toThrow(/documents_semantic_model_check/);

        // Wrong vector dimension (legacy 128-dim) rejected by vector(256) column.
        const legacy128 = `[${new Array<number>(128).fill(1).join(',')}]`;
        await expect(
          freshDb.query(
            `insert into document_fragment_embeddings (document_id, ordinal, model_key, embedding)
             values ($1, 0, 'm1', $2::public.vector)`,
            [doc.id, legacy128],
          ),
        ).rejects.toThrow(/expected 256 dimensions/i);
      } finally {
        await freshDb.end();
        await admin.query(`drop schema ${schema} cascade`);
        await admin.end();
      }
    }, 15_000);

    it('upgrades from baseline 001..011 preserving cleared-source documents and supports backfill from document_fragments', async () => {
      const schema = `t_rag_upg_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const admin = new pg.Client({ connectionString: TEST_URL });
      await admin.connect();
      await admin.query(`create schema ${schema}`);
      const upgDb = createDb(TEST_URL, schema);
      try {
        await upgDb.query('create table schema_migrations (name text primary key, applied_at timestamptz not null default now())');
        const baseline = [
          '001_init.sql', '002_documents.sql', '003_meeting_reviews.sql', '004_applications.sql',
          '005_desktop_sessions.sql', '006_desktop_resume.sql', '007_desktop_history.sql',
          '008_evidence_reviews.sql', '009_live_ttft.sql', '010_provider_transport.sql', '011_speech_latency.sql',
        ];
        for (const name of baseline) {
          await upgDb.query(readFileSync(new URL(`../src/migrations/${name}`, import.meta.url), 'utf8'));
          await upgDb.query('insert into schema_migrations (name) values ($1)', [name]);
        }

        const userId = await insertUser(upgDb, 'legacy_user');
        const docId = randomUUID();
        const legacyVec128 = JSON.stringify(new Array<number>(128).fill(1));
        await upgDb.query(
          `insert into documents (id, user_id, name, format, digest, source, state)
           values ($1, $2, 'legacy.txt', 'txt', repeat('a', 64), null, 'ready')`,
          [docId, userId],
        );
        await upgDb.query(
          `insert into document_fragments (document_id, ordinal, text, embedding)
           values ($1, 0, 'PostgreSQL MVCC uses write-ahead logging (WAL) for snapshot isolation.', $2::public.vector)`,
          [docId, legacyVec128],
        );

        // Apply 012_semantic_rag.sql (and any later migrations) via migrate().
        const applied = await migrate(upgDb);
        expect(applied).toContain('012_semantic_rag.sql');
        expect(await migrate(upgDb)).toEqual([]);

        // Verify legacy row preserved with source still NULL and semantic_state='not_requested'.
        const { rows: [docRow] } = await upgDb.query<{ source: Buffer | null; state: string; semantic_state: string }>(
          'select source, state, semantic_state from documents where id = $1',
          [docId],
        );
        expect(docRow).toEqual({ source: null, state: 'ready', semantic_state: 'not_requested' });

        // Backfill works from document_fragments without documents.source!
        const { provider } = createFakeSemanticProvider();
        try {
          // Without explicit opt-in, startup worker does NOT backfill.
          expect(await indexNextSemanticDocument(upgDb, provider, new AbortController().signal)).toBe(false);

          // Explicit user opt-in + enqueueExisting triggers backfill from document_fragments.
          const consent = await setSemanticConsent(upgDb, userId, true, {
            modelKey: provider.modelKey,
            enqueueExisting: true,
          });
          expect(consent.enabled).toBe(true);
          expect(consent.queuedDocuments).toBe(1);

          expect(await indexNextSemanticDocument(upgDb, provider, new AbortController().signal)).toBe(true);
          const docs = await listDocuments(upgDb, userId);
          expect(docs[0]).toMatchObject({
            id: docId,
            state: 'ready',
            semanticState: 'ready',
            semanticModelKey: provider.modelKey,
          });

          // Paraphrase query now finds legacy cleared-source doc via 256-dim learned vector!
          const search = await searchCabinetDocuments(upgDb, userId, 'как работает журнал предзаписи и изоляция снимков в СУБД', {
            embeddingProvider: provider,
            queryCache: new QueryVectorCache(),
          });
          expect(search.mode).toBe('semantic');
          expect(search.results[0]?.documentId).toBe(docId);
        } finally {
          provider.close();
        }
      } finally {
        await upgDb.end();
        await admin.query(`drop schema ${schema} cascade`);
        await admin.end();
      }
    }, 15_000);
  });

  describe('2. Embedding Provider contract, validation, transport security, and caps', () => {
    const activeProviders: EmbeddingProvider[] = [];
    afterEach(() => {
      while (activeProviders.length > 0) activeProviders.pop()!.close();
    });

    it('defaults to disabled and blocks real network calls in test mode', async () => {
      const cfg = loadEmbeddingConfig({});
      expect(cfg.enabled).toBe(false);
      expect(loadEmbeddingConfig(process.env).allowNetwork).toBe(false);
      expect(loadEmbeddingConfig({ NODE_ENV: 'test' }).allowNetwork).toBe(false);

      const disabled = createEmbeddingProvider({ enabled: false });
      expect(disabled.enabled).toBe(false);
      await expect(disabled.embed(['hello'])).rejects.toMatchObject({
        code: 'embedding_disabled',
        transient: false,
      });

      const netBlocked = createEmbeddingProvider({
        enabled: true,
        route: 'getapi-ru',
        apiKey: 'secret-key-should-not-leak',
      });
      activeProviders.push(netBlocked);
      await expect(netBlocked.embed(['hello'])).rejects.toMatchObject({
        code: 'embedding_network_blocked',
        transient: false,
      });
    });

    it('validates GetAPI.ru request contract and numeric-loopback allowlist', async () => {
      let seenUrl = '';
      let seenHeaders: Record<string, string> = {};
      let seenBody: Record<string, unknown> = {};
      let seenRedirect: string | undefined;

      const fetchFn = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        seenUrl = String(input);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenRedirect = init?.redirect;
        // Return out-of-order indices to confirm re-ordering by data[].index.
        return new Response(
          JSON.stringify({
            object: 'list',
            model: EMBEDDING_MODEL_ID,
            data: [
              { index: 1, embedding: makeUnitVector({ 2: 1 }) },
              { index: 0, embedding: makeUnitVector({ 1: 1 }) },
            ],
            usage: { prompt_tokens: 12, total_tokens: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof globalThis.fetch;

      const provider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'rag-secret-123' },
        { fetch: fetchFn },
      );
      activeProviders.push(provider);

      const res = await provider.embed(['first text', 'second text']);
      expect(seenUrl).toBe(GETAPI_RU_EMBEDDINGS_URL);
      expect(seenHeaders.authorization).toBe('Bearer rag-secret-123');
      expect(seenRedirect).toBe('error');
      expect(seenBody).toEqual({
        model: EMBEDDING_MODEL_ID,
        input: ['first text', 'second text'],
        dimensions: EMBEDDING_DIMENSIONS,
        encoding_format: 'float',
      });
      expect(res.vectors[0]![1]).toBeCloseTo(1);
      expect(res.vectors[1]![2]).toBeCloseTo(1);
      expect(res.usage).toEqual({ promptTokens: 12, totalTokens: 12 });

      // Loopback endpoint validation: only numeric 127.0.0.1 or [::1] allowed.
      expect(validateLoopbackEndpoint('http://127.0.0.1:8081/v1/embeddings')).toBe('http://127.0.0.1:8081/v1/embeddings');
      expect(validateLoopbackEndpoint('http://[::1]:8081/v1/embeddings')).toBe('http://[::1]:8081/v1/embeddings');
      for (const bad of [
        'https://evil.example/v1/embeddings',
        'http://localhost:8081/v1/embeddings',
        'http://169.254.169.254/v1/embeddings',
        'http://user:pass@127.0.0.1:8081/v1/embeddings',
        'ftp://127.0.0.1/v1/embeddings',
        'http://127.0.0.1:8081/',
      ]) {
        expect(() => validateLoopbackEndpoint(bad)).toThrow(EmbeddingError);
      }
    });

    it('rejects malformed embeddings: wrong dim, non-finite, zero norm, wrong cardinality, duplicate index, wrong model, redirect, oversized', async () => {
      const makeProvider = (responseFactory: () => Response | Promise<Response>, maxResponseBytes?: number) => {
        const p = createEmbeddingProvider(
          { enabled: true, route: 'getapi-ru', apiKey: 'secret-token-xyz', maxResponseBytes },
          { fetch: (async () => responseFactory()) as typeof globalThis.fetch },
        );
        activeProviders.push(p);
        return p;
      };

      const validVec = makeUnitVector({ 0: 1 });

      // Wrong dimension (128 instead of 256)
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: EMBEDDING_MODEL_ID,
          data: [{ index: 0, embedding: new Array<number>(128).fill(1) }],
        }))).embed(['hello']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Non-finite value (null / non-number in JSON)
      const withNull = [...validVec] as (number | null)[];
      withNull[5] = null;
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: EMBEDDING_MODEL_ID,
          data: [{ index: 0, embedding: withNull }],
        }))).embed(['hello']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Zero norm vector
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: EMBEDDING_MODEL_ID,
          data: [{ index: 0, embedding: new Array<number>(256).fill(0) }],
        }))).embed(['hello']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Wrong cardinality (1 returned for 2 inputs)
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: EMBEDDING_MODEL_ID,
          data: [{ index: 0, embedding: validVec }],
        }))).embed(['a', 'b']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Duplicate index
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: EMBEDDING_MODEL_ID,
          data: [{ index: 0, embedding: validVec }, { index: 0, embedding: validVec }],
        }))).embed(['a', 'b']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Wrong model
      await expect(
        makeProvider(() => new Response(JSON.stringify({
          model: 'text-embedding-3-large',
          data: [{ index: 0, embedding: validVec }],
        }))).embed(['a']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Malformed JSON
      await expect(
        makeProvider(() => new Response('not-json{{{', { status: 200 })).embed(['a']),
      ).rejects.toMatchObject({ code: 'embedding_invalid_response', transient: false });

      // Redirect 302
      await expect(
        makeProvider(() => new Response(null, { status: 302, headers: { location: 'https://evil.example' } })).embed(['a']),
      ).rejects.toMatchObject({ code: 'embedding_redirect_rejected', transient: false });

      // Oversized response (streamed beyond maxResponseBytes)
      await expect(
        makeProvider(
          () => new Response(JSON.stringify({ model: EMBEDDING_MODEL_ID, pad: 'x'.repeat(5_000), data: [] }), { status: 200 }),
          2_048,
        ).embed(['a']),
      ).rejects.toMatchObject({ code: 'embedding_response_too_large', transient: false });

      // Auth failure error message never leaks secret key or user text
      try {
        await makeProvider(() => new Response('invalid api key secret-token-xyz', { status: 401 })).embed(['private user text']);
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(EmbeddingError);
        expect((err as EmbeddingError).code).toBe('embedding_auth_failed');
        expect((err as Error).message).not.toContain('secret-token-xyz');
        expect((err as Error).message).not.toContain('private user text');
      }
    });

    it('enforces bounded concurrency, daily budget caps, and clean close()', async () => {
      let current = 0;
      let peak = 0;
      const provider = createEmbeddingProvider(
        {
          enabled: true,
          route: 'getapi-ru',
          apiKey: 'k',
          maxConcurrency: 2,
          maxRequestsPerDay: 4,
        },
        {
          fetch: createMockFetch(async (body) => {
            current += 1;
            peak = Math.max(peak, current);
            await new Promise((r) => setTimeout(r, 25));
            current -= 1;
            return okEmbeddingsResponse(body.input);
          }),
        },
      );
      activeProviders.push(provider);

      await Promise.all([
        provider.embed(['one']),
        provider.embed(['two']),
        provider.embed(['three']),
        provider.embed(['four']),
      ]);
      expect(peak).toBeLessThanOrEqual(2);

      // 5th request exceeds maxRequestsPerDay=4 before hitting fetch.
      await expect(provider.embed(['five'])).rejects.toMatchObject({
        code: 'embedding_budget_exceeded',
        transient: false,
      });
    });
  });

  describe('3. Semantic indexing lifecycle: batching, crash resume, lease/consent fence, retries, opt-out, deletion, budget', () => {
    it('commits extracted fragments before remote call, embeds >16 fragments in batches, resumes after crash without duplicates, and handles opt-out/deletion', async () => {
      const userId = await createTestUser('lifecycle');
      const otherUserId = await createTestUser('lifecycle_other');

      // Generate a document with ~20 fragments (> MAX_EMBEDDING_BATCH_SIZE=16).
      const bigText = Array.from({ length: 20 }, (_, i) =>
        `Section ${i}: PostgreSQL MVCC WAL checkpoint tuning notes `.padEnd(1_060, `x`),
      ).join('\n');
      const doc = await uploadDocument(db, userId, { name: 'big.txt', format: 'txt', bytes: Buffer.from(bigText) });
      const otherDoc = await uploadDocument(db, otherUserId, {
        name: 'other.txt',
        format: 'txt',
        bytes: Buffer.from('Kubernetes cluster readiness probe guide'),
      });

      const { provider, calls } = createFakeSemanticProvider();
      try {
        // Opt in both users before extraction.
        await setSemanticConsent(db, userId, true);
        await setSemanticConsent(db, otherUserId, true);

        // Extraction commits fragments + clears source BEFORE any remote embedding call!
        expect(await indexNextDocument(db, new AbortController().signal, { semanticModelKey: provider.modelKey })).toBe(true);
        expect(await indexNextDocument(db, new AbortController().signal, { semanticModelKey: provider.modelKey })).toBe(true);
        expect(calls).toHaveLength(0);

        const { rows: [fragInfo] } = await db.query<{ n: number }>(
          'select count(*)::int as n from document_fragments where document_id = $1',
          [doc.id],
        );
        expect(fragInfo!.n).toBeGreaterThan(16);

        // Simulate partial batch + crash: claim manually, insert first 16 vectors, expire lease, then run worker to resume!
        const tStart = new Date('2026-12-09T12:00:00Z');
        const claimed = await claimSemanticDocument(db, provider.modelKey, { now: () => tStart, leaseMs: 10_000 });
        expect(claimed.claimed?.documentId).toBe(doc.id);
        expect(claimed.claimed?.missingFragments.length).toBe(fragInfo!.n);

        // Persist first 16 ordinals directly as if batch 1 finished before worker crash.
        for (let ord = 0; ord < 16; ord += 1) {
          const vecStr = `[${makeUnitVector({ 10: 1 }).join(',')}]`;
          await db.query(
            `insert into document_fragment_embeddings (document_id, ordinal, model_key, embedding)
             values ($1, $2, $3, $4::public.vector(256))`,
            [doc.id, ord, provider.modelKey, vecStr],
          );
        }

        // Advance time past lease expiry and run indexNextSemanticDocument — should ONLY embed remaining missing fragments!
        const tAfterLease = new Date(tStart.getTime() + 15_000);
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, {
          now: () => tAfterLease,
          leaseMs: 30_000,
        })).toBe(true);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.length).toBe(fragInfo!.n - 16);

        // Document is now atomically semantic_state='ready' with exact count of unique 256-dim rows.
        const docsAfter = await listDocuments(db, userId);
        expect(docsAfter[0]).toMatchObject({ id: doc.id, state: 'ready', semanticState: 'ready' });
        const { rows: [embCount] } = await db.query<{ n: number }>(
          'select count(*)::int as n from document_fragment_embeddings where document_id = $1 and model_key = $2',
          [doc.id, provider.modelKey],
        );
        expect(embCount!.n).toBe(fragInfo!.n);

        // Index other user's doc too.
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal)).toBe(true);

        // Populate query cache for userId.
        const queryCache = new QueryVectorCache();
        await searchCabinetDocuments(db, userId, 'WAL snapshot isolation', { embeddingProvider: provider, queryCache });
        expect(queryCache.size).toBe(1);

        // Opt-out removes ONLY userId's vectors & query cache, keeps extracted text ready, leaves otherUserId intact!
        const optOut = await setSemanticConsent(db, userId, false, { queryCache });
        expect(optOut.enabled).toBe(false);
        expect(optOut.deletedVectors).toBe(fragInfo!.n);
        expect(queryCache.size).toBe(0);
        expect((await getSemanticConsent(db, userId)).enabled).toBe(false);

        const docsAfterOptOut = await listDocuments(db, userId);
        expect(docsAfterOptOut[0]).toMatchObject({
          id: doc.id,
          state: 'ready',
          semanticState: 'not_requested',
          semanticModelKey: null,
        });
        // Extracted fragments still searchable lexically after opt-out.
        const lexRes = await searchCabinetDocuments(db, userId, 'PostgreSQL MVCC', {
          embeddingProvider: provider,
          queryCache,
        });
        expect(lexRes.mode).toBe('lexical');
        expect(lexRes.results.length).toBeGreaterThan(0);

        // Other user's embeddings remain untouched.
        const { rows: [otherEmb] } = await db.query<{ n: number }>(
          'select count(*)::int as n from document_fragment_embeddings where document_id = $1',
          [otherDoc.id],
        );
        expect(otherEmb!.n).toBe(1);

        // Deleting otherDoc cascades to document_fragment_embeddings.
        expect(await deleteDocument(db, otherUserId, otherDoc.id)).toBe(true);
        const { rows: [otherEmbAfter] } = await db.query<{ n: number }>(
          'select count(*)::int as n from document_fragment_embeddings where document_id = $1',
          [otherDoc.id],
        );
        expect(otherEmbAfter!.n).toBe(0);
      } finally {
        provider.close();
      }
    });

    it('rejects stale lease or mid-flight opt-out before persisting vectors', async () => {
      const userId = await createTestUser('fence');
      await setSemanticConsent(db, userId, true);
      const doc = await uploadDocument(db, userId, {
        name: 'fence.txt',
        format: 'txt',
        bytes: Buffer.from('Distributed cache invalidation TTL strategy'),
      });

      const modelKey = buildEmbeddingModelKey('getapi-ru');
      await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelKey });

      // Provider revokes consent mid-flight before returning embeddings!
      const provider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', modelKey },
        {
          fetch: createMockFetch(async (body) => {
            await setSemanticConsent(db, userId, false);
            return okEmbeddingsResponse(body.input);
          }),
        },
      );
      try {
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal)).toBe(true);
        const { rows: [cnt] } = await db.query<{ n: number }>(
          'select count(*)::int as n from document_fragment_embeddings where document_id = $1',
          [doc.id],
        );
        expect(cnt!.n).toBe(0);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          id: doc.id,
          state: 'ready',
          semanticState: 'not_requested',
        });
      } finally {
        provider.close();
      }
    });

    it('retries transient failures with bounded backoff (<=3 attempts), fails permanently on invalid response, and allows user retry', async () => {
      const userId = await createTestUser('retry');
      await setSemanticConsent(db, userId, true);
      const doc = await uploadDocument(db, userId, {
        name: 'retry.txt',
        format: 'txt',
        bytes: Buffer.from('gRPC bidirectional streaming protobuf contract'),
      });
      const modelKey = buildEmbeddingModelKey('getapi-ru');
      await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelKey });

      let callNum = 0;
      const provider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', modelKey },
        {
          fetch: createMockFetch(async (body) => {
            callNum += 1;
            if (callNum <= 2) {
              return new Response('server busy', { status: 503 });
            }
            if (callNum === 3) {
              // 3rd attempt returns permanent malformed response.
              return new Response(JSON.stringify({ model: 'wrong-model', data: [] }), { status: 200 });
            }
            return okEmbeddingsResponse(body.input);
          }),
        },
      );
      try {
        let nowMs = Date.parse('2026-12-09T14:00:00Z');
        const opts = { now: () => new Date(nowMs), retryBaseMs: 1_000, maxBackoffMs: 10_000, maxAttempts: 3 };

        // Attempt 1: 503 transient -> back to pending with backoff 1s
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, opts)).toBe(true);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          state: 'ready',
          semanticState: 'pending',
          semanticError: 'embedding_transient',
        });
        // Not eligible before backoff expires
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, opts)).toBe(false);

        // Attempt 2: after backoff -> 503 transient -> back to pending with backoff 2s
        nowMs += 1_500;
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, opts)).toBe(true);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          state: 'ready',
          semanticState: 'pending',
          semanticError: 'embedding_transient',
        });

        // Attempt 3: malformed response -> permanent failed, extracted document still ready!
        nowMs += 2_500;
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, opts)).toBe(true);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          state: 'ready',
          semanticState: 'failed',
          semanticError: 'embedding_invalid_response',
        });
        // Extracted material did NOT disappear!
        expect((await findDocumentFragments(db, userId, 'gRPC protobuf')).length).toBe(1);

        // User explicitly retries after fix -> succeeds!
        await expect(requestDocumentReindex(db, userId, doc.id, { modelKey })).resolves.toEqual({
          queued: true,
          semanticState: 'pending',
        });
        nowMs += 1_000;
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, opts)).toBe(true);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          state: 'ready',
          semanticState: 'ready',
          semanticError: null,
        });
      } finally {
        provider.close();
      }
    });

    it('enforces durable DB daily budget caps and per-user pending semantic quotas', async () => {
      const userId = await createTestUser('budget');
      await setSemanticConsent(db, userId, true);
      const d1 = await uploadDocument(db, userId, { name: 'b1.txt', format: 'txt', bytes: Buffer.from('OAuth2 PKCE token signing') });
      const d2 = await uploadDocument(db, userId, { name: 'b2.txt', format: 'txt', bytes: Buffer.from('OpenTelemetry p95 tail latency') });
      await indexNextDocument(db, new AbortController().signal);
      await indexNextDocument(db, new AbortController().signal);

      const { provider, calls } = createFakeSemanticProvider({ maxRequestsPerDay: 1 });
      try {
        // Queue d1 under tight pending quota = 1 doc; queuing d2 must reject!
        await requestDocumentReindex(db, userId, d1.id, {
          modelKey: provider.modelKey,
          quotas: { maxPendingSemanticDocumentsPerUser: 1 },
        });
        await expect(
          requestDocumentReindex(db, userId, d2.id, {
            modelKey: provider.modelKey,
            quotas: { maxPendingSemanticDocumentsPerUser: 1 },
          }),
        ).rejects.toThrow(/квота/i);

        // Use a dedicated future date so daily ledger row is isolated to this test.
        const fixedDay = new Date('2027-03-15T10:00:00Z');
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, {
          now: () => fixedDay,
          userBudgetLimits: { maxRequestsPerDay: 1 },
        })).toBe(true);
        expect(calls).toHaveLength(1);

        // Now queue d2 and run with same day & userBudgetLimits.maxRequestsPerDay = 1 -> fails with embedding_budget_exceeded WITHOUT calling fetch!
        await requestDocumentReindex(db, userId, d2.id, { modelKey: provider.modelKey });
        expect(await indexNextSemanticDocument(db, provider, new AbortController().signal, {
          now: () => fixedDay,
          userBudgetLimits: { maxRequestsPerDay: 1 },
        })).toBe(true);
        expect(calls).toHaveLength(1); // No 2nd external call!
        const docs = await listDocuments(db, userId);
        expect(docs.find((x) => x.id === d2.id)).toMatchObject({
          state: 'ready',
          semanticState: 'failed',
          semanticError: 'embedding_budget_exceeded',
        });
      } finally {
        provider.close();
      }
    });

    it('runs semantic indexing via startJobs background loop and stops cleanly', async () => {
      const userId = await createTestUser('bgjob');
      await setSemanticConsent(db, userId, true);
      const doc = await uploadDocument(db, userId, {
        name: 'bg.txt',
        format: 'txt',
        bytes: Buffer.from('Kafka dead-letter queue and backpressure handling'),
      });
      const { provider } = createFakeSemanticProvider();
      const jobs = startJobs({ db, log: captureLog([]), embeddingProvider: provider, semanticIndexIntervalMs: 120 });
      try {
        await vi.waitFor(
          async () => {
            expect(await listDocuments(db, userId)).toMatchObject([
              { id: doc.id, state: 'ready', semanticState: 'ready', semanticModelKey: provider.modelKey },
            ]);
          },
          { timeout: 4_000 },
        );
      } finally {
        await jobs.stop();
        provider.close();
      }
    });
  });

  describe('4. Semantic vs Lexical Paraphrase Retrieval (>=8/10 relevant top-4, reject unrelated) + RRF', () => {
    it('ranks >=8/10 Russian/English paraphrase fixtures in top-4 for both cabinet and pinned desktop, rejects unrelated queries, and caches query vectors', async () => {
      const userId = await createTestUser('paraphrase');
      const otherUserId = await createTestUser('paraphrase_other');
      await setSemanticConsent(db, userId, true);

      const corpus: { key: string; name: string; text: string }[] = [
        { key: 'mvcc', name: 'pg-mvcc.md', text: 'PostgreSQL MVCC uses write-ahead logging (WAL) and snapshot isolation with autovacuum.' },
        { key: 'cache', name: 'redis-cache.md', text: 'Redis cache invalidation prevents stale reads using bounded TTL and versioned keys.' },
        { key: 'k8s', name: 'k8s-probes.md', text: 'Kubernetes k8s pods configure liveness and readiness probes for zero-downtime rollouts.' },
        { key: 'grpc', name: 'grpc-stream.md', text: 'gRPC over HTTP/2 uses protobuf contracts with bidirectional streaming RPC.' },
        { key: 'oauth', name: 'oauth-jwt.md', text: 'OAuth2 with PKCE issues short-lived JWT tokens verified via rotating JWKS keys.' },
        { key: 'otel', name: 'otel-slo.md', text: 'OpenTelemetry tracing tracks p95 tail latency against strict service SLO targets.' },
        { key: 'kafka', name: 'kafka-dlq.md', text: 'Kafka consumers implement backpressure, idempotent processing, and dead-letter queues.' },
        { key: 'cicd', name: 'cicd-canary.md', text: 'CI/CD pipelines run blue-green and canary deployments with automated rollback.' },
        { key: 'rate', name: 'resilience.md', text: 'Token bucket rate limiting and circuit breaker patterns protect upstream APIs.' },
        { key: 'web', name: 'frontend-lcp.md', text: 'Improving Core Web Vitals LCP requires faster hydration and route bundle splitting.' },
      ];

      const { provider, calls } = createFakeSemanticProvider();
      const docIdsByKey = new Map<string, string>();
      try {
        for (const item of corpus) {
          const uploaded = await uploadDocument(db, userId, {
            name: item.name,
            format: 'md',
            bytes: Buffer.from(item.text),
          });
          docIdsByKey.set(item.key, uploaded.id);
        }
        // Upload a decoy doc for another user to verify isolation.
        await uploadDocument(db, otherUserId, {
          name: 'secret-other.md',
          format: 'md',
          bytes: Buffer.from('PostgreSQL MVCC WAL secret owned by another user'),
        });

        // Extract and semantically index all userId docs.
        while (await indexNextDocument(db, new AbortController().signal, { semanticModelKey: provider.modelKey })) { /* drain */ }
        while (await indexNextSemanticDocument(db, provider, new AbortController().signal)) { /* drain */ }

        // Open active meeting with pinned snapshot of all 10 docs.
        const meeting = await openMeeting(db, { userId, title: 'Paraphrase session', now: T0 });
        const pinned = await buildPinnedSnapshot(db, userId, meeting.meetingId);
        // Verify snapshot contains NO vector arrays!
        expect(JSON.stringify(pinned)).not.toContain('embedding');
        await db.query('update meetings set session_epoch = 1, session_snapshot = $2::jsonb where id = $1', [
          meeting.meetingId,
          JSON.stringify(pinned),
        ]);

        // 10 Russian/English paraphrase fixtures with ZERO exact lexical overlap against English corpus terms!
        const paraphraseFixtures: { expectedKey: string; query: string }[] = [
          { expectedKey: 'mvcc', query: 'как работает журнал предзаписи и многоверсионная изоляция снимков в СУБД' },
          { expectedKey: 'cache', query: 'инвалидация устаревших данных в быстром буфере памяти' },
          { expectedKey: 'k8s', query: 'оркестрация контейнеров и проверка готовности перед перезапуском подов' },
          { expectedKey: 'grpc', query: 'двунаправленный поток по бинарному контракту для удалённого вызова процедур' },
          { expectedKey: 'oauth', query: 'безопасная авторизация, делегированный доступ и ротация ключей подписи токенов' },
          { expectedKey: 'otel', query: 'трассировка запросов, хвостовые задержки и целевые уровни сервиса' },
          { expectedKey: 'kafka', query: 'брокер сообщений, обратное давление и идемпотентная обработка при повторной доставке' },
          { expectedKey: 'cicd', query: 'канареечная выкатка, непрерывная поставка и поэтапный выпуск с откатом релиза' },
          { expectedKey: 'rate', query: 'ограничение частоты запросов, троттлинг и предохранитель от сбоев при перегрузке' },
          { expectedKey: 'web', query: 'ускорение загрузки страницы, отрисовка главного элемента, гидратация и разделение бандла' },
        ];

        // Lexical-only baseline (no embedding provider) struggles on pure cross-lingual paraphrases.
        let lexicalHits = 0;
        for (const fixture of paraphraseFixtures) {
          const lex = await searchCabinetDocuments(db, userId, fixture.query);
          expect(lex.mode).toBe('lexical');
          if (lex.results.some((r) => r.documentId === docIdsByKey.get(fixture.expectedKey))) {
            lexicalHits += 1;
          }
        }
        expect(lexicalHits).toBeLessThan(5);

        // Semantic/hybrid retrieval hits >=8/10 (here 10/10) in top-4 for BOTH cabinet and desktop!
        const queryCache = new QueryVectorCache();
        let cabinetSemanticHits = 0;
        let desktopSemanticHits = 0;
        for (const fixture of paraphraseFixtures) {
          const expectedId = docIdsByKey.get(fixture.expectedKey)!;
          const cab = await searchCabinetDocuments(db, userId, fixture.query, {
            embeddingProvider: provider,
            queryCache,
          });
          expect(['semantic', 'hybrid']).toContain(cab.mode);
          expect(cab.results.length).toBeLessThanOrEqual(4);
          if (cab.results.some((r) => r.documentId === expectedId)) cabinetSemanticHits += 1;

          // Repeated query in desktop hits the scoped query vector cache!
          const callsBeforeDesktop = calls.length;
          const desk = await searchDesktopDocuments(
            db,
            { userId, meetingId: meeting.meetingId, query: fixture.query },
            { embeddingProvider: provider, queryCache, semanticBudgetMs: 1_000 },
          );
          expect(calls.length).toBe(callsBeforeDesktop); // Warm cache hit!
          expect(['semantic', 'hybrid']).toContain(desk.mode);
          expect(desk.fragments.length).toBeLessThanOrEqual(4);
          if (desk.fragments.some((f) => f.documentId === expectedId)) desktopSemanticHits += 1;
        }
        expect(cabinetSemanticHits).toBeGreaterThanOrEqual(8);
        expect(desktopSemanticHits).toBeGreaterThanOrEqual(8);

        // Unrelated queries must be rejected (empty results, no false matches).
        for (const unrelated of [
          'рецепт пирога с круассаном и закваской для выпечки',
          'глубоководные рыбы дельфины и коралловый риф в океанографии',
          'садоводство теплица и полив орхидей',
          'телескоп туманность и экзопланеты в созвездиях',
        ]) {
          const cab = await searchCabinetDocuments(db, userId, unrelated, { embeddingProvider: provider, queryCache });
          expect(cab.results).toEqual([]);
          const desk = await searchDesktopDocuments(
            db,
            { userId, meetingId: meeting.meetingId, query: unrelated },
            { embeddingProvider: provider, queryCache, semanticBudgetMs: 1_000 },
          );
          expect(desk.fragments).toEqual([]);
        }

        // Cross-user isolation on both cabinet and desktop.
        expect(
          (await searchDesktopDocuments(
            db,
            { userId: otherUserId, meetingId: meeting.meetingId, query: paraphraseFixtures[0]!.query },
            { embeddingProvider: provider, queryCache },
          )).fragments,
        ).toEqual([]);
      } finally {
        provider.close();
      }
    });

    it('fuses lexical and semantic ranks deterministically with RRF k=60 and (documentId, ordinal) tie-break', () => {
      const aId = '00000000-0000-0000-0000-000000000001';
      const bId = '00000000-0000-0000-0000-000000000002';
      const cId = '00000000-0000-0000-0000-000000000003';
      const fused = fuseRankedCandidates(
        [
          { documentId: bId, documentName: 'b', ordinal: 0, text: 'B0', lexicalScore: 1.0 },
          { documentId: aId, documentName: 'a', ordinal: 0, text: 'A0', lexicalScore: 1.0 },
        ],
        [
          { documentId: aId, documentName: 'a', ordinal: 0, text: 'A0', cosineDistance: 0.1 },
          { documentId: cId, documentName: 'c', ordinal: 0, text: 'C0', cosineDistance: 0.2 },
        ],
        { semanticActive: true },
      );
      expect(fused.mode).toBe('hybrid');
      // A0 appears in BOTH lists -> highest RRF score!
      expect(fused.results[0]?.documentId).toBe(aId);
      // B0 (rank 1 lex) vs C0 (rank 2 sem) -> B0 beats C0
      expect(fused.results[1]?.documentId).toBe(bId);
      expect(fused.results[2]?.documentId).toBe(cId);

      // Pure tie-break check: identical lexical scores, no semantic -> sorted by documentId asc, ordinal asc.
      const tie = fuseRankedCandidates(
        [
          { documentId: bId, documentName: 'b', ordinal: 1, text: 'B1', lexicalScore: 0.5 },
          { documentId: aId, documentName: 'a', ordinal: 2, text: 'A2', lexicalScore: 0.5 },
          { documentId: aId, documentName: 'a', ordinal: 0, text: 'A0', lexicalScore: 0.5 },
        ],
        [],
        { semanticActive: false },
      );
      expect(tie.mode).toBe('lexical');
      expect(tie.results.map((r) => `${r.documentId}:${r.ordinal}`)).toEqual([
        `${bId}:1`, // rank 1 beats rank 2/3 in RRF
        `${aId}:2`,
        `${aId}:0`,
      ]);
    });
  });

  describe('5. Desktop security invariants: unpinned docs, digest/version mismatch, mutable live text, model mismatch, timeout fallback, DTO safety', () => {
    it('never leaks unpinned docs, rejects digest mismatch & mutated live text, isolates model versions, and falls back to lexical within budget on timeout', async () => {
      const userId = await createTestUser('desk_sec');
      await setSemanticConsent(db, userId, true);

      const pinnedDoc = await uploadDocument(db, userId, {
        name: 'pinned.txt',
        format: 'txt',
        bytes: Buffer.from('Kubernetes k8s readiness probe configuration handbook'),
      });
      const modelV1 = buildEmbeddingModelKey('getapi-ru');
      const { provider: providerV1 } = createFakeSemanticProvider({ modelKey: modelV1 });
      const { provider: providerV2 } = createFakeSemanticProvider({ modelKey: 'loopback:text-embedding-3-small:256' });

      try {
        await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelV1 });
        await indexNextSemanticDocument(db, providerV1, new AbortController().signal);

        const meeting = await openMeeting(db, { userId, title: 'Pinned Security', now: T0 });
        const pinned = await buildPinnedSnapshot(db, userId, meeting.meetingId);
        await db.query('update meetings set session_epoch = 1, session_snapshot = $2::jsonb where id = $1', [
          meeting.meetingId,
          JSON.stringify(pinned),
        ]);

        // Upload & semantically index a NEW unpinned document AFTER meeting snapshot was pinned.
        const unpinnedDoc = await uploadDocument(db, userId, {
          name: 'unpinned.txt',
          format: 'txt',
          bytes: Buffer.from('OAuth2 PKCE JWT secret newly uploaded after meeting start'),
        });
        await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelV1 });
        await indexNextSemanticDocument(db, providerV1, new AbortController().signal);

        // Cabinet sees unpinned doc, desktop MUST NOT!
        expect((await searchCabinetDocuments(db, userId, 'безопасная авторизация ротация ключей подписи токенов', {
          embeddingProvider: providerV1,
          queryCache: new QueryVectorCache(),
        })).results.map((r) => r.documentId)).toContain(unpinnedDoc.id);

        expect((await searchDesktopDocuments(
          db,
          { userId, meetingId: meeting.meetingId, query: 'безопасная авторизация ротация ключей подписи токенов' },
          { embeddingProvider: providerV1, queryCache: new QueryVectorCache(), semanticBudgetMs: 1_000 },
        )).fragments).toEqual([]);

        // Model version mismatch: querying with providerV2 must NOT use modelV1 vectors -> lexical fallback!
        const wrongModel = await searchDesktopDocuments(
          db,
          { userId, meetingId: meeting.meetingId, query: 'оркестрация контейнеров и проверка готовности' },
          { embeddingProvider: providerV2, queryCache: new QueryVectorCache(), semanticBudgetMs: 1_000 },
        );
        expect(wrongModel.mode).toBe('lexical');
        expect(wrongModel.fragments).toEqual([]);

        // Desktop timeout fallback: slow embedding provider aborted and lexical fallback returned promptly with mode 'lexical'!
        let aborted = false;
        const { provider: slowProvider } = createFakeSemanticProvider({
          modelKey: modelV1,
          delayMs: 500,
          onCall: (_inputs, sig) => {
            sig?.addEventListener('abort', () => { aborted = true; }, { once: true });
          },
        });
        try {
          const started = Date.now();
          const fallback = await searchDesktopDocuments(
            db,
            { userId, meetingId: meeting.meetingId, query: 'Kubernetes readiness probe' },
            { embeddingProvider: slowProvider, queryCache: new QueryVectorCache(), semanticBudgetMs: 80 },
          );
          const elapsed = Date.now() - started;
          expect(elapsed).toBeLessThan(350);
          expect(aborted).toBe(true);
          expect(fallback.mode).toBe('lexical');
          expect(fallback.fragments).toHaveLength(1);
          expect(fallback.fragments[0]).toMatchObject({
            documentId: pinnedDoc.id,
            documentName: 'pinned.txt',
            label: 'Передано модели',
          });
          // Verify no vector arrays or internal lease fields leak in DTOs.
          expect(Object.keys(fallback.fragments[0]!)).not.toContain('embedding');
        } finally {
          slowProvider.close();
        }

        // Record an answer event referencing the pinned fragment and verify readDesktopAnswerFragment!
        const turnId = randomUUID();
        const pinnedFrag = (await findDesktopDocumentFragments(db, {
          userId,
          meetingId: meeting.meetingId,
          query: 'Kubernetes readiness',
        }))[0]!;
        await db.query(
          `insert into meeting_events (id, meeting_id, at, type, payload) values ($1, $2, $3, 'answer', $4::jsonb)`,
          [
            randomUUID(),
            meeting.meetingId,
            T0,
            JSON.stringify({
              turnId,
              text: 'Answer',
              materials: [{
                documentId: pinnedFrag.documentId,
                documentName: pinnedFrag.documentName,
                documentVersion: pinnedFrag.documentVersion,
                fragmentId: pinnedFrag.fragmentId,
                label: pinnedFrag.label,
              }],
            }),
          ],
        );
        const exactRead = await readDesktopAnswerFragment(db, {
          userId,
          meetingId: meeting.meetingId,
          turnId,
          documentId: pinnedFrag.documentId,
          version: pinnedFrag.documentVersion,
          fragmentId: pinnedFrag.fragmentId,
        });
        expect(exactRead.text).toContain('Kubernetes k8s readiness probe');

        // Mutating live document_fragments.text prevents semantic vector reuse AND never leaks mutated text!
        await db.query(
          "update document_fragments set text = 'MUTATED LIVE TEXT' where document_id = $1 and ordinal = 0",
          [pinnedDoc.id],
        );
        const afterTextMut = await searchDesktopDocuments(
          db,
          { userId, meetingId: meeting.meetingId, query: 'оркестрация контейнеров и проверка готовности' },
          { embeddingProvider: providerV1, queryCache: new QueryVectorCache(), semanticBudgetMs: 1_000 },
        );
        expect(afterTextMut.fragments).toEqual([]);

        const afterTextMutLex = await searchDesktopDocuments(
          db,
          { userId, meetingId: meeting.meetingId, query: 'Kubernetes readiness' },
          { embeddingProvider: providerV1, queryCache: new QueryVectorCache(), semanticBudgetMs: 1_000 },
        );
        expect(afterTextMutLex.fragments[0]?.text).not.toContain('MUTATED LIVE TEXT');
        expect(afterTextMutLex.fragments[0]?.text).toContain('Kubernetes k8s readiness probe');

        // Digest/version mismatch rejects pinned document completely (both search and readDesktopAnswerFragment)!
        await db.query("update documents set digest = repeat('f', 64) where id = $1", [pinnedDoc.id]);
        const afterDigestChange = await searchDesktopDocuments(
          db,
          { userId, meetingId: meeting.meetingId, query: 'Kubernetes readiness' },
          { embeddingProvider: providerV1, queryCache: new QueryVectorCache(), semanticBudgetMs: 1_000 },
        );
        expect(afterDigestChange.fragments).toEqual([]);
        await expect(readDesktopAnswerFragment(db, {
          userId,
          meetingId: meeting.meetingId,
          turnId,
          documentId: pinnedFrag.documentId,
          version: pinnedFrag.documentVersion,
          fragmentId: pinnedFrag.fragmentId,
        })).rejects.toThrow();
      } finally {
        providerV1.close();
        providerV2.close();
      }
    });
  });

  describe('6. Regression tests: desktop budget bounding, client disconnect abort, body-read timeout mapping, error labels', () => {
    it('bounds default desktop semantic budget to 50ms and maps body-read timeout/abort/transport errors cleanly', async () => {
      expect(DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS).toBe(50);
      expect(loadCoreConfig({}).ragEmbeddingQueryTimeoutMs).toBe(50);

      // Body-read timeout -> EmbeddingError('embedding_timeout', { transient: true, ambiguous: true })
      const timeoutProvider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', timeoutMs: 60 },
        {
          fetch: (async () => new Response(
            new ReadableStream({
              start() {
                // Headers arrive immediately; body never finishes.
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof globalThis.fetch,
        },
      );
      try {
        await expect(timeoutProvider.embed(['slow body'])).rejects.toMatchObject({
          code: 'embedding_timeout',
          transient: true,
          ambiguous: true,
        });
      } finally {
        timeoutProvider.close();
      }

      // Body-read transport error -> EmbeddingError('embedding_transient', { transient: true, ambiguous: true })
      const transportProvider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', timeoutMs: 2_000 },
        {
          fetch: (async () => new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('socket hang up'));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof globalThis.fetch,
        },
      );
      try {
        await expect(transportProvider.embed(['broken body'])).rejects.toMatchObject({
          code: 'embedding_transient',
          transient: true,
          ambiguous: true,
        });
      } finally {
        transportProvider.close();
      }

      // Body-read external abort -> EmbeddingError('embedding_aborted', { transient: false, ambiguous: true })
      const abortController = new AbortController();
      const abortProvider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', timeoutMs: 2_000 },
        {
          fetch: (async () => new Response(
            new ReadableStream({
              start() {
                setTimeout(() => abortController.abort(), 20);
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof globalThis.fetch,
        },
      );
      try {
        await expect(abortProvider.embed(['aborted body'], { signal: abortController.signal })).rejects.toMatchObject({
          code: 'embedding_aborted',
          transient: false,
          ambiguous: true,
        });
      } finally {
        abortProvider.close();
      }

      // Verify body-read timeout retries with backoff in indexNextSemanticDocument instead of permanent fail.
      const userId = await createTestUser('body_timeout');
      await setSemanticConsent(db, userId, true);
      await uploadDocument(db, userId, {
        name: 'body-timeout.txt',
        format: 'txt',
        bytes: Buffer.from('PostgreSQL MVCC WAL recovery notes'),
      });
      const modelKey = buildEmbeddingModelKey('getapi-ru');
      await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelKey });
      const retryProvider = createEmbeddingProvider(
        { enabled: true, route: 'getapi-ru', apiKey: 'k', modelKey, timeoutMs: 60 },
        {
          fetch: (async () => new Response(
            new ReadableStream({ start() { /* hang body */ } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof globalThis.fetch,
        },
      );
      try {
        expect(await indexNextSemanticDocument(db, retryProvider, new AbortController().signal, {
          maxAttempts: 3,
          retryBaseMs: 1_000,
        })).toBe(true);
        expect((await listDocuments(db, userId))[0]).toMatchObject({
          state: 'ready',
          semanticState: 'pending',
          semanticError: 'embedding_timeout',
        });
      } finally {
        retryProvider.close();
      }

      // Cabinet browser semantic error labels map embedding_auth_failed, embedding_rate_limited, lease_expired.
      const script = browserScript;
      expect(script).toContain('embedding_auth_failed:');
      expect(script).toContain('embedding_rate_limited:');
      expect(script).toContain('lease_expired:');
      expect(script).not.toContain('embedding_unauthorized:');
    });

    it('enforces budgetMs on /internal/desktop/document-search and /service/document-search and aborts on client disconnect', async () => {
      const userId = await createTestUser('http_budget');
      await setSemanticConsent(db, userId, true);
      await uploadDocument(db, userId, {
        name: 'budget.txt',
        format: 'txt',
        bytes: Buffer.from('Kubernetes readiness probe budget fallback fixture'),
      });
      const modelKey = buildEmbeddingModelKey('getapi-ru');
      await indexNextDocument(db, new AbortController().signal, { semanticModelKey: modelKey });

      const { provider: indexer } = createFakeSemanticProvider({ modelKey });
      try {
        await indexNextSemanticDocument(db, indexer, new AbortController().signal);
      } finally {
        indexer.close();
      }

      const meeting = await openMeeting(db, { userId, title: 'HTTP Budget', now: T0 });
      const pinned = await buildPinnedSnapshot(db, userId, meeting.meetingId);
      await db.query('update meetings set session_epoch = 1, session_snapshot = $2::jsonb where id = $1', [
        meeting.meetingId,
        JSON.stringify(pinned),
      ]);

      let startedCount = 0;
      let abortedCount = 0;
      let notifyStarted: (() => void) | null = null;
      const { provider: slowProvider } = createFakeSemanticProvider({
        modelKey,
        delayMs: 1_500,
        onCall: (_inputs, sig) => {
          startedCount += 1;
          notifyStarted?.();
          notifyStarted = null;
          sig?.addEventListener('abort', () => { abortedCount += 1; }, { once: true });
        },
      });

      const config = {
        ...loadCoreConfig({ RAG_EMBEDDING_QUERY_TIMEOUT_MS: '2000' }),
        nodeSecret: 'rag-test-secret',
      };
      const app = createCoreApp({
        db,
        signer: { sign: async () => 'unused', jwks: () => ({ keys: [] }) },
        mailer: { sendCode: async () => undefined },
        config,
        log: captureLog([]),
        embeddingProvider: slowProvider,
      });

      try {
        const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

        // 1. Rejects out-of-range budgetMs on /internal/desktop/document-search.
        const badBudget = await fetch(`${baseUrl}/internal/desktop/document-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-node-secret': 'rag-test-secret' },
          body: JSON.stringify({ userId, meetingId: meeting.meetingId, query: 'Kubernetes readiness', budgetMs: 10 }),
        });
        expect(badBudget.status).toBe(400);
        await badBudget.text();

        // 2. budgetMs=80 caps semantic strictly below 80-25=55ms even when config timeout is 2000ms, returning lexical fallback.
        const startedAt = Date.now();
        const desktopRes = await fetch(`${baseUrl}/internal/desktop/document-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-node-secret': 'rag-test-secret' },
          body: JSON.stringify({ userId, meetingId: meeting.meetingId, query: 'Kubernetes readiness', budgetMs: 80 }),
        });
        const desktopElapsed = Date.now() - startedAt;
        expect(desktopRes.status).toBe(200);
        expect(desktopElapsed).toBeLessThan(400);
        const desktopBody = await desktopRes.json() as { mode: string; fragments: unknown[] };
        expect(desktopBody.mode).toBe('lexical');
        expect(desktopBody.fragments).toHaveLength(1);

        // 3. /service/document-search also respects bounded budget and falls back to lexical promptly.
        const svcStartedAt = Date.now();
        const svcRes = await fetch(`${baseUrl}/service/document-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-node-secret': 'rag-test-secret' },
          body: JSON.stringify({ meetingId: meeting.meetingId, query: 'Kubernetes readiness', budgetMs: 80 }),
        });
        const svcElapsed = Date.now() - svcStartedAt;
        expect(svcRes.status).toBe(200);
        expect(svcElapsed).toBeLessThan(400);
        const svcBody = await svcRes.json() as { fragments: string[] };
        expect(svcBody.fragments).toHaveLength(1);

        // 4. Client disconnect mid-flight aborts in-flight semantic call via reply.raw 'close'.
        const abortsBefore = abortedCount;
        const callStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
        const clientAc = new AbortController();
        const inFlightReq = fetch(`${baseUrl}/internal/desktop/document-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-node-secret': 'rag-test-secret' },
          body: JSON.stringify({
            userId,
            meetingId: meeting.meetingId,
            query: 'уникальный запрос для проверки обрыва клиента',
            budgetMs: 2_000,
          }),
          signal: clientAc.signal,
        }).catch(() => undefined);

        await callStarted;
        clientAc.abort();
        await inFlightReq;
        await vi.waitFor(() => {
          expect(abortedCount).toBeGreaterThan(abortsBefore);
        }, { timeout: 1_000 });
        expect(startedCount).toBeGreaterThanOrEqual(3);
      } finally {
        slowProvider.close();
        app.server.closeAllConnections?.();
        await app.close();
      }
    });
  });
});
