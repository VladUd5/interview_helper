import { bearerHeaders } from './runtime-authorization.js';
import type { EngineDeps } from '../engine/deps.js';

type Search = NonNullable<EngineDeps['searchDocuments']>;

export function createDocumentSearch(coreUrl: string, secret: string): Search {
  const endpoint = new URL('/service/document-search', coreUrl);
  return async (meetingId, query, signal) => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-node-secret': secret, ...bearerHeaders() },
      body: JSON.stringify({ meetingId, query: query.slice(0, 2_000) }), signal, redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const { fragments } = await response.json() as { fragments?: unknown };
    return Array.isArray(fragments) ? fragments.filter((value): value is string => typeof value === 'string')
      .slice(0, 4).map((value) => value.slice(0, 2_400)) : [];
  };
}

/** Cancel the transport and fall back even if an injected search implementation ignores cancellation. */
export function searchWithinBudget(search: Search, meetingId: string, query: string, parent: AbortSignal, budgetMs: number): Promise<string[]> {
  if (parent.aborted) return Promise.resolve([]);
  const deadline = new AbortController();
  return new Promise((resolve) => {
    const complete = (fragments: string[]) => {
      clearTimeout(timer);
      parent.removeEventListener('abort', abort);
      resolve(fragments);
    };
    const abort = () => {
      deadline.abort();
      complete([]);
    };
    const timer = setTimeout(abort, budgetMs);
    parent.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => search(meetingId, query, deadline.signal)).then(complete, () => complete([]));
  });
}
