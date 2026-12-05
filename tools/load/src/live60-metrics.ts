const METRICS_TIMEOUT_MS = 5_000;

/** Local structural contract only; no runtime dependency on the node service. */
export interface Live60Metrics {
  meetings: number;
  lanes: number;
  speechConnections: {
    provider: 'deepgram'; active: number; opened: number; closed: number; failed: number; audioBytesSent: number;
  };
}
export type Live60Failure = 'metrics_unavailable' | 'metrics_invalid' | 'baseline_not_isolated' | 'counter_reset' |
  'speech_connection_changed' | 'unexpected_meetings' | 'startup_timeout' | 'audio_not_advancing' |
  'audio_disconnected' | 'setup_failed' | 'audio_failed' | 'cleanup_failed';
export class Live60RuntimeError extends Error {
  constructor(readonly reason: Live60Failure) { super(reason); }
}

export function parseLive60Metrics(value: unknown): Live60Metrics {
  const invalid = (): never => { throw new Live60RuntimeError('metrics_invalid'); };
  if (!value || typeof value !== 'object') return invalid();
  const m = value as Record<string, unknown>;
  if (!m.speechConnections || typeof m.speechConnections !== 'object') return invalid();
  const s = m.speechConnections as Record<string, unknown>;
  const numeric = (v: unknown): number => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return invalid();
    return v;
  };
  if (s.provider !== 'deepgram') return invalid();
  const speechConnections: Live60Metrics['speechConnections'] = {
    provider: 'deepgram', active: numeric(s.active), opened: numeric(s.opened), closed: numeric(s.closed),
    failed: numeric(s.failed), audioBytesSent: numeric(s.audioBytesSent),
  };
  if (speechConnections.opened - speechConnections.closed !== speechConnections.active) return invalid();
  // Deliberately select only the contract's numerical fields; ignore any extra server data.
  return { meetings: numeric(m.meetings), lanes: numeric(m.lanes), speechConnections };
}

export async function fetchLive60Metrics(url: string, signal?: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(METRICS_TIMEOUT_MS)]) : AbortSignal.timeout(METRICS_TIMEOUT_MS), redirect: 'error' });
    if (!response.ok) throw new Error();
    return await response.json();
  } catch { throw new Live60RuntimeError('metrics_unavailable'); }
}

export function checkLive60Counters(current: Live60Metrics, previous: Live60Metrics, baseline: Live60Metrics, expected: number): void {
  const s = current.speechConnections;
  const p = previous.speechConnections;
  const b = baseline.speechConnections;
  for (const key of ['opened', 'closed', 'failed', 'audioBytesSent'] as const) {
    if (s[key] < p[key]) throw new Live60RuntimeError('counter_reset');
  }
  if (s.closed !== b.closed || s.failed !== b.failed || s.opened - b.opened > expected || s.active > expected) {
    throw new Live60RuntimeError('speech_connection_changed');
  }
}
