export const RUB_ROUTES = {
  getapi: { url: 'https://api.getapi.trade/v1', env: 'GETAPI' },
  polza: { url: 'https://polza.ai/api/v1', env: 'POLZA' },
  'getapi-ru': { url: 'https://api.getapi.ru/v1', env: 'GETAPI_RU' },
} as const;

export type RubRoute = keyof typeof RUB_ROUTES;

export function isRubRoute(name: string): name is RubRoute {
  return Object.hasOwn(RUB_ROUTES, name);
}

/** Do not forward a server key to an alternative host, even if the configuration is malformed. */
export function resolveRubRoute(name: RubRoute, configured: string | undefined, production: boolean): string {
  const expected = RUB_ROUTES[name].url;
  if (!configured) return expected;
  const url = new URL(configured);
  const normalized = configured.replace(/\/+$/, '');
  if (normalized === expected) return expected;
  if (!production && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
    return normalized;
  }
  throw new Error(`Invalid endpoint for provider "${name}"`);
}
