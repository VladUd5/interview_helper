import { Agent, fetch } from 'undici';

/** The worker only needs these response fields, shared by Undici and test Fetch fixtures. */
export type ReviewFetch = (url: string, init: {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  credentials: 'omit';
  redirect: 'error';
  cache?: 'no-store';
  signal: AbortSignal;
}) => Promise<Pick<Response, 'ok' | 'status' | 'body'>>;

export function createDirectReviewTransport() {
  // Pair fetch and Agent from the same Undici version and bypass the process' global dispatcher.
  const dispatcher = new Agent({ pipelining: 0 });
  const send: ReviewFetch = (url, init) => fetch(url, { ...init, dispatcher });
  return { fetch: send, close: () => dispatcher.destroy() };
}
