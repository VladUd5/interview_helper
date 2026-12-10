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

    const prom = await app.inject({ method: 'GET', url: '/metrics?format=prom' });
    expect(prom.statusCode).toBe(200);
    expect(prom.headers['content-type']).toContain('text/plain');
    expect(prom.body).toContain('ghosttalk_node_meetings_active 1');
    expect(prom.body).toContain('ghosttalk_node_lanes_active 2');
    expect(prom.body).toContain('ghosttalk_node_overhead_ms{quantile="0.95"} 6.000');

    const promByAccept = await app.inject({ method: 'GET', url: '/metrics', headers: { accept: 'text/plain' } });
    expect(promByAccept.statusCode).toBe(200);
    expect(promByAccept.body).toContain('ghosttalk_node_outbox_size 4');
  } finally { await app.close(); }
});

it('учитывает ответы, fallback, ошибки провайдеров и переподключения дорожек', () => {
  const m = createMetrics();
  try {
    m.answer({ outcome: 'done', fallbackIndex: 0 });
    m.answer({ outcome: 'done', fallbackIndex: 1 });
    m.answer({ outcome: 'failed', fallbackIndex: 2 });
    m.providerError();
    m.laneReconnect();
    expect(m.read({ meetings: 1, lanes: 2, outbox: 0 })).toMatchObject({
      answersTotal: 3,
      answersFailed: 1,
      answerFallbacks: 2,
      providerErrors: 1,
      laneReconnects: 1,
    });
  } finally { m.close(); }
});
