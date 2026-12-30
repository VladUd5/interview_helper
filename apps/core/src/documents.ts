import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { assertUsageGrant, requireEntitlement } from './entitlements.js';
import { stripNul } from './nul.js';
import {
  EmbeddingError,
  type EmbeddingBudgetLimits,
  type EmbeddingProvider,
  MAX_EMBEDDING_BATCH_SIZE,
  formatPgVector,
} from './embedding-provider.js';
import {
  type CabinetSearchResponse,
  type QueryVectorCache,
  type RetrievalOptions,
  defaultQueryVectorCache,
  embedWithBudget,
  searchCabinetHybrid,
} from './document-retrieval.js';

import {
  extractDocxText,
  SUPPORTED_DOCUMENT_FORMATS,
  validateDocumentContent,
  type DocumentFormat,
} from './document-formats.js';

export { extractDocxText, SUPPORTED_DOCUMENT_FORMATS, validateDocumentContent, type DocumentFormat };

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_DOCUMENT_BASE64 = Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4;
const MAX_TEXT = 256_000;
const MAX_FRAGMENT_CHARS = 1_200;
const FRAGMENT_OVERLAP = 150;

export const MAX_DOCUMENTS_PER_USER = 100;
export const MAX_FRAGMENTS_PER_USER = 2_000;
export const MAX_PENDING_SEMANTIC_DOCUMENTS_PER_USER = 20;
export const MAX_PENDING_SEMANTIC_FRAGMENTS_PER_USER = 500;
export const DEFAULT_SEMANTIC_LEASE_MS = 60_000;
export const DEFAULT_SEMANTIC_MAX_ATTEMPTS = 3;
export const DEFAULT_SEMANTIC_RETRY_BASE_MS = 2_000;
export const DEFAULT_SEMANTIC_MAX_BACKOFF_MS = 30_000;

export type DocumentExtractionState = 'pending' | 'ready' | 'failed';
export type SemanticIndexState = 'not_requested' | 'pending' | 'processing' | 'ready' | 'failed';

export interface DocumentSummary {
  id: string;
  name: string;
  format: DocumentFormat;
  state: DocumentExtractionState;
  createdAt: Date;
  semanticState: SemanticIndexState;
  semanticModelKey: string | null;
  semanticError: string | null;
  fragmentCount?: number;
  charCount?: number;
  sizeBytes?: number | null;
  errorMessage?: string | null;
  duplicate?: boolean;
}

export interface SemanticQuotas {
  maxDocumentsPerUser: number;
  maxFragmentsPerUser: number;
  maxPendingSemanticDocumentsPerUser: number;
  maxPendingSemanticFragmentsPerUser: number;
}

const DEFAULT_QUOTAS: SemanticQuotas = {
  maxDocumentsPerUser: MAX_DOCUMENTS_PER_USER,
  maxFragmentsPerUser: MAX_FRAGMENTS_PER_USER,
  maxPendingSemanticDocumentsPerUser: MAX_PENDING_SEMANTIC_DOCUMENTS_PER_USER,
  maxPendingSemanticFragmentsPerUser: MAX_PENDING_SEMANTIC_FRAGMENTS_PER_USER,
};

function resolveQuotas(overrides?: Partial<SemanticQuotas>): SemanticQuotas {
  return {
    maxDocumentsPerUser: overrides?.maxDocumentsPerUser ?? DEFAULT_QUOTAS.maxDocumentsPerUser,
    maxFragmentsPerUser: overrides?.maxFragmentsPerUser ?? DEFAULT_QUOTAS.maxFragmentsPerUser,
    maxPendingSemanticDocumentsPerUser: overrides?.maxPendingSemanticDocumentsPerUser ?? DEFAULT_QUOTAS.maxPendingSemanticDocumentsPerUser,
    maxPendingSemanticFragmentsPerUser: overrides?.maxPendingSemanticFragmentsPerUser ?? DEFAULT_QUOTAS.maxPendingSemanticFragmentsPerUser,
  };
}

export function documentBytes(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES || bytes.toString('base64') !== value) {
    throw new CoreError('invalid', 'Недопустимый файл или размер');
  }
  return bytes;
}

