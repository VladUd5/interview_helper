// Synthetic operator inputs for isolated PostgreSQL + injected transports only.
export function commercialTestEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const modelKeys = ['fake-speech', 'fake-smart', 'fake-backup', 'fake-fast', 'fake-vision', 'fake-vision-2', 'fake-vision-3'];
  const plans = Object.fromEntries(['trial', 'start', 'pro'].map((key, i) => [key, {
    key, enabled: true, priceMinor: [0, 99001, 249000][i], currency: 'RUB', durationDays: i ? 30 : 7,
    modelKeys, limits: { live_seconds: 900, practice_turns: 10, review_jobs: 1, document_count: 2,
      text_requests: 30, vision_requests: 5, embedding_requests: 25 },
  }]));
  const costs = Object.fromEntries([...modelKeys, '@review', '@practice', '@embedding'].map(k => [k, 1000]));
  return {
    ACCESS_MODE: 'commercial', BILLING_ENABLED: 'true', PUBLIC_BASE_URL: 'https://cabinet.example.test',
    SUPPORT_EMAIL: 'help@example.test', OTP_HMAC_SECRET: 'synthetic-only-otp-hmac-secret-32-bytes',
    COMMERCIAL_PLANS_JSON: JSON.stringify(plans), MODEL_MAX_COST_MICROS_JSON: JSON.stringify(costs),
    DAILY_BUDGET_MICROS: '1000000000', YOOKASSA_SHOP_ID: '123456', YOOKASSA_SECRET: 'synthetic-only-gateway-test-secret',
    LEGAL_POLICY_VERSION: 'test-v1', LEGAL_OPERATOR: 'Test fixture', LEGAL_TERMS: 'Test terms',
    LEGAL_PRIVACY: 'Test privacy', LEGAL_REFUNDS: 'Test refunds', BILLING_APPROVED: 'true',
    FISCAL_MODE: 'external', DATA_RETENTION_DAYS: '90', BILLING_RETENTION_DAYS: '365',
    BACKUP_RETENTION_DAYS: '14', ...overrides,
  };
}
