import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createDb, DEFAULT_DB_POOL_OPTIONS, readDbPoolStats } from '../src/db.js';
import { TEST_URL } from './helpers/db.js';

describe('createDb', () => {
  it('сбой простаивающего соединения не роняет процесс и сообщает только код', async () => {
    const codes: (string | undefined)[] = [];
    const db = createDb(TEST_URL, undefined, (c) => codes.push(c));
    try {
      expect(() => db.emit('error', Object.assign(new Error('secret detail'), { code: '57P01' }))).not.toThrow();
      expect(codes).toEqual(['57P01']);

      const client = new EventEmitter();
      db.emit('connect', client as any);
      expect(() => client.emit('error', Object.assign(new Error('socket dropped'), { code: 'ECONNRESET' }))).not.toThrow();
      expect(codes).toEqual(['57P01', 'ECONNRESET']);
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
  it('применяет дефолтные и кастомные параметры пула и отдаёт статистику', async () => {
    const defaultDb = createDb(TEST_URL);
    const customDb = createDb(TEST_URL, undefined, undefined, {
      max: 6,
      idleTimeoutMillis: 12_000,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMs: 7_500,
    });
    try {
      expect(defaultDb.options.max).toBe(DEFAULT_DB_POOL_OPTIONS.max);
      expect(defaultDb.options.idleTimeoutMillis).toBe(DEFAULT_DB_POOL_OPTIONS.idleTimeoutMillis);
      expect(defaultDb.options.connectionTimeoutMillis).toBe(DEFAULT_DB_POOL_OPTIONS.connectionTimeoutMillis);
      expect(defaultDb.options.statement_timeout).toBe(DEFAULT_DB_POOL_OPTIONS.statementTimeoutMs);

      expect(customDb.options.max).toBe(6);
      expect(customDb.options.idleTimeoutMillis).toBe(12_000);
      expect(customDb.options.connectionTimeoutMillis).toBe(3_000);
      expect(customDb.options.statement_timeout).toBe(7_500);

      expect(readDbPoolStats(customDb)).toEqual({ total: 0, idle: 0, waiting: 0 });
    } finally {
      await Promise.all([defaultDb.end(), customDb.end()]);
    }
  });
});
