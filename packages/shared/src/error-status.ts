import type { CoreErrorCode } from './core-api.js';

/** HTTP status the core's internal API uses for each error code; 'unavailable' has none (it means no usable answer). */
export const CORE_ERROR_STATUS: Readonly<Partial<Record<CoreErrorCode, number>>> = {
  not_allowed: 403, access_denied: 403, code_already_sent: 409, not_resumable: 409,
  invalid_code: 400, invalid: 400, not_found: 404,
};
