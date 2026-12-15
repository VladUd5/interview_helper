import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  BillingError,
  createBillingOrder,
  processBillingNotification,
  readBilling,
  readBillingOrder,
  refreshBillingOrder,
  type BillingDeps,
} from './billing.js';
import { isYooKassaId } from './billing-yookassa.js';
import { isUuid } from './ids.js';
import { RateLimiter, resolveClientIp } from './rate-limit.js';

const WEBHOOK_BODY_LIMIT = 16 * 1024;
const WEBHOOK_WINDOW_MS = 60_000;
const WEBHOOK_PER_IP_LIMIT = 60;
const WEBHOOK_GLOBAL_LIMIT = 600;
const BILLING_BODY_LIMIT = 1024;
const uuid = z.string().refine(isUuid).transform((value) => value.toLowerCase());
const providerId = z.string().refine(isYooKassaId);
const orderParams = z.object({ id: uuid }).strict();
const createOrderBody = z.object({ planKey: z.enum(['start', 'pro']), requestId: uuid }).strict();
const billingQuery = z.object({ cursor: uuid.optional() }).strict();
const notifications = z.union([
  z.object({
    type: z.literal('notification'),
    event: z.enum(['payment.succeeded', 'payment.canceled', 'payment.waiting_for_capture']),
    object: z.object({ id: providerId, metadata: z.object({ order_id: uuid.optional() }).optional() }),
  }).strict(),
  z.object({
    type: z.literal('notification'),
    event: z.literal('refund.succeeded'),
    object: z.object({ id: providerId, payment_id: providerId }),
  }).strict(),
]);

export interface BillingRoutesDeps extends BillingDeps {
  currentUser(cookie?: string): Promise<{ id: string } | undefined>;
}

const billingErrors: Record<BillingError['code'], { status: number; message: string }> = {
  disabled: { status: 503, message: 'Оплата пока недоступна' },
  not_found: { status: 404, message: 'Заказ не найден' },
  plan_unavailable: { status: 409, message: 'Тариф недоступен' },
  conflict: { status: 409, message: 'Запрос уже использован для другого тарифа' },
  consent_required: { status: 403, message: 'Подтвердите условия в кабинете' },
  unavailable: { status: 503, message: 'Не удалось проверить оплату, попробуйте позже' },
  throttled: { status: 429, message: 'Проверка уже выполнялась недавно' },
};

async function respond(reply: FastifyReply, handler: () => Promise<unknown>) {
  reply.header('Cache-Control', 'no-store');
  try {
    return await handler();
  } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid', message: 'Неверный запрос' });
    if (!(error instanceof BillingError)) throw error;
    const { status, message } = billingErrors[error.code];
    return reply.code(status).send({ error: error.code, message });
  }
}

export function registerBillingRoutes(app: FastifyInstance, deps: BillingRoutesDeps): void {
  const owner = (
    handler: (req: FastifyRequest, reply: FastifyReply, userId: string) => Promise<unknown>,
  ) => (req: FastifyRequest, reply: FastifyReply) => respond(reply, async () => {
    const user = await deps.currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в кабинет' });
    return handler(req, reply, user.id);
  });

  app.get('/billing', owner(async (req, _reply, userId) => {
    return readBilling(deps, userId, billingQuery.parse(req.query).cursor);
  }));
  app.post('/billing/orders', { bodyLimit: BILLING_BODY_LIMIT }, owner(async (req, reply, userId) => {
    const { planKey, requestId } = createOrderBody.parse(req.body);
    const result = await createBillingOrder(deps, userId, planKey, requestId);
    const awaitingVerification = result.order.status === 'creating' || result.order.status === 'needs_reconciliation';
    return reply.code(awaitingVerification ? 202 : 200).send(result);
  }));
  app.get('/billing/orders/:id', owner(async (req, _reply, userId) => {
    return readBillingOrder(deps, userId, orderParams.parse(req.params).id);
  }));
  app.post('/billing/orders/:id/refresh', { bodyLimit: BILLING_BODY_LIMIT }, owner(async (req, _reply, userId) => {
    z.object({}).strict().optional().parse(req.body);
    return refreshBillingOrder(deps, userId, orderParams.parse(req.params).id);
  }));
}

export function registerPaymentWebhook(app: FastifyInstance, deps: BillingDeps): void {
  const perIp = new RateLimiter({ windowMs: WEBHOOK_WINDOW_MS });
  const global = new RateLimiter({ windowMs: WEBHOOK_WINDOW_MS });
  app.post('/webhooks/yookassa', {
    bodyLimit: WEBHOOK_BODY_LIMIT,
    onRequest(req, reply, done) {
      const ip = resolveClientIp(req.ip, req.headers['x-forwarded-for']);
      const byIp = perIp.check(ip, WEBHOOK_PER_IP_LIMIT);
      const decision = byIp.allowed ? global.check('webhooks', WEBHOOK_GLOBAL_LIMIT) : byIp;
      if (!decision.allowed) {
        void reply.header('Retry-After', decision.retryAfterSec).code(429).send({ error: 'throttled' });
        return;
      }
      done();
    },
  }, (req, reply) => respond(reply, async () => {
    const notification = notifications.parse(req.body);
    if (notification.event === 'refund.succeeded') {
      await processBillingNotification(deps, {
        type: 'refund', id: notification.object.id, paymentId: notification.object.payment_id,
      });
    } else {
      const orderId = notification.object.metadata?.order_id;
      await processBillingNotification(deps, {
        type: 'payment', id: notification.object.id, ...(orderId ? { orderId } : {}),
      });
    }
    return { ok: true };
  }));
}
