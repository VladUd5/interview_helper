import { describe, expect, it } from 'vitest';
import { loadCoreConfig } from '../src/config.js';
import { commercialTestEnv } from './helpers/commercial.js';

describe('commercial configuration', () => {
  it('preserves the opt-in beta boundary and validates the single source of offers', () => {
    expect(loadCoreConfig({}).commercial).toMatchObject({ mode: 'beta', billingEnabled: false });
    expect(loadCoreConfig(commercialTestEnv()).commercial.plans.start.priceMinor).toBe(99001);
    expect(loadCoreConfig(commercialTestEnv({ BILLING_ENABLED: 'false', YOOKASSA_SECRET: '' })).commercial.billingEnabled).toBe(false);
  });
  it.each([
    { ACCESS_MODE: 'beta' }, { ACCESS_MODE: 'public' }, { BILLING_ENABLED: 'yes' }, { BILLING_APPROVED: 'false' },
    { OTP_HMAC_SECRET: 'short' }, { LEGAL_PRIVACY: '' }, { PUBLIC_BASE_URL: 'http://example.com' },
    { PUBLIC_BASE_URL: 'https://bad:credentials@example.com/' }, { SUPPORT_EMAIL: 'invalid' },
    { YOOKASSA_SECRET: '' }, { DAILY_BUDGET_MICROS: '0' }, { DATA_RETENTION_DAYS: 'NaN' },
    { MODEL_MAX_COST_MICROS_JSON: '{}' }, { COMMERCIAL_PLANS_JSON: '{' }, { FISCAL_MODE: '' },
  ])('rejects unsafe commercial inputs without echoing secrets: %j', overrides => {
    expect(() => loadCoreConfig(commercialTestEnv(overrides))).toThrow(/configuration/i);
  });
  it('rejects unbounded quotas, floating prices, repeated model keys and credential reuse', () => {
    const env = commercialTestEnv();
    const plans = JSON.parse(env.COMMERCIAL_PLANS_JSON!);
    for (const patch of [{ priceMinor: 9.99 }, { limits: { ...plans.start.limits, live_seconds: -1 } },
      { modelKeys: ['fake-fast', 'fake-fast'] }]) {
      const json = JSON.stringify({ ...plans, start: { ...plans.start, ...patch } });
      expect(() => loadCoreConfig({ ...env, COMMERCIAL_PLANS_JSON: json })).toThrow(/configuration/i);
    }
    expect(() => loadCoreConfig({ ...env, NODE_SECRET: env.OTP_HMAC_SECRET })).toThrow(/configuration/i);
  });
});
