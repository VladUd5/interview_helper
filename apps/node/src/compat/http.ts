import Fastify, { type FastifyInstance } from 'fastify';
import { formatNodeMetricsPrometheus, type Metrics } from '../metrics.js';

function wantsPrometheus(query: unknown, accept: string | undefined): boolean {
  if (query && typeof query === 'object' && (query as Record<string, unknown>).format === 'prom') return true;
  if (!accept) return false;
  return accept.includes('text/plain') || accept.includes('application/openmetrics-text');
}

export function createHttpServer(a: { health(): object; ready?(): Promise<boolean>; metrics?(): Metrics }): FastifyInstance {
  const app = Fastify({ logger: false });
  // devices/save may carry any body; accept everything as a raw buffer
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.get('/healthz', async () => a.health());
  if (a.ready) app.get('/readyz', async (_req, reply) => {
    const ready = await a.ready!();
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  if (a.metrics) {
    app.get('/metrics', async (req, reply) => {
      const snapshot = a.metrics!();
      if (wantsPrometheus(req.query, req.headers.accept)) {
        return reply.type('text/plain; version=0.0.4; charset=utf-8').send(formatNodeMetricsPrometheus(snapshot));
      }
      return snapshot;
    });
  }
  app.get('/api/v1/audio/capabilities', async () => ({ opus: false }));
  app.post('/api/v1/devices/save', async () => ({}));
  return app;
}
