import { describe, it, expect } from 'vitest';
import { newId } from '../src/ids.js';

describe('ids', () => {
  it('newId даёт разные UUID', () => {
    const a = newId(), b = newId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/); expect(a).not.toBe(b);
  });
});
