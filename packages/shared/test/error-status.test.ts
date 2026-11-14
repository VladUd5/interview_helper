import { describe, expect, it } from 'vitest';
import { CORE_ERROR_STATUS } from '../src/index.js';

describe('CORE_ERROR_STATUS', () => {
  it('статусы кодов ошибок; unavailable статуса не имеет', () => {
    expect(CORE_ERROR_STATUS).toEqual({
      not_allowed: 403, access_denied: 403, code_already_sent: 409, not_resumable: 409,
      invalid_code: 400, invalid: 400, not_found: 404,
    });
    expect(CORE_ERROR_STATUS.unavailable).toBeUndefined();
  });
});
