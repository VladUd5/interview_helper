import Fastify, { type FastifyInstance } from 'fastify';
import type { Metrics } from '../metrics.js';

export function createHttpServer(a: { health(): object; metrics?(): Metrics }): FastifyInstance {
  const app = Fastify({ logger: false });
  // devices/save may carry any body; accept everything as a raw buffer
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.get('/healthz', async () => a.health());
  if (a.metrics) app.get('/metrics', async () => a.metrics!());
  app.get('/api/v1/audio/capabilities', async () => ({ opus: false }));
  app.post('/api/v1/devices/save', async () => ({}));
  return app;
}
