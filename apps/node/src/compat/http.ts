import Fastify, { type FastifyInstance } from 'fastify';
import { formatNodeMetricsPrometheus, type Metrics } from '../metrics.js';

function wantsPrometheus(query: unknown, accept: string | undefined): boolean {
  if (query && typeof query === 'object' && (query as Record<string, unknown>).format === 'prom') return true;
  if (!accept) return false;
  return accept.includes('text/plain') || accept.includes('application/openmetrics-text');
}

const DEVICES_SAVE_BODY_LIMIT = 4096;
const DEVICES_SAVE_WINDOW_MS = 60_000;
const DEVICES_SAVE_MAX_PER_IP = 60;
const DEVICES_SAVE_MAX_BUCKETS = 2048;

export function createHttpServer(a: { health(): object; ready?(): Promise<boolean>; metrics?(): Metrics | Promise<Metrics> }): FastifyInstance {
  const app = Fastify({ logger: false });
  const deviceBuckets = new Map<string, { count: number; resetAt: number }>();
  // devices/save may carry any body; accept everything as a raw buffer within the route bodyLimit
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.get('/healthz', async () => a.health());
  if (a.ready) app.get('/readyz', async (_req, reply) => {
    const ready = await a.ready!();
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  if (a.metrics) {
    app.get('/metrics', async (req, reply) => {
      const snapshot = await a.metrics!();
      if (wantsPrometheus(req.query, req.headers.accept)) {
        return reply.type('text/plain; version=0.0.4; charset=utf-8').send(formatNodeMetricsPrometheus(snapshot));
      }
      return snapshot;
    });
  }
  app.get('/api/v1/audio/capabilities', async () => ({ opus: false }));
  app.post('/api/v1/devices/save', { bodyLimit: DEVICES_SAVE_BODY_LIMIT }, async (req, reply) => {
    const now = Date.now();
    const xff = req.headers['x-forwarded-for'];
    const rawIp = typeof xff === 'string' ? xff.split(',').pop()?.trim() : undefined;
    const key = (rawIp && rawIp.length <= 64 ? rawIp : req.ip) || 'unknown';
    const existing = deviceBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (!existing && deviceBuckets.size >= DEVICES_SAVE_MAX_BUCKETS) {
        const oldest = deviceBuckets.keys().next().value;
        if (oldest !== undefined) deviceBuckets.delete(oldest);
      }
      deviceBuckets.set(key, { count: 1, resetAt: now + DEVICES_SAVE_WINDOW_MS });
      return {};
    }
    if (existing.count >= DEVICES_SAVE_MAX_PER_IP) {
      return reply.code(429).send({ error: 'rate_limited' });
    }
    existing.count += 1;
    return {};
  });
  return app;
}