export async function uploadDocument(
  db: Db,
  userId: string,
  input: { name: string; format: DocumentFormat; bytes: Buffer },
  options?: { quotas?: Partial<SemanticQuotas> },
): Promise<DocumentSummary> {
  const { format, bytes } = input;
  validateDocumentContent(format, bytes);
  const quotas = resolveQuotas(options?.quotas);
  const digest = createHash('sha256').update(bytes).digest('hex');

  const client = await db.connect();
  try {
    await client.query('begin');
    const plan = await requireEntitlement(db, client, userId);
    const { rows: [existing] } = await client.query<DocumentSummary>(
      `select d.id, d.name, d.format, d.state, d.created_at as "createdAt",
              d.semantic_state as "semanticState", d.semantic_model_key as "semanticModelKey",
              d.semantic_error as "semanticError",
              d.error_message as "errorMessage",
              coalesce(d.size_bytes, octet_length(d.source))::int as "sizeBytes",
              coalesce(f.fragment_count, 0)::int as "fragmentCount",
              coalesce(f.char_count, 0)::int as "charCount"
       from documents d
       left join (
         select document_id,
                count(*)::int as fragment_count,
                coalesce(sum(char_length(text)), 0)::int as char_count
         from document_fragments
         group by document_id
       ) f on f.document_id = d.id
       where d.user_id = $1 and d.format = $2 and d.digest = $3`,
      [userId, format, digest],
    );
    if (existing) {
      await client.query('commit');
      return { ...existing, duplicate: true };
    }

    const { rows: [countRow] } = await client.query<{ n: number }>(
      'select count(*)::int as n from documents where user_id = $1',
      [userId],
    );
    const count = countRow?.n ?? 0;
    if (plan && count >= plan.limits.document_count) throw new CoreError('access_denied', 'Превышен лимит документов для аккаунта');
    if (count >= quotas.maxDocumentsPerUser) {
      throw new CoreError('invalid', 'Превышен лимит документов для аккаунта');
    }

    const insertedId = randomUUID();
    const { rows: [doc] } = await client.query<DocumentSummary>(
      `insert into documents (id, user_id, name, format, digest, source, size_bytes) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (user_id, format, digest) do update set digest = excluded.digest
       returning id, name, format, state, created_at as "createdAt",
                 semantic_state as "semanticState", semantic_model_key as "semanticModelKey",
                 semantic_error as "semanticError",
                 error_message as "errorMessage",
                 coalesce(size_bytes, octet_length(source))::int as "sizeBytes"`,
      [insertedId, userId, input.name, format, digest, bytes, bytes.length],
    );
    await client.query('commit');
    return {
      ...doc!,
      fragmentCount: 0,
      charCount: 0,
      duplicate: doc!.id !== insertedId,
    };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listDocuments(db: Db, userId: string): Promise<DocumentSummary[]> {
  const { rows } = await db.query<DocumentSummary>(
    `select d.id, d.name, d.format, d.state, d.created_at as "createdAt",
            d.semantic_state as "semanticState", d.semantic_model_key as "semanticModelKey",
            d.semantic_error as "semanticError",
            d.error_message as "errorMessage",
            coalesce(d.size_bytes, octet_length(d.source))::int as "sizeBytes",
            coalesce(f.fragment_count, 0)::int as "fragmentCount",
            coalesce(f.char_count, 0)::int as "charCount"
     from documents d
     left join (
       select document_id,
              count(*)::int as fragment_count,
              coalesce(sum(char_length(text)), 0)::int as char_count
       from document_fragments
       group by document_id
     ) f on f.document_id = d.id
     where d.user_id = $1
     order by d.created_at desc, d.id desc`,
    [userId],
  );
  return rows;
}

export async function deleteDocument(
  db: Db,
  userId: string,
  id: string,
  options?: { queryCache?: QueryVectorCache },
): Promise<boolean> {
  const { rowCount } = await db.query('delete from documents where id = $1 and user_id = $2', [id, userId]);
  if (rowCount === 1) {
    defaultQueryVectorCache.clearForUser(userId);
    options?.queryCache?.clearForUser(userId);
    return true;
  }
  return false;
}

async function extractPdf(bytes: Buffer, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('pdftotext', ['-enc', 'UTF-8', '-', '-'], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let size = 0;
    let error: Error | undefined;
    const chunks: Buffer[] = [];
    child.stdin.on('error', () => undefined);
    child.on('error', (cause) => { error = cause; });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_TEXT * 4) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (error || code !== 0) reject(error ?? new Error('PDF extraction failed'));
      else {
        try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch (cause) { reject(cause); }
      }
    });
    child.stdin.end(bytes);
  });
}

function fragments(text: string): string[] {
  const result: string[] = [];
  // Slice code points instead of UTF-16 units so a fragment never splits a surrogate pair.
  const chars = Array.from(text);
  for (let start = 0; start < chars.length;) {
    const end = Math.min(start + MAX_FRAGMENT_CHARS, chars.length);
    const fragment = chars.slice(start, end).join('').trim();
    if (fragment) result.push(fragment);
    if (end === chars.length) break;
    start = end - FRAGMENT_OVERLAP;
  }
  return result;
}

