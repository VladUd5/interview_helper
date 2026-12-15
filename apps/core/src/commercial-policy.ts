import { z } from 'zod';
import type { Db } from './db.js';

export const planKeys = ['trial', 'start', 'pro'] as const;
export const usageKinds = ['live_seconds', 'practice_turns', 'review_jobs', 'document_count',
  'text_requests', 'vision_requests', 'embedding_requests'] as const;
export type PlanKey = typeof planKeys[number];
export type UsageKind = typeof usageKinds[number];
const modelKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/);
const limit = z.number().int().min(0).max(10_000_000);
const limits = z.object({
  live_seconds: limit, practice_turns: limit, review_jobs: limit, document_count: limit,
  text_requests: limit, vision_requests: limit, embedding_requests: limit,
}).strict();
export const planSchema = z.object({
  key: z.enum(planKeys), enabled: z.boolean(), priceMinor: z.number().int().min(0).max(100_000_000),
  currency: z.literal('RUB'), durationDays: z.number().int().min(1).max(365), limits,
  modelKeys: z.array(modelKey).min(1).max(256).refine(keys => new Set(keys).size === keys.length),
}).strict().refine(p => p.key === 'trial' ? p.priceMinor === 0 : p.priceMinor > 0 && p.durationDays === 30);
export type CommercialPlan = z.infer<typeof planSchema>;

