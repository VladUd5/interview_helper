import { z } from 'zod';
import { isUuid } from './ids.js';

const API_URL = 'https://api.yookassa.ru/v3';
const CHECKOUT_HOSTS = new Set(['yoomoney.ru']);
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const PROVIDER_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const AMOUNT_VALUE = /^(0|[1-9][0-9]{0,13})\.[0-9]{2}$/;

export const isYooKassaId = (id: string): boolean => PROVIDER_ID.test(id);

export function hostedConfirmationUrl(value: string | null): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password
      && CHECKOUT_HOSTS.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

const providerId = z.string().refine(isYooKassaId);
const amount = z.object({
  value: z.string().regex(AMOUNT_VALUE).transform((value) => Number(value.replace('.', '')))
    .pipe(z.number().int().nonnegative()),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const paymentResponse = z.object({
  id: providerId,
  status: z.enum(['pending', 'waiting_for_capture', 'succeeded', 'canceled']),
  paid: z.boolean(),
  test: z.literal(false).optional(),
  amount: amount.refine(({ value }) => value > 0),
  refunded_amount: amount.optional(),
  recipient: z.object({ account_id: providerId }),
  metadata: z.object({ order_id: z.string().refine(isUuid) }),
  confirmation: z.object({ type: z.string(), confirmation_url: z.string().optional() }).optional(),
});
const refundResponse = z.object({
  id: providerId,
  payment_id: providerId,
  status: z.enum(['pending', 'succeeded', 'canceled']),
  test: z.literal(false).optional(),
  amount: amount.refine(({ value }) => value > 0),
});

export class YooKassaError extends Error {
  constructor(readonly code: 'unavailable' | 'invalid_response') {
    super('Не удалось подтвердить состояние платежа');
  }
}

export interface YooKassaPayment {
  id: string;
  orderId: string;
  merchantAccountId: string;
  amountMinor: number;
  refundedAmountMinor: number;
  currency: string;
  status: z.infer<typeof paymentResponse>['status'];
  paid: boolean;
  confirmationUrl: string | null;
}

export interface YooKassaRefund {
  id: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  status: z.infer<typeof refundResponse>['status'];
}

interface CreatePayment {
  orderId: string;
  idempotencyKey: string;
  amountMinor: number;
  returnUrl: string;
}

export interface YooKassa {
  createPayment(input: CreatePayment): Promise<YooKassaPayment>;
  getPayment(id: string): Promise<YooKassaPayment>;
  getRefund(id: string): Promise<YooKassaRefund>;
}

interface YooKassaOptions {
  shopId: string;
  shopSecret: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function parsePayment(response: unknown): YooKassaPayment {
  const result = paymentResponse.safeParse(response);
  if (!result.success) throw new YooKassaError('invalid_response');
  const payment = result.data;
  const refunded = payment.refunded_amount;
  if (refunded && (refunded.currency !== payment.amount.currency || refunded.value > payment.amount.value)) {
    throw new YooKassaError('invalid_response');
  }
  return {
    id: payment.id,
    orderId: payment.metadata.order_id,
    merchantAccountId: payment.recipient.account_id,
    amountMinor: payment.amount.value,
    refundedAmountMinor: refunded?.value ?? 0,
    currency: payment.amount.currency,
    status: payment.status,
    paid: payment.paid,
    confirmationUrl: payment.confirmation?.type === 'redirect'
      ? hostedConfirmationUrl(payment.confirmation.confirmation_url ?? null) : null,
  };
}

function objectPath(collection: 'payments' | 'refunds', id: string): string {
  if (!isYooKassaId(id)) throw new YooKassaError('invalid_response');
  return `/${collection}/${id}`;
}

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new YooKassaError('invalid_response');
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new YooKassaError('invalid_response');
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    } catch {
      throw new YooKassaError('invalid_response');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createYooKassa(options: YooKassaOptions): YooKassa {
  const { shopId, shopSecret, fetch: transport = globalThis.fetch, signal, timeoutMs = REQUEST_TIMEOUT_MS } = options;
  if (!isYooKassaId(shopId) || !shopSecret.trim()) throw new Error('Не настроен платёжный шлюз');
  const authorization = `Basic ${Buffer.from(`${shopId}:${shopSecret}`, 'utf8').toString('base64')}`;

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const response = await transport(`${API_URL}${path}`, {
        ...init,
        headers: { Accept: 'application/json', ...init.headers, Authorization: authorization },
        redirect: 'error',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (response.ok) return await readResponse(response);
      // Do not surface credential, request, or processor response details.
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof YooKassaError) throw error;
      throw new YooKassaError('unavailable');
    }
    throw new YooKassaError('unavailable');
  }

  return {
    async createPayment({ orderId, idempotencyKey, amountMinor, returnUrl }) {
      const url = URL.parse(returnUrl);
      if (!url || url.protocol !== 'https:' || url.username || url.password
        || !isUuid(orderId) || !isUuid(idempotencyKey) || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new YooKassaError('invalid_response');
      }
      const minor = BigInt(amountMinor);
      return parsePayment(await request('/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotence-Key': idempotencyKey },
        body: JSON.stringify({
          amount: { value: `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`, currency: 'RUB' },
          capture: true,
          confirmation: { type: 'redirect', return_url: returnUrl },
          description: 'GhostTalk',
          metadata: { order_id: orderId },
        }),
      }));
    },
    async getPayment(id) {
      return parsePayment(await request(objectPath('payments', id), { method: 'GET' }));
    },
    async getRefund(id) {
      const result = refundResponse.safeParse(await request(objectPath('refunds', id), { method: 'GET' }));
      if (!result.success) throw new YooKassaError('invalid_response');
      const refund = result.data;
      return {
        id: refund.id,
        paymentId: refund.payment_id,
        amountMinor: refund.amount.value,
        currency: refund.amount.currency,
        status: refund.status,
      };
    },
  };
}
