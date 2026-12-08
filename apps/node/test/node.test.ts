import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { MemoryCore } from '../src/core/memory-core.js';
import { buildNode } from '../src/node.js';

const resources = (): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of process.getActiveResourcesInfo()) out[r] = (out[r] ?? 0) + 1;
  return out;
};

describe('buildNode', () => {
  it('узел на MemoryCore стартует, отвечает на healthz и останавливается без висящих ресурсов', async () => {
    const before = resources();
    const node = buildNode({
      core: new MemoryCore(), env: { GRPC_PORT: '0', HTTP_PORT: '0' }, log: pino({ level: 'silent' }),
    });
    const { httpPort, grpcPort } = await node.start();
    expect(grpcPort).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${httpPort}/healthz`);
    expect(await res.json()).toEqual({ ok: true, meetings: 0, core: 'ok', outbox: 0 });
    expect(node.providers.speech).toBeDefined();
    await node.stop(); await node.stop();
    await new Promise((r) => setTimeout(r, 50)); // let closed sockets be released
    const after = resources();
    for (const [kind, n] of Object.entries(after)) expect(n, kind).toBeLessThanOrEqual(before[kind] ?? 0);
  });
  it('после stop() таймера проб не остаётся', async () => {
    vi.useFakeTimers();
    try {
      const node = buildNode({ core: new MemoryCore(), env: { GRPC_PORT: '0', HTTP_PORT: '0', RUN_PAID_LATENCY_PROBES: '1' }, log: pino({ level: 'silent' }) });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await node.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
