import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db.js';
import { TEST_URL } from './helpers/db.js';

describe('createDb', () => {
  it('сбой простаивающего соединения не роняет процесс и сообщает только код', async () => {
    const codes: (string | undefined)[] = [];
    const db = createDb(TEST_URL, undefined, (c) => codes.push(c));
    try {
      expect(() => db.emit('error', Object.assign(new Error('secret detail'), { code: '57P01' }))).not.toThrow();
      expect(codes).toEqual(['57P01']);
    } finally {
      await db.end();
    }
  });
  it('без обработчика сбой тоже не бросает', async () => {
    const db = createDb(TEST_URL);
    try {
      expect(() => db.emit('error', new Error('x'))).not.toThrow();
    } finally {
      await db.end();
    }
  });
});