/** Legacy 128-dim column filler retained only for schema rollout compatibility; never used for retrieval. */
function legacyHashVector(text: string): string | undefined {
  const bins = Array<number>(128).fill(0);
  let found = false;
  for (const token of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const hash = createHash('sha256').update(token[0]).digest();
    const index = hash[0]! % bins.length;
    bins[index] = bins[index]! + 1;
    found = true;
  }
  return found ? JSON.stringify(bins) : undefined;
}

async function pendingSemanticCounts(
  client: Pick<Db, 'query'>,
  userId: string,
  excludeDocumentId?: string,
): Promise<{ docs: number; fragments: number }> {
  const { rows: [row] } = await client.query<{ docs: number; fragments: number }>(
    `select
       count(distinct d.id)::int as docs,
       count(f.ordinal)::int as fragments
     from documents d
     left join document_fragments f on f.document_id = d.id
     where d.user_id = $1
       and d.state = 'ready'
       and d.semantic_state in ('pending', 'processing')
       and ($2::uuid is null or d.id <> $2::uuid)`,
    [userId, excludeDocumentId ?? null],
  );
  return { docs: row?.docs ?? 0, fragments: row?.fragments ?? 0 };
}

/**
 * Claims one pending document for text extraction with a row lock.
 * Commits extracted fragments before any remote semantic embedding call.
 * Failed extraction is terminal; a DB error rolls back for retry.
 */
export async function indexNextDocument(
  db: Db,
  signal: AbortSignal,
  options?: { semanticModelKey?: string; quotas?: Partial<SemanticQuotas> },
): Promise<boolean> {
  signal.throwIfAborted();
  const quotas = resolveQuotas(options?.quotas);
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [doc] } = await client.query<{ id: string; user_id: string; format: DocumentFormat; source: Buffer }>(
      `select id, user_id, format, source from documents where state = 'pending'
       order by created_at, id limit 1 for update skip locked`,
    );
    if (!doc) { await client.query('commit'); return false; }
    let text: string | undefined;
    let errorMessage: string | null = null;
    try {
      const raw = doc.format === 'pdf'
        ? await extractPdf(doc.source, signal)
        : doc.format === 'docx'
          ? extractDocxText(doc.source)
          : new TextDecoder('utf-8', { fatal: true }).decode(doc.source);
      const clean = stripNul(raw).trim();
      if (!clean) {
        errorMessage = 'В документе не найден текст для индексации';
      } else if (clean.length > MAX_TEXT) {
        errorMessage = 'Текст документа превышает допустимый лимит (256 000 символов)';
      } else {
        text = clean;
      }
    } catch (cause) {
      /* Do not log untrusted content or extractor errors. */
      if (doc.format === 'pdf') {
        const name = (cause as Error | undefined)?.name;
        errorMessage = !signal.aborted && (name === 'AbortError' || name === 'TimeoutError')
          ? 'Превышено время обработки PDF-документа'
          : 'Не удалось извлечь текст из PDF — файл повреждён или защищён';
      } else if (doc.format === 'docx') {
        errorMessage = cause instanceof CoreError
          ? cause.message
          : 'Не удалось извлечь текст из DOCX — файл повреждён';
      } else {
        errorMessage = 'Не удалось прочитать текстовый файл — проверьте кодировку UTF-8';
      }
    }
    signal.throwIfAborted();
    const indexed = (text ? fragments(text) : []).flatMap((part) => {
      const embedding = legacyHashVector(part);
      return embedding ? [{ part, embedding }] : [];
    });

    let extractionReady = false;
    if (indexed.length > 0) {
      const { rows: [fragCount] } = await client.query<{ n: number }>(
        `select count(*)::int as n
         from document_fragments f
         join documents d on d.id = f.document_id
         where d.user_id = $1 and d.id <> $2`,
        [doc.user_id, doc.id],
      );
      if ((fragCount?.n ?? 0) + indexed.length <= quotas.maxFragmentsPerUser) {
        await client.query(
          `insert into document_fragments (document_id, ordinal, text, embedding)
           select $1, ordinality - 1, part, embedding::public.vector
           from unnest($2::text[], $3::text[]) with ordinality as x(part, embedding, ordinality)
           on conflict (document_id, ordinal) do nothing`,
          [doc.id, indexed.map((item) => item.part), indexed.map((item) => item.embedding)],
        );
        extractionReady = true;
        errorMessage = null;
      } else {
        errorMessage = 'Превышен лимит фрагментов для аккаунта — удалите лишние документы';
      }
    } else if (!errorMessage) {
      errorMessage = 'В документе не найдено слов для поиска';
    }

    let queueSemantic = false;
    const semanticModelKey = options?.semanticModelKey?.trim() || undefined;
    if (extractionReady && semanticModelKey) {
      const { rows: [consent] } = await client.query<{ enabled: boolean }>(
        'select enabled from user_embedding_settings where user_id = $1',
        [doc.user_id],
      );
      if (consent?.enabled) {
        const pending = await pendingSemanticCounts(client, doc.user_id, doc.id);
        if (
          pending.docs + 1 <= quotas.maxPendingSemanticDocumentsPerUser
          && pending.fragments + indexed.length <= quotas.maxPendingSemanticFragmentsPerUser
        ) {
          queueSemantic = true;
        }
      }
    }

    if (queueSemantic && semanticModelKey) {
      await client.query(
        `update documents
         set state = 'ready',
             source = null,
             error_message = null,
             semantic_state = 'pending',
             semantic_model_key = $2,
             semantic_attempts = 0,
             semantic_available_at = null,
             semantic_lease_token = null,
             semantic_lease_until = null,
             semantic_error = null
         where id = $1`,
        [doc.id, semanticModelKey],
      );
    } else {
      await client.query(
        'update documents set state = $2, source = null, error_message = $3 where id = $1',
        [doc.id, extractionReady ? 'ready' : 'failed', extractionReady ? null : errorMessage],
      );
    }

    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface SemanticConsentStatus {
  enabled: boolean;
  updatedAt: Date | null;
}