export interface CommercialPolicy {
  mode: 'beta' | 'commercial';
  billingEnabled: boolean;
  shopId: string;
  shopSecret: string;
  otpSecret: string;
  publicBaseUrl: string;
  supportEmail: string;
  policyVersion: string;
  legal: { operator: string; terms: string; privacy: string; refunds: string };
  authLimits: { startEmail: number; startIp: number; confirmEmail: number; confirmIp: number };
  plans: Record<PlanKey, CommercialPlan>;
  // Worst-case cost in millionths of a rouble per request, or per channel-second for STT.
  costs: Record<string, number>;
  dailyBudgetMicros: number;
  retention: { dataDays: number; billingDays: number; backupDays: number };
}
function invalid(field: string): never {
  // Never include raw config, JSON parser errors, or secrets in startup diagnostics.
  throw new Error('Invalid commercial configuration: ' + field);
}
const emptyPlan = (key: PlanKey): CommercialPlan => ({
  key, enabled: false, currency: 'RUB', priceMinor: 0, durationDays: 0, modelKeys: [],
  limits: { live_seconds: 0, practice_turns: 0, review_jobs: 0, document_count: 0,
    text_requests: 0, vision_requests: 0, embedding_requests: 0 },
});
export function loadCommercialPolicy(env: NodeJS.ProcessEnv): CommercialPolicy {
  const get = (name: string) => env[name]?.trim() ?? '';
  const mode = get('ACCESS_MODE') || 'beta';
  if (mode !== 'beta' && mode !== 'commercial') invalid('ACCESS_MODE');
  const enabled = get('BILLING_ENABLED') || 'false';
  if (!['true', 'false'].includes(enabled) || (mode === 'beta' && enabled !== 'false')) invalid('BILLING_ENABLED');
  const policy: CommercialPolicy = {
    mode, billingEnabled: enabled === 'true', shopId: '', shopSecret: '', otpSecret: '',
    supportEmail: get('SUPPORT_EMAIL'), publicBaseUrl: '', policyVersion: '',
    legal: { operator: '', terms: '', privacy: '', refunds: '' },
    plans: { trial: emptyPlan('trial'), start: emptyPlan('start'), pro: emptyPlan('pro') },
    authLimits: { startEmail: 5, startIp: 20, confirmEmail: 10, confirmIp: 50 },
    costs: {}, dailyBudgetMicros: 0, retention: { dataDays: 0, billingDays: 0, backupDays: 0 },
  };
  if (policy.supportEmail && !z.string().email().max(254).safeParse(policy.supportEmail).success) invalid('SUPPORT_EMAIL');
  if (mode === 'beta') return policy;

  const required = (name: string, max = 65_536) => {
    const value = get(name);
    if (!value || value.length > max || value.includes('\0')) invalid(name);
    return value;
  };
  const number = (name: string, max: number, fallback?: number) => {
    const value = get(name) || String(fallback ?? '');
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) invalid(name);
    return Number(value);
  };
  function json<T>(name: string, schema: z.ZodType<T>): T {
    try { return schema.parse(JSON.parse(required(name, 262_144))); } catch { return invalid(name); }
  }
  const origin = required('PUBLIC_BASE_URL', 512);
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== origin.replace(/\/$/, '')
        || ['localhost', '[::1]', '0.0.0.0'].includes(url.hostname) || url.hostname.startsWith('127.')) invalid('PUBLIC_BASE_URL');
    policy.publicBaseUrl = url.origin;
  } catch { invalid('PUBLIC_BASE_URL'); }
  required('SUPPORT_EMAIL');
  policy.otpSecret = required('OTP_HMAC_SECRET', 512);
  if (Buffer.byteLength(policy.otpSecret) < 32) invalid('OTP_HMAC_SECRET');
  policy.policyVersion = required('LEGAL_POLICY_VERSION', 80);
  if (!/^[\w.-]+$/.test(policy.policyVersion)) invalid('LEGAL_POLICY_VERSION');
  policy.legal = {
    operator: required('LEGAL_OPERATOR', 500), terms: required('LEGAL_TERMS'),
    privacy: required('LEGAL_PRIVACY'), refunds: required('LEGAL_REFUNDS'),
  };
  policy.authLimits = {
    startEmail: number('OTP_START_EMAIL_PER_HOUR', 1000, 5), startIp: number('OTP_START_IP_PER_HOUR', 10000, 20),
    confirmEmail: number('OTP_CONFIRM_EMAIL_PER_HOUR', 1000, 10), confirmIp: number('OTP_CONFIRM_IP_PER_HOUR', 10000, 50),
  };
  policy.retention = {
    dataDays: number('DATA_RETENTION_DAYS', 3650), billingDays: number('BILLING_RETENTION_DAYS', 3650),
    backupDays: number('BACKUP_RETENTION_DAYS', 3650),
  };
  policy.plans = json('COMMERCIAL_PLANS_JSON', z.object({ trial: planSchema, start: planSchema, pro: planSchema }).strict());
  policy.dailyBudgetMicros = number('DAILY_BUDGET_MICROS', 1_000_000_000_000);
  policy.costs = json('MODEL_MAX_COST_MICROS_JSON', z.record(
    z.union([modelKey, z.enum(['@review', '@practice', '@embedding'])]), z.number().int().min(1).max(1_000_000_000),
  ));
  for (const key of planKeys) {
    const plan = policy.plans[key];
    if (key !== plan.key || (key === 'trial' && !plan.enabled)) invalid('COMMERCIAL_PLANS_JSON');
    if (!plan.enabled) continue;
    for (const route of [...plan.modelKeys, '@review', '@practice', '@embedding']) {
      if (!Object.hasOwn(policy.costs, route)) invalid('MODEL_MAX_COST_MICROS_JSON');
    }
  }
  if (policy.billingEnabled) {
    if (get('BILLING_APPROVED') !== 'true' || get('FISCAL_MODE') !== 'external') invalid('BILLING_APPROVED / FISCAL_MODE');
    if (!policy.plans.start.enabled && !policy.plans.pro.enabled) invalid('COMMERCIAL_PLANS_JSON');
    policy.shopId = required('YOOKASSA_SHOP_ID', 32);
    policy.shopSecret = required('YOOKASSA_SECRET', 512);
    if (!/^\d+$/.test(policy.shopId) || policy.shopSecret.length < 16 || /\s/.test(policy.shopSecret)) invalid('YOOKASSA credentials');
  }
  const secrets = [policy.otpSecret, policy.shopSecret, get('NODE_SECRET'), get('REVIEW_WORKER_SECRET'), get('JWT_PRIVATE_KEY')].filter(Boolean);
  if (secrets.length !== new Set(secrets).size) invalid('distinct credentials required');
  if (get('NODE_ENV') === 'production') {
    for (const key of ['SMTP_URL', 'MAIL_FROM', 'NODE_SECRET', 'JWT_PRIVATE_KEY', 'REVIEW_WORKER_SECRET']) required(key);
    if (get('DEV_FIXED_CODE') || get('DEBUG_TEXT') === '1') invalid('development overrides');
  }
  return policy;
}

// Bound per pool, never per process: tests and separately hosted installations may use different policies.
const policies = new WeakMap<Db, CommercialPolicy>();
const betaPolicy = loadCommercialPolicy({});
export function setCommercialPolicy(db: Db, policy: CommercialPolicy): void { policies.set(db, policy); }
export function commercialPolicy(db: Db): CommercialPolicy { return policies.get(db) ?? betaPolicy; }
