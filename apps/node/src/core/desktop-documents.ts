import { bearerHeaders } from './runtime-authorization.js';
import type { DesktopDocumentFragment } from '@ia/shared';

export type DesktopDocumentSearch = (userId: string, meetingId: string, query: string,
  signal: AbortSignal, budgetMs?: number) => Promise<DesktopDocumentFragment[]>;

/** Dedicated pinned lookup. It never calls the mutable legacy document-search route. */
export function createDesktopDocumentSearch(coreUrl: string, secret: string): DesktopDocumentSearch {
  const endpoint = new URL('/internal/desktop/document-search', coreUrl);
  return async (userId, meetingId, query, signal, budgetMs) => {
    const payload: { userId: string; meetingId: string; query: string; budgetMs?: number } = {
      userId,
      meetingId,
      query: query.slice(0, 2000),
    };
    if (typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0) {
      payload.budgetMs = Math.max(20, Math.min(5_000, Math.floor(budgetMs)));
    }
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-node-secret': secret, ...bearerHeaders() },
      body: JSON.stringify(payload), signal, redirect: 'error',
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Document lookup unavailable'); }
    const body = await response.json() as { fragments?: unknown };
    if (!Array.isArray(body.fragments)) throw new Error('Invalid document lookup response');
    return body.fragments.slice(0, 4).filter((entry): entry is DesktopDocumentFragment => {
      if (typeof entry !== 'object' || entry === null) return false;
      const value = entry as Partial<DesktopDocumentFragment>;
      return typeof value.documentId === 'string' && /^[a-f0-9-]{36}$/i.test(value.documentId)
        && typeof value.documentName === 'string' && value.documentName.length <= 200
        && typeof value.documentVersion === 'string' && /^[a-f0-9]{64}$/i.test(value.documentVersion)
        && typeof value.fragmentId === 'string' && value.fragmentId.startsWith(`${value.documentId}:`)
        && /^\d+$/.test(value.fragmentId.slice(value.documentId.length + 1))
        && value.label === 'Передано модели' && typeof value.text === 'string'
        && value.text.trim().length > 0 && value.text.length <= 2400;
    });
  };
}

/** A missing/timed-out core adds no references and does not block the answer. */
export function searchDesktopDocumentsWithinBudget(search: DesktopDocumentSearch, userId: string, meetingId: string,
  query: string, parent: AbortSignal, budgetMs: number): Promise<{ fragments: DesktopDocumentFragment[]; available: boolean }> {
  if (parent.aborted || !Number.isFinite(budgetMs) || budgetMs <= 0) {
    return Promise.resolve({ fragments: [], available: false });
  }
  const deadline = new AbortController();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (fragments: DesktopDocumentFragment[], available: boolean) => {
      if (settled) return;
      settled = true; clearTimeout(timer); parent.removeEventListener('abort', abort);
      resolve({ fragments: fragments.slice(0, 4), available });
    };
    const abort = () => { deadline.abort(); finish([], false); };
    const timer = setTimeout(abort, budgetMs);
    timer.unref?.();
    parent.addEventListener('abort', abort, { once: true });
    if (parent.aborted) { abort(); return; }
    Promise.resolve().then(() => search(userId, meetingId, query, deadline.signal, budgetMs))
      .then((fragments) => finish(fragments, true), () => finish([], false));
  });
}
