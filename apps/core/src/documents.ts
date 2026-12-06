import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { stripNul } from './nul.js';

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_DOCUMENT_BASE64 = Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4;
const MAX_TEXT = 256_000;
const MAX_FRAGMENT_CHARS = 1_200;
const FRAGMENT_OVERLAP = 150;
const SEARCH_LIMIT = 4;
type Format = 'txt' | 'md' | 'pdf';
type Summary = { id: string; name: string; format: Format; state: 'pending' | 'ready' | 'failed'; createdAt: Date };

export function documentBytes(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES || bytes.toString('base64') !== value) {
    throw new CoreError('invalid', 'Недопустимый файл или размер');
  }
  return bytes;
}

export async function uploadDocument(db: Db, userId: string, input: { name: string; format: Format; bytes: Buffer }) {
  const { format, bytes } = input;
  const digest = createHash('sha256').update(bytes).digest('hex');
  const { rows: [doc] } = await db.query<Summary>(
    `insert into documents (id, user_id, name, format, digest, source) values ($1, $2, $3, $4, $5, $6)
     on conflict (user_id, format, digest) do update set digest = excluded.digest
     returning id, name, format, state, created_at as "createdAt"`,
    [randomUUID(), userId, input.name, format, digest, bytes],
  );
  return doc!;
}

export async function listDocuments(db: Db, userId: string) {
  const { rows } = await db.query<Summary>(
    'select id, name, format, state, created_at as "createdAt" from documents where user_id = $1 order by created_at desc, id desc', [userId]);
  return rows;
}

export async function deleteDocument(db: Db, userId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query('delete from documents where id = $1 and user_id = $2', [id, userId]);
  return rowCount === 1;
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

/** Deterministic local test vectors only. No network or learned model. */
function vector(text: string): string | undefined {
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

/** Claims one item with a row lock. Failed extraction is terminal; a DB error rolls back for retry. */
export async function indexNextDocument(db: Db, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows: [doc] } = await client.query<{ id: string; format: Format; source: Buffer }>(
      `select id, format, source from documents where state = 'pending'
       order by created_at, id limit 1 for update skip locked`,
    );
    if (!doc) { await client.query('commit'); return false; }
    let text: string | undefined;
    try {
      const raw = doc.format === 'pdf'
        ? await extractPdf(doc.source, signal)
        : new TextDecoder('utf-8', { fatal: true }).decode(doc.source);
      const clean = stripNul(raw).trim();
      if (clean && clean.length <= MAX_TEXT) text = clean;
    } catch { /* Do not log untrusted content or extractor errors. */ }
    signal.throwIfAborted();
    const indexed = (text ? fragments(text) : []).flatMap((part) => {
      const embedding = vector(part);
      return embedding ? [{ part, embedding }] : [];
    });
    if (indexed.length) {
      await client.query(
        `insert into document_fragments (document_id, ordinal, text, embedding)
         select $1, ordinality - 1, part, embedding::public.vector
         from unnest($2::text[], $3::text[]) with ordinality as x(part, embedding, ordinality)
         on conflict (document_id, ordinal) do nothing`,
        [doc.id, indexed.map((item) => item.part), indexed.map((item) => item.embedding)],
      );
    }
    await client.query('update documents set state = $2, source = null where id = $1', [doc.id, indexed.length ? 'ready' : 'failed']);
    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function findDocumentSearchResults(db: Db, userId: string, query: string): Promise<{ text: string; documentId: string; name: string }[]> {
  const embedding = vector(query);
  if (!embedding) return [];
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '100ms'");
    const { rows } = await client.query<{ text: string; documentId: string; name: string }>(
      `select f.text, d.id as "documentId", left(d.name, 200) as name
       from documents d join document_fragments f on f.document_id = d.id
       where d.user_id = $1 and d.state = 'ready' and f.embedding operator(public.<=>) $2::public.vector < 0.8
       order by f.embedding operator(public.<=>) $2::public.vector, d.id, f.ordinal limit $3`,
      [userId, embedding, SEARCH_LIMIT],
    );
    await client.query('commit');
    return rows;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Legacy retrieval callers keep their string-only response; cabinet UI can attribute actual matches. */
export async function findDocumentFragments(db: Db, userId: string, query: string): Promise<string[]> {
  return (await findDocumentSearchResults(db, userId, query)).map(({ text }) => text);
}
