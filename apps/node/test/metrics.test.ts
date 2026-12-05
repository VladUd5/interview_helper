import { expect, it } from 'vitest';
import { createMetrics } from '../src/metrics.js';
import { createHttpServer } from '../src/compat/http.js';
import pino from 'pino';
import { buildNode } from '../src/node.js';
import { MemoryCore } from '../src/core/memory-core.js';

it('считает фрагменты, потерянные байты и процентили последних измерений', () => {
  const m = createMetrics();
  try {
    m.chunkIn(); m.chunkIn(); m.bytesDropped(8);
    for (let i = 1; i <= 100; i++) m.overhead(i);
    expect(m.read({ meetings: 3, lanes: 6, outbox: 7 })).toMatchObject({
      meetings: 3, lanes: 6, outbox: 7, audioChunksIn: 2, audioBytesDropped: 8,
      overheadMs: { p50: 50, p95: 95 },
    });
  } finally { m.close(); }
});

it.each(['fake', 'deepgram'])('node HTTP metrics identifies %s speech and zero actual WebSockets', async (provider) => {
  const node = buildNode({ core: new MemoryCore(), log: pino({ level: 'silent' }), env: {
    GRPC_PORT: '0', HTTP_PORT: '0', SPEECH_PROVIDER: provider, DEEPGRAM_API_KEY: 'local-unused-key',
  } });
  try {
    const { httpPort } = await node.start();
    const response = await fetch(`http://127.0.0.1:${httpPort}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ meetings: 0, lanes: 0, speechConnections: {
      provider, active: 0, opened: 0, closed: 0, failed: 0, audioBytesSent: 0,
    } });
  } finally { await node.stop(); }
});

it('отдаёт снимок метрик через HTTP endpoint узла', async () => {
  const app = createHttpServer({ health: () => ({ ok: true }), metrics: () => ({
    meetings: 1, lanes: 2, audioChunksIn: 3, audioBytesDropped: 0,
    eventLoopDelayP99Ms: 1, heapUsedMb: 2, rssMb: 3, outbox: 4,
    overheadMs: { p50: 5, p95: 6 },
  }) });
  try {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ meetings: 1, lanes: 2, audioChunksIn: 3, outbox: 4 });
  } finally { await app.close(); }
});