export async function getSemanticConsent(db: Db, userId: string): Promise<SemanticConsentStatus> {
  const { rows: [row] } = await db.query<{ enabled: boolean; updatedAt: Date }>(
    'select enabled, updated_at as "updatedAt" from user_embedding_settings where user_id = $1',
    [userId],
  );
  return row ? { enabled: row.enabled, updatedAt: row.updatedAt } : { enabled: false, updatedAt: null };
}

export interface SetSemanticConsentOptions {
  modelKey?: string;
  enqueueExisting?: boolean;
  queryCache?: QueryVectorCache;
  quotas?: Partial<SemanticQuotas>;
}

export interface SetSemanticConsentResult {
  enabled: boolean;
  updatedAt: Date;
  queuedDocuments: number;
  deletedVectors: number;
}

/**
 * Explicit user opt-in / opt-out for external semantic embeddings.
 * Opt-out cancels pending/processing semantic jobs, deletes all remote-derived vectors for the user,
 * and clears scoped query caches without removing extracted document text.
 */
export async function setSemanticConsent(
  db: Db,
  userId: string,
  enabled: boolean,
  options?: SetSemanticConsentOptions,
): Promise<SetSemanticConsentResult> {
  const quotas = resolveQuotas(options?.quotas);
  const client = await db.connect();
  try {
    await client.query('begin');
    if (enabled) await requireEntitlement(db, client, userId, { kind: 'embedding_requests' });
    else await client.query('select 1 from users where id=$1 for no key update', [userId]);
    const { rows: [setting] } = await client.query<{ enabled: boolean; updatedAt: Date }>(
      `insert into user_embedding_settings (user_id, enabled, updated_at)
       values ($1, $2, now())
       on conflict (user_id) do update set enabled = excluded.enabled, updated_at = now()
       returning enabled, updated_at as "updatedAt"`,
      [userId, enabled],
    );

    let queuedDocuments = 0;
    let deletedVectors = 0;

    if (!enabled) {
      await client.query(
        `update documents
         set semantic_state = 'not_requested',
             semantic_model_key = null,
             semantic_attempts = 0,
             semantic_available_at = null,
             semantic_lease_token = null,
             semantic_lease_until = null,
             semantic_error = null
         where user_id = $1`,
        [userId],
      );
      const del = await client.query(
        `delete from document_fragment_embeddings e
         using documents d
         where e.document_id = d.id and d.user_id = $1`,
        [userId],
      );
      deletedVectors = del.rowCount ?? 0;
    } else if (options?.enqueueExisting && options.modelKey?.trim()) {
      const modelKey = options.modelKey.trim();
      const pending = await pendingSemanticCounts(client, userId);
      let remainingDocs = Math.max(0, quotas.maxPendingSemanticDocumentsPerUser - pending.docs);
      let remainingFrags = Math.max(0, quotas.maxPendingSemanticFragmentsPerUser - pending.fragments);

      if (remainingDocs > 0 && remainingFrags > 0) {
        const { rows: candidates } = await client.query<{ id: string; fragment_count: number }>(
          `select d.id, count(f.ordinal)::int as fragment_count
           from documents d
           join document_fragments f on f.document_id = d.id
           where d.user_id = $1
             and d.state = 'ready'
             and not (d.semantic_state in ('ready', 'pending', 'processing') and d.semantic_model_key = $2)
           group by d.id
           order by d.created_at asc, d.id asc`,
          [userId, modelKey],
        );

        const toQueue: string[] = [];
        for (const candidate of candidates) {
          if (remainingDocs <= 0) break;
          if (candidate.fragment_count <= 0 || candidate.fragment_count > remainingFrags) continue;
          toQueue.push(candidate.id);
          remainingDocs -= 1;
          remainingFrags -= candidate.fragment_count;
        }

        if (toQueue.length > 0) {
          const updated = await client.query(
            `update documents
             set semantic_state = 'pending',
                 semantic_model_key = $2,
                 semantic_attempts = 0,
                 semantic_available_at = null,
                 semantic_lease_token = null,
                 semantic_lease_until = null,
                 semantic_error = null
             where id = any($1::uuid[]) and user_id = $3 and state = 'ready'`,
            [toQueue, modelKey, userId],
          );
          queuedDocuments = updated.rowCount ?? 0;
        }
      }
    }

    await client.query('commit');

    if (!enabled) {
      defaultQueryVectorCache.clearForUser(userId);
      options?.queryCache?.clearForUser(userId);
    }

    return {
      enabled: setting!.enabled,
      updatedAt: setting!.updatedAt,
      queuedDocuments,
      deletedVectors,
    };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function requestDocumentReindex(
  db: Db,
  userId: string,
  documentId: string,
  options: { modelKey: string; quotas?: Partial<SemanticQuotas> },
): Promise<{ queued: boolean; semanticState: SemanticIndexState }> {
  const modelKey = options.modelKey.trim();
  if (!modelKey) throw new CoreError('invalid', 'Модель семантической индексации не задана');
  const quotas = resolveQuotas(options.quotas);

  const client = await db.connect();
  try {
    await client.query('begin');
    const plan = await requireEntitlement(db, client, userId);
    const { rows: [consent] } = await client.query<{ enabled: boolean }>(
      'select enabled from user_embedding_settings where user_id = $1',
      [userId],
    );
    if (!consent?.enabled) {
      throw new CoreError('access_denied', 'Сначала включите согласие на семантическую индексацию');
    }

    const { rows: [doc] } = await client.query<{
      id: string; state: DocumentExtractionState; semantic_state: SemanticIndexState; semantic_model_key: string | null;
    }>(
      `select d.id, d.state, d.semantic_state, d.semantic_model_key
       from documents d
       where d.id = $1 and d.user_id = $2
       for update`,
      [documentId, userId],
    );
    if (!doc) throw new CoreError('not_found');
    if (plan) {
      if (doc.semantic_model_key === modelKey && ['pending', 'processing', 'ready'].includes(doc.semantic_state)) {
        await client.query('commit');
        return { queued: false, semanticState: doc.semantic_state };
      }
      await requireEntitlement(db, client, userId, { kind: 'embedding_requests' });
    }
    const { rows: [fragRow] } = await client.query<{ n: number }>(
      'select count(*)::int as n from document_fragments where document_id = $1',
      [doc.id],
    );
    const fragmentCount = fragRow?.n ?? 0;
    if (doc.state !== 'ready' || fragmentCount <= 0) {
      throw new CoreError('invalid', 'Документ ещё не готов для семантической индексации');
    }

    const pending = await pendingSemanticCounts(client, userId, doc.id);
    if (
      pending.docs + 1 > quotas.maxPendingSemanticDocumentsPerUser
      || pending.fragments + fragmentCount > quotas.maxPendingSemanticFragmentsPerUser
    ) {
      throw new CoreError('invalid', 'Превышена квота очереди семантической индексации');
    }

    await client.query(
      `update documents
       set semantic_state = 'pending',
           semantic_model_key = $2,
           semantic_attempts = 0,
           semantic_available_at = null,
           semantic_lease_token = null,
           semantic_lease_until = null,
           semantic_error = null
       where id = $1 and user_id = $3`,
      [doc.id, modelKey, userId],
    );
    await client.query('commit');
    return { queued: true, semanticState: 'pending' };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const retrySemanticIndex = requestDocumentReindex;

export interface SemanticClaim {
  documentId: string;
  userId: string;
  digest: string;
  modelKey: string;
  leaseToken: string;
  attempts: number;
  totalFragments: number;
  missingFragments: { ordinal: number; text: string }[];
}

export interface SemanticIndexOptions {
  now?: () => Date;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  maxBackoffMs?: number;
  batchSize?: number;
  userBudgetLimits?: Partial<EmbeddingBudgetLimits>;
}

/**
 * Claims one pending (or expired-lease) ready document for semantic indexing via FOR UPDATE SKIP LOCKED
 * and commits the claim before any remote embedding call happens.
 */
export async function claimSemanticDocument(
  db: Db,
  modelKey: string,
  options?: Pick<SemanticIndexOptions, 'now' | 'leaseMs' | 'maxAttempts'>,
): Promise<{ claimed?: SemanticClaim; exhaustedFailed?: boolean }> {
  const now = (options?.now ?? (() => new Date()))();
  const leaseMs = Math.max(5_000, options?.leaseMs ?? DEFAULT_SEMANTIC_LEASE_MS);
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_SEMANTIC_MAX_ATTEMPTS);

  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [doc] } = await client.query<{
      id: string;
      user_id: string;
      digest: string;
      semantic_attempts: number;
    }>(
      `select d.id, d.user_id, d.digest, d.semantic_attempts
       from documents d
       join user_embedding_settings ues on ues.user_id = d.user_id and ues.enabled = true
       where d.state = 'ready'
         and d.semantic_model_key = $1
         and (
           (d.semantic_state = 'pending' and (d.semantic_available_at is null or d.semantic_available_at <= $2))
           or (d.semantic_state = 'processing' and d.semantic_lease_until <= $2)
         )
       order by coalesce(d.semantic_available_at, d.created_at) asc, d.created_at asc, d.id asc
       limit 1
       for update of d skip locked`,
      [modelKey, now],
    );
    if (!doc) {
      await client.query('commit');
      return {};
    }

    if (doc.semantic_attempts >= maxAttempts) {
      await client.query(
        `update documents
         set semantic_state = 'failed',
             semantic_available_at = null,
             semantic_lease_token = null,
             semantic_lease_until = null,
             semantic_error = 'lease_expired'
         where id = $1`,
        [doc.id],
      );
      await client.query('commit');
      return { exhaustedFailed: true };
    }

    const leaseToken = randomUUID();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const nextAttempts = doc.semantic_attempts + 1;

    await client.query(
      `update documents
       set semantic_state = 'processing',
           semantic_attempts = $2,
           semantic_lease_token = $3,
           semantic_lease_until = $4,
           semantic_error = null
       where id = $1`,
      [doc.id, nextAttempts, leaseToken, leaseUntil],
    );

    const { rows: missingFragments } = await client.query<{ ordinal: number; text: string }>(
      `select f.ordinal, f.text
       from document_fragments f
       left join document_fragment_embeddings e
         on e.document_id = f.document_id and e.ordinal = f.ordinal and e.model_key = $2
       where f.document_id = $1 and e.document_id is null
       order by f.ordinal asc`,
      [doc.id, modelKey],
    );
    const { rows: [countRow] } = await client.query<{ n: number }>(
      'select count(*)::int as n from document_fragments where document_id = $1',
      [doc.id],
    );

    await client.query('commit');
    return {
      claimed: {
        documentId: doc.id,
        userId: doc.user_id,
        digest: doc.digest,
        modelKey,
        leaseToken,
        attempts: nextAttempts,
        totalFragments: countRow?.n ?? 0,
        missingFragments,
      },
    };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function persistSemanticBatch(
  db: Db,
  claim: SemanticClaim,
  batch: { ordinal: number; vectorPg: string }[],
  now: Date,
  leaseMs: number,
  ticketId?: string,
): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query('begin');
    if (ticketId) await assertUsageGrant(db, client, claim.userId, ticketId, now);
    const { rows: [fenced] } = await client.query<{ id: string }>(
      `select d.id
       from documents d
       join user_embedding_settings ues on ues.user_id = d.user_id and ues.enabled = true
       where d.id = $1
         and d.user_id = $2
         and d.digest = $3
         and d.state = 'ready'
         and d.semantic_state = 'processing'
         and d.semantic_lease_token = $4
         and d.semantic_lease_until > $5
         and d.semantic_model_key = $6
       for update of d`,
      [claim.documentId, claim.userId, claim.digest, claim.leaseToken, now, claim.modelKey],
    );
    if (!fenced) {
      await client.query('rollback');
      return false;
    }

    await client.query(
      `insert into document_fragment_embeddings (document_id, ordinal, model_key, embedding)
       select $1, ord, $2, vec::public.vector(256)
       from unnest($3::int[], $4::text[]) as t(ord, vec)
       on conflict (document_id, ordinal, model_key) do nothing`,
      [claim.documentId, claim.modelKey, batch.map((b) => b.ordinal), batch.map((b) => b.vectorPg)],
    );

    await client.query(
      'update documents set semantic_lease_until = $2 where id = $1 and semantic_lease_token = $3',
      [claim.documentId, new Date(now.getTime() + leaseMs), claim.leaseToken],
    );

    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function finalizeSemanticDocument(
  db: Db,
  claim: SemanticClaim,
  now: Date,
  ticketId?: string,
): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query('begin');
    if (ticketId) await assertUsageGrant(db, client, claim.userId, ticketId, now);
    else await requireEntitlement(db, client, claim.userId);
    const { rows: [fenced] } = await client.query<{ id: string }>(
      `select d.id
       from documents d
       join user_embedding_settings ues on ues.user_id = d.user_id and ues.enabled = true
       where d.id = $1
         and d.user_id = $2
         and d.digest = $3
         and d.state = 'ready'
         and d.semantic_state = 'processing'
         and d.semantic_lease_token = $4
         and d.semantic_lease_until > $5
         and d.semantic_model_key = $6
       for update of d`,
      [claim.documentId, claim.userId, claim.digest, claim.leaseToken, now, claim.modelKey],
    );
    if (!fenced) {
      await client.query('rollback');
      return false;
    }

    const { rows: [counts] } = await client.query<{ total: number; embedded: number }>(
      `select
         count(f.ordinal)::int as total,
         count(e.ordinal)::int as embedded
       from document_fragments f
       left join document_fragment_embeddings e
         on e.document_id = f.document_id and e.ordinal = f.ordinal and e.model_key = $2
       where f.document_id = $1`,
      [claim.documentId, claim.modelKey],
    );

    if (!counts || counts.total <= 0 || counts.embedded !== counts.total) {
      await client.query(
        `update documents
         set semantic_state = 'failed',
             semantic_available_at = null,
             semantic_lease_token = null,
             semantic_lease_until = null,
             semantic_error = 'incomplete_embeddings'
         where id = $1 and semantic_lease_token = $2`,
        [claim.documentId, claim.leaseToken],
      );
      await client.query('commit');
      return false;
    }

    await client.query(
      `update documents
       set semantic_state = 'ready',
           semantic_available_at = null,
           semantic_lease_token = null,
           semantic_lease_until = null,
           semantic_error = null
       where id = $1 and semantic_lease_token = $2`,
      [claim.documentId, claim.leaseToken],
    );

    // Clean up obsolete embeddings from prior model versions after atomic switchover.
    await client.query(
      'delete from document_fragment_embeddings where document_id = $1 and model_key <> $2',
      [claim.documentId, claim.modelKey],
    );

    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function releaseSemanticFailure(
  db: Db,
  claim: SemanticClaim,
  outcome:
    | { kind: 'abort' }
    | { kind: 'retry'; availableAt: Date; errorCode: string }
    | { kind: 'fail'; errorCode: string },
): Promise<void> {
  if (outcome.kind === 'abort') {
    await db.query(
      `update documents
       set semantic_state = 'pending',
           semantic_attempts = greatest(0, semantic_attempts - 1),
           semantic_available_at = null,
           semantic_lease_token = null,
           semantic_lease_until = null
       where id = $1 and semantic_state = 'processing' and semantic_lease_token = $2`,
      [claim.documentId, claim.leaseToken],
    );
    return;
  }
  if (outcome.kind === 'retry') {
    await db.query(
      `update documents
       set semantic_state = 'pending',
           semantic_available_at = $3,
           semantic_lease_token = null,
           semantic_lease_until = null,
           semantic_error = $4
       where id = $1 and semantic_state = 'processing' and semantic_lease_token = $2`,
      [claim.documentId, claim.leaseToken, outcome.availableAt, outcome.errorCode],
    );
    return;
  }
  await db.query(
    `update documents
     set semantic_state = 'failed',
         semantic_available_at = null,
         semantic_lease_token = null,
         semantic_lease_until = null,
         semantic_error = $3
     where id = $1 and semantic_state = 'processing' and semantic_lease_token = $2`,
    [claim.documentId, claim.leaseToken, outcome.errorCode],
  );
}

/**
 * Background semantic indexing worker step:
 * 1. Claims one consented ready document via SKIP LOCKED and commits the claim.
 * 2. Embeds missing fragments in batches of <= 16 outside any DB transaction, reserving budget before each call.
 * 3. Writes vectors only if lease, consent, digest, and model_key still match.
 * 4. Atomically marks semantic_state='ready' only after all fragments are embedded for model_key.
 */
export async function indexNextSemanticDocument(
  db: Db,
  provider: EmbeddingProvider,
  signal: AbortSignal,
  options?: SemanticIndexOptions,
): Promise<boolean> {
  if (!provider.enabled || signal.aborted) return false;
  const nowFn = options?.now ?? (() => new Date());
  const leaseMs = Math.max(5_000, options?.leaseMs ?? DEFAULT_SEMANTIC_LEASE_MS);
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_SEMANTIC_MAX_ATTEMPTS);
  const retryBaseMs = Math.max(50, options?.retryBaseMs ?? DEFAULT_SEMANTIC_RETRY_BASE_MS);
  const maxBackoffMs = Math.max(retryBaseMs, options?.maxBackoffMs ?? DEFAULT_SEMANTIC_MAX_BACKOFF_MS);
  const batchSize = Math.max(1, Math.min(MAX_EMBEDDING_BATCH_SIZE, provider.maxBatchSize, options?.batchSize ?? MAX_EMBEDDING_BATCH_SIZE));

  const { claimed, exhaustedFailed } = await claimSemanticDocument(db, provider.modelKey, {
    now: nowFn,
    leaseMs,
    maxAttempts,
  });
  if (exhaustedFailed) return true;
  if (!claimed) return false;

  if (claimed.totalFragments <= 0) {
    await releaseSemanticFailure(db, claimed, { kind: 'fail', errorCode: 'no_fragments' });
    return true;
  }

  let ticketId: string | undefined;
  try {
    for (let offset = 0; offset < claimed.missingFragments.length; offset += batchSize) {
      if (signal.aborted) {
        await releaseSemanticFailure(db, claimed, { kind: 'abort' });
        return true;
      }
      const slice = claimed.missingFragments.slice(offset, offset + batchSize);
      const texts = slice.map((item) => item.text);

      const embedded = await embedWithBudget(db, claimed.userId, texts, provider, {
        operationKey: `embedding-index:${claimed.leaseToken}:${slice[0]!.ordinal}`,
        userLimits: options?.userBudgetLimits, now: nowFn(), signal,
        fence: async client => {
          const { rowCount } = await client.query(
            `select 1 from documents where id=$1 and user_id=$2 and digest=$3
               and semantic_state='processing' and semantic_model_key=$4 and semantic_lease_token=$5
               and semantic_lease_until>$6 for update`,
            [claimed.documentId, claimed.userId, claimed.digest, claimed.modelKey, claimed.leaseToken, nowFn()],
          );
          if (!rowCount) throw new CoreError('access_denied');
        },
      });
      const { result } = embedded;
      ticketId = embedded.ticketId;
      if (result.vectors.length !== slice.length) {
        throw new EmbeddingError('embedding_invalid_response', 'Embedding batch cardinality mismatch');
      }

      const formatted = slice.map((frag, idx) => ({
        ordinal: frag.ordinal,
        vectorPg: formatPgVector(result.vectors[idx]!, provider.dimensions),
      }));

      const persisted = await persistSemanticBatch(db, claimed, formatted, nowFn(), leaseMs, ticketId);
      if (!persisted) {
        // Lease expired, owner opted out, document deleted/changed, or model changed — stop immediately.
        return true;
      }
    }

    await finalizeSemanticDocument(db, claimed, nowFn(), ticketId);
    return true;
  } catch (error) {
    const isAborted = signal.aborted || (error instanceof EmbeddingError && error.code === 'embedding_aborted');
    if (isAborted) {
      await releaseSemanticFailure(db, claimed, { kind: 'abort' }).catch(() => undefined);
      return true;
    }
    const denied = error instanceof CoreError && error.code === 'access_denied';
    const safeCode = denied ? 'embedding_budget_exceeded' : error instanceof EmbeddingError ? error.code : 'embedding_transient';
    const isTransient = error instanceof EmbeddingError ? error.transient : false;
    if (isTransient && claimed.attempts < maxAttempts) {
      const backoffMs = Math.min(maxBackoffMs, retryBaseMs * (2 ** Math.max(0, claimed.attempts - 1)));
      const availableAt = new Date(nowFn().getTime() + backoffMs);
      await releaseSemanticFailure(db, claimed, { kind: 'retry', availableAt, errorCode: safeCode }).catch(() => undefined);
    } else {
      await releaseSemanticFailure(db, claimed, { kind: 'fail', errorCode: safeCode }).catch(() => undefined);
    }
    return true;
  }
}

export async function searchCabinetDocuments(
  db: Db,
  userId: string,
  query: string,
  options?: RetrievalOptions,
): Promise<CabinetSearchResponse> {
  return searchCabinetHybrid(db, userId, query, options);
}

export async function findDocumentSearchResults(
  db: Db,
  userId: string,
  query: string,
  options?: RetrievalOptions,
): Promise<{ text: string; documentId: string; name: string }[]> {
  return (await searchCabinetHybrid(db, userId, query, options)).results;
}

/** Legacy retrieval callers keep their string-only response; cabinet UI can attribute actual matches. */
export async function findDocumentFragments(
  db: Db,
  userId: string,
  query: string,
  options?: RetrievalOptions,
): Promise<string[]> {
  return (await findDocumentSearchResults(db, userId, query, options)).map(({ text }) => text);
}
