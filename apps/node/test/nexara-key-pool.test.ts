import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { NexaraKeyPool, nexaraKeyId, parseNexaraKeyEntries, parseNexaraKeysContent } from '../src/providers/nexara-key-pool.js';

describe('parseNexaraKeysContent', () => {
  it('parses api_keys_nexara format, ignores credentials/comments, and deduplicates in order', () => {
    const raw = [
      '# Nexara pool',
      '',
      'login:user1@example.com',
      'password:secret-password',
      'email:user2@example.com',
      'pass:another-secret',
      'nx-alpha_01',
      'api:nx-beta-02',
      'api_key:nx-gamma_03',
      'key:nx-delta-04',
      'api=nx-epsilon_05',
      'api:nx-alpha_01',
      'login:nx-should-be-ignored',
    ].join('\n');

    expect(parseNexaraKeysContent(raw)).toEqual([
      'nx-alpha_01',
      'nx-beta-02',
      'nx-gamma_03',
      'nx-delta-04',
      'nx-epsilon_05',
    ]);
  });

  it('parses accounts.json object arrays and string arrays', () => {
    const objJson = JSON.stringify([
      { email: 'a@example.com', api_keys: ['nx-json-1', 'nx-json-2'] },
      { email: 'b@example.com', apiKey: 'nx-json-3', api_key: 'nx-json-2' },
    ]);
    expect(parseNexaraKeysContent(objJson)).toEqual(['nx-json-1', 'nx-json-2', 'nx-json-3']);

    const strJson = JSON.stringify(['nx-arr-1', 'nx-arr-2', 'nx-arr-1']);
    expect(parseNexaraKeysContent(strJson)).toEqual(['nx-arr-1', 'nx-arr-2']);
  });

  it('parses accounts.csv lines containing nx- tokens and plain test key files', () => {
    const csv = [
      'email,password,api_key',
      'u1@example.com,pw1,nx-csv-1',
      'u2@example.com,pw2,"nx-csv-2"',
      'u3@example.com,pw3,nx-csv-1',
    ].join('\n');
    expect(parseNexaraKeysContent(csv)).toEqual(['nx-csv-1', 'nx-csv-2']);

    const plain = [
      '# test keys',
      'login:ignored',
      'header,with,commas',
      'line with spaces',
      'key-1',
      'key-2',
      'key-1',
    ].join('\n');
    expect(parseNexaraKeysContent(plain)).toEqual(['key-1', 'key-2']);
  });

  it('extracts email/password credentials with keys in api_keys_nexara, accounts.json, and accounts.csv', () => {
    const raw = [
      'login:first@example.com',
      'password:pw-first',
      'api:nx-with-creds',
      'api:nx-no-creds',
      'nx-bare-key',
      'login:second@example.com',
      'password:pw-second',
      'api_key:nx-second-creds',
    ].join('\n');

    expect(parseNexaraKeyEntries(raw)).toEqual([
      { key: 'nx-with-creds', email: 'first@example.com', password: 'pw-first' },
      { key: 'nx-no-creds' },
      { key: 'nx-bare-key' },
      { key: 'nx-second-creds', email: 'second@example.com', password: 'pw-second' },
    ]);

    const accountsJson = JSON.stringify([
      { email: 'acc1@example.com', password: 'secret-1', api_keys: ['nx-j1', 'nx-j2'] },
      { email: 'acc2@example.com', password: 'secret-2', apiKey: 'nx-j3' },
    ]);
    expect(parseNexaraKeyEntries(accountsJson)).toEqual([
      { key: 'nx-j1', email: 'acc1@example.com', password: 'secret-1' },
      { key: 'nx-j2', email: 'acc1@example.com', password: 'secret-1' },
      { key: 'nx-j3', email: 'acc2@example.com', password: 'secret-2' },
    ]);

    const csv = [
      'email,password,api_keys',
      'c1@example.com,cpw1,nx-c1',
      'c2@example.com,cpw2,"nx-c2"',
    ].join('\n');
    expect(parseNexaraKeyEntries(csv)).toEqual([
      { key: 'nx-c1', email: 'c1@example.com', password: 'cpw1' },
      { key: 'nx-c2', email: 'c2@example.com', password: 'cpw2' },
    ]);
  });
});

describe('NexaraKeyPool', () => {
  const tempDirs: string[] = [];

  function makeTempFile(name: string, content: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-pool-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lazily activates keys, fills active keys before touching reserve, and tracks capacity accurately', () => {
    const pool = new NexaraKeyPool({
      apiKeys: ['nx-key-a', 'nx-key-b'],
      maxStreamsPerKey: 2,
    });

    expect(pool.hasKeys()).toBe(true);
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 4 });
    expect(pool.canOpenLanes(4)).toBe(true);
    expect(pool.canOpenLanes(5)).toBe(false);
    expect(pool.canOpenLanes(-1)).toBe(false);
    expect(pool.summary()).toMatchObject({
      totalKeys: 2,
      activatedKeys: 0,
      reserveKeys: 2,
      healthyKeys: 2,
      deadKeys: 0,
    });

    const l1 = pool.acquire()!;
    const l2 = pool.acquire()!;
    // Reserve key nx-key-b is still untouched while nx-key-a handles both streams
    expect([l1.key, l2.key]).toEqual(['nx-key-a', 'nx-key-a']);
    expect(pool.summary()).toMatchObject({ activatedKeys: 1, reserveKeys: 1 });

    // Overflow activates reserve key nx-key-b
    const l3 = pool.acquire()!;
    const l4 = pool.acquire()!;
    expect([l3.key, l4.key]).toEqual(['nx-key-b', 'nx-key-b']);
    expect(pool.summary()).toMatchObject({ activatedKeys: 2, reserveKeys: 0 });
    expect(pool.capacity).toEqual({ active: 4, max: 4, available: 0 });
    expect(pool.acquire()).toBeUndefined();

    // Idempotent release
    l1.release();
    l1.release();
    expect(pool.capacity).toEqual({ active: 3, max: 4, available: 1 });
    const l5 = pool.acquire()!;
    expect(l5.key).toBe('nx-key-a');

    l2.release();
    l3.release();
    l4.release();
    l5.release();
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 4 });
  });

  it('preserves empty-pool capacity semantics when no keys are configured', () => {
    const pool = new NexaraKeyPool({ maxStreamsPerKey: 6 });
    expect(pool.hasKeys()).toBe(false);
    expect(pool.capacity).toEqual({ active: 0, max: 6, available: 0 });
    expect(pool.canOpenLanes(2)).toBe(true);
    expect(pool.acquire()).toBeUndefined();
  });

  it('marks auth/billing failures dead, puts rate-limited keys in cooldown, and never logs raw keys', () => {
    let now = 1_000;
    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const log = {
      warn: vi.fn((obj: Record<string, unknown>, msg: string) => {
        warnings.push({ obj, msg });
      }),
    } as unknown as pino.Logger;

    const pool = new NexaraKeyPool({
      apiKeys: ['nx-secret-dead-key-111', 'nx-secret-rate-key-222', 'nx-secret-good-key-333'],
      maxStreamsPerKey: 2,
      cooldownMs: 5_000,
      log,
      now: () => now,
    });

    const l1 = pool.acquire()!;
    expect(l1.key).toBe('nx-secret-dead-key-111');
    expect(l1.keyId).toBe(nexaraKeyId('nx-secret-dead-key-111'));
    expect(l1.keyId).toMatch(/^key_[0-9a-f]{6}$/);
    l1.reportAuthOrBillingFailure('http:401');
    l1.release();

    // Dead key reduces max and available capacity, never re-acquired
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 4 });

    const l2 = pool.acquire()!;
    expect(l2.key).toBe('nx-secret-rate-key-222');
    l2.reportRateLimitFailure('http:429');
    l2.release();

    // Cooldown key still counts toward max (alive), but not available
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 2 });
    const l3 = pool.acquire()!;
    expect(l3.key).toBe('nx-secret-good-key-333');
    l3.release();

    // Advance past cooldown -> key 2 recovers
    now += 5_000;
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 4 });
    const l4 = pool.acquire()!;
    expect(l4.key).toBe('nx-secret-rate-key-222');
    l4.release();

    // Verify no secret leaked into logs
    const serialized = JSON.stringify(warnings);
    expect(serialized).not.toContain('nx-secret-dead-key-111');
    expect(serialized).not.toContain('nx-secret-rate-key-222');
    expect(serialized).not.toContain('nx-secret-');
    expect(serialized).toContain(l1.keyId);
    expect(serialized).toContain(l2.keyId);
  });

  it('hot-reloads keysFile on change, drains removed keys gracefully, and tolerates read errors', () => {
    let now = 10_000;
    const keysFile = makeTempFile('api_keys_nexara', 'api:nx-file-1\napi:nx-file-2\n');
    const warn = vi.fn();
    const log = { warn } as unknown as pino.Logger;

    const pool = new NexaraKeyPool({
      keysFile,
      apiKey: 'nx-fallback-env',
      maxStreamsPerKey: 2,
      reloadIntervalMs: 2_000,
      log,
      now: () => now,
    });

    expect(pool.capacity).toEqual({ active: 0, max: 6, available: 6 });

    // Hold a lease on nx-file-1 and mark nx-file-2 dead (exclude nx-file-1 to activate reserve key nx-file-2)
    const activeLease = pool.acquire()!;
    expect(activeLease.key).toBe('nx-file-1');
    const deadLease = pool.acquire(new Set([activeLease.key]))!;
    expect(deadLease.key).toBe('nx-file-2');
    deadLease.reportAuthOrBillingFailure('ws_close:4402');
    deadLease.release();

    // Update file: remove nx-file-1 and nx-file-2, add nx-file-3
    fs.writeFileSync(keysFile, 'api:nx-file-3\n', 'utf8');
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(keysFile, future, future);
    now += 2_500;

    // nx-file-1 is still active (draining), but not in max/available; nx-file-3 + nx-fallback-env are available
    expect(pool.capacity).toEqual({ active: 1, max: 4, available: 4 });
    const lNew = pool.acquire()!;
    expect(lNew.key).toBe('nx-file-3');
    lNew.release();
    activeLease.release();
    expect(pool.capacity).toEqual({ active: 0, max: 4, available: 4 });

    // Re-adding previously dead nx-file-2 after it was removed makes it healthy again
    fs.writeFileSync(keysFile, 'api:nx-file-3\napi:nx-file-2\n', 'utf8');
    const future2 = new Date(Date.now() + 10_000);
    fs.utimesSync(keysFile, future2, future2);
    now += 2_500;
    expect(pool.capacity).toEqual({ active: 0, max: 6, available: 6 });

    // Delete file -> logs warn without crashing and keeps previous keys
    fs.unlinkSync(keysFile);
    now += 2_500;
    expect(pool.capacity).toEqual({ active: 0, max: 6, available: 6 });
    expect(warn).toHaveBeenCalled();
  });

  it('tracks native usage, persists state without secrets, and restores across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-state-'));
    tempDirs.push(dir);
    const keysFile = path.join(dir, 'api_keys_nexara');
    const stateFile = path.join(dir, 'usage.json');
    fs.writeFileSync(
      keysFile,
      [
        'login:secret-user-1@example.com',
        'password:super-secret-password-1',
        'api:nx-raw-secret-key-1',
        'login:secret-user-2@example.com',
        'password:super-secret-password-2',
        'api:nx-raw-secret-key-2',
      ].join('\n'),
      'utf8',
    );

    const pool1 = new NexaraKeyPool({
      keysFile,
      stateFile,
      maxStreamsPerKey: 2,
    });
    const l1 = pool1.acquire()!;
    expect(l1.key).toBe('nx-raw-secret-key-1');
    // 30 minutes used (default budget is 120 stream-minutes per key -> 240 total, 210 remaining)
    l1.recordUsage(30 * 60_000);
    l1.release();

    expect(pool1.summary()).toMatchObject({
      totalKeys: 2,
      activatedKeys: 1,
      reserveKeys: 1,
      totalRemainingMinutes: 210,
      activatedRemainingMinutes: 90,
    });

    // Verify stateFile exists and contains zero secrets
    const rawState = fs.readFileSync(stateFile, 'utf8');
    expect(rawState).not.toContain('nx-raw-secret-key-1');
    expect(rawState).not.toContain('nx-raw-secret-key-2');
    expect(rawState).not.toContain('secret-user-1@example.com');
    expect(rawState).not.toContain('super-secret-password-1');
    expect(rawState).toContain(l1.keyId);

    // Reconstruct pool from persisted stateFile
    const pool2 = new NexaraKeyPool({
      keysFile,
      stateFile,
      maxStreamsPerKey: 2,
    });
    expect(pool2.summary()).toMatchObject({
      totalKeys: 2,
      activatedKeys: 1,
      reserveKeys: 1,
      totalRemainingMinutes: 210,
      activatedRemainingMinutes: 90,
    });
    // Mark first key dead due to billing -> remaining becomes 0 and persisted
    const l2 = pool2.acquire()!;
    expect(l2.key).toBe('nx-raw-secret-key-1');
    l2.reportAuthOrBillingFailure('http:402');
    l2.release();
    expect(pool2.summary()).toMatchObject({
      deadKeys: 1,
      healthyKeys: 1,
      totalRemainingMinutes: 120,
      activatedRemainingMinutes: 0,
    });

    const pool3 = new NexaraKeyPool({
      keysFile,
      stateFile,
      maxStreamsPerKey: 2,
    });
    expect(pool3.summary()).toMatchObject({
      deadKeys: 1,
      healthyKeys: 1,
      totalRemainingMinutes: 120,
    });
    pool1.shutdown();
    pool2.shutdown();
    pool3.shutdown();
  });

  it('calibrates activated keys via login + view_account, respects interval, skips reserve keys, and marks zero credits dead', async () => {
    let now = 1_000_000;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-cal-'));
    tempDirs.push(dir);
    const keysFile = path.join(dir, 'api_keys_nexara');
    const stateFile = path.join(dir, 'usage.json');
    fs.writeFileSync(
      keysFile,
      [
        'login:active@example.com',
        'password:pw-active',
        'api:nx-active-key',
        'login:reserve@example.com',
        'password:pw-reserve',
        'api:nx-reserve-key',
      ].join('\n'),
      'utf8',
    );

    const calls: Array<{ url: string; username?: string }> = [];
    // Real Nexara account returns credits=72, rate=0.006 (batch rate); realtime rate = rate * 5/3 = 0.010 -> 120 stream-min
    let activeCredits = 72;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/jwt/login')) {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ''));
        calls.push({ url, username: body.get('username') ?? undefined });
        return new Response(JSON.stringify({ access_token: 'jwt-test-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/view_account')) {
        calls.push({ url });
        return new Response(JSON.stringify({ credits: activeCredits, rate: 0.006 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const pool = new NexaraKeyPool({
      keysFile,
      stateFile,
      defaultBudgetMinutes: 200,
      billingSyncEnabled: true,
      billingSyncIntervalMs: 60_000,
      minBillingSyncIntervalMs: 60_000,
      billingBaseUrl: 'https://api.nexara.test',
      fetchImpl,
      now: () => now,
    });

    // Before acquire: no calibration calls at all
    expect(calls).toHaveLength(0);

    // First acquire activates nx-active-key and triggers initial calibration; nx-reserve-key is untouched
    const l1 = pool.acquire()!;
    expect(l1.key).toBe('nx-active-key');
    await vi.waitFor(() => {
      expect(pool.summary().activatedRemainingMinutes).toBe(120);
    });
    expect(calls.filter((c) => c.username === 'active@example.com')).toHaveLength(1);
    expect(calls.filter((c) => c.username === 'reserve@example.com')).toHaveLength(0);
    l1.release();

    // Within interval -> no second calibration
    now += 30_000;
    const l2 = pool.acquire()!;
    l2.recordUsage(60_000);
    l2.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.username === 'active@example.com')).toHaveLength(1);
    expect(pool.summary().activatedRemainingMinutes).toBe(119);

    // Past interval with credits = 0 -> calibrates again and marks key dead
    now += 40_000;
    activeCredits = 0;
    const l3 = pool.acquire()!;
    l3.release();
    await vi.waitFor(() => {
      expect(pool.summary().deadKeys).toBe(1);
    });
    expect(calls.filter((c) => c.username === 'active@example.com')).toHaveLength(2);
    expect(calls.filter((c) => c.username === 'reserve@example.com')).toHaveLength(0);
    pool.shutdown();
  });

  it('applies backoff after calibration HTTP failure and retries only after backoff elapses', async () => {
    let now = 2_000_000;
    const keysFile = makeTempFile(
      'api_keys_nexara',
      ['login:backoff@example.com', 'password:pw-backoff', 'api:nx-backoff-key'].join('\n'),
    );

    let loginAttempts = 0;
    let shouldFail = true;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/jwt/login')) {
        loginAttempts++;
        if (shouldFail) {
          return new Response('service unavailable', { status: 500 });
        }
        return new Response(JSON.stringify({ access_token: 'jwt-ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/view_account')) {
        return new Response(JSON.stringify({ credits: 36, rate: 0.006 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const pool = new NexaraKeyPool({
      keysFile,
      defaultBudgetMinutes: 120,
      realtimeRatePerSec: 0.01,
      billingSyncEnabled: true,
      billingSyncIntervalMs: 30_000,
      minBillingSyncIntervalMs: 30_000,
      billingBaseUrl: 'https://api.nexara.test',
      fetchImpl,
      now: () => now,
    });

    // First acquire triggers calibration -> fails with 500 -> sets backoff
    const l1 = pool.acquire()!;
    await vi.waitFor(() => expect(loginAttempts).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    l1.release();

    // Immediate next acquire / usage within backoff -> must NOT hammer /auth/jwt/login
    now += 10_000;
    const l2 = pool.acquire()!;
    l2.recordUsage(5_000);
    l2.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(loginAttempts).toBe(1);

    // Advance past backoff (30_000 ms) -> retries and succeeds (60 min remaining)
    shouldFail = false;
    now += 25_000;
    const l3 = pool.acquire()!;
    l3.release();
    await vi.waitFor(() => expect(pool.summary().activatedRemainingMinutes).toBe(60));
    expect(loginAttempts).toBe(2);
    pool.shutdown();
  });

  it('retires key as dead on recordUsage when remaining balance drops below minRemainingRub (< 1 RUB = 100s at 0.01 RUB/s)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-minrub-usage-'));
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'usage.json');

    const pool = new NexaraKeyPool({
      apiKeys: ['nx-low-1', 'nx-reserve-2'],
      defaultBudgetMinutes: 3, // 180_000 ms (1.8 RUB)
      stateFile,
    });

    const l1 = pool.acquire()!;
    expect(l1.key).toBe('nx-low-1');
    // Use 80_000 ms -> remaining 100_000 ms (exactly 1.0 RUB) -> still healthy
    l1.recordUsage(80_000);
    expect(pool.summary()).toMatchObject({ deadKeys: 0, healthyKeys: 2 });

    // Use 1_000 ms more -> remaining 99_000 ms (< 100_000 ms = 1 RUB) -> dead
    l1.recordUsage(1_000);
    l1.release();

    expect(pool.summary()).toMatchObject({
      deadKeys: 1,
      healthyKeys: 1,
      reserveKeys: 1,
      activatedRemainingMinutes: 0,
    });

    // Persisted in usage.json as dead with below_min_balance
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      keys: Record<string, { dead?: boolean; deadReason?: string; remainingMs: number }>;
    };
    expect(persisted.keys[l1.keyId]).toMatchObject({
      dead: true,
      deadReason: 'below_min_balance',
      remainingMs: 99_000,
    });

    // Next acquire skips retired key and activates reserve key
    const l2 = pool.acquire()!;
    expect(l2.key).toBe('nx-reserve-2');
    l2.release();
    pool.shutdown();
  });

  it('retires key as dead on maybeCalibrateKey when calibrated credits are below minRemainingRub', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-minrub-cal-'));
    tempDirs.push(dir);
    const keysFile = path.join(dir, 'api_keys_nexara');
    const stateFile = path.join(dir, 'usage.json');
    fs.writeFileSync(
      keysFile,
      [
        'login:cal@example.com',
        'password:pw',
        'api:nx-cal-low',
        'api:nx-cal-backup',
      ].join('\n'),
      'utf8',
    );

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/jwt/login')) {
        return new Response(JSON.stringify({ access_token: 'jwt-ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/view_account')) {
        // 0.85 RUB at batch rate 0.006 -> realtime 0.01 RUB/s -> 85_000 ms < 100_000 ms (1 RUB)
        return new Response(JSON.stringify({ credits: 0.85, rate: 0.006 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const pool = new NexaraKeyPool({
      keysFile,
      stateFile,
      defaultBudgetMinutes: 120,
      billingSyncEnabled: true,
      billingSyncIntervalMs: 60_000,
      minBillingSyncIntervalMs: 60_000,
      billingBaseUrl: 'https://api.nexara.test',
      fetchImpl,
    });

    const l1 = pool.acquire()!;
    expect(l1.key).toBe('nx-cal-low');
    l1.release();

    await vi.waitFor(() => {
      expect(pool.summary().deadKeys).toBe(1);
    });

    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      keys: Record<string, { dead?: boolean; deadReason?: string }>;
    };
    expect(persisted.keys[l1.keyId]).toMatchObject({
      dead: true,
      deadReason: 'below_min_balance',
    });

    const l2 = pool.acquire()!;
    expect(l2.key).toBe('nx-cal-backup');
    l2.release();
    pool.shutdown();
  });

  it('retires already-activated low-balance keys on startup syncEntries from usage.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexara-minrub-sync-'));
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'usage.json');
    const lowKeyId = nexaraKeyId('nx-persisted-low');

    // Simulate legacy usage.json where key had < 1 RUB left (50_000 ms) but was not yet marked dead
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        keys: {
          [lowKeyId]: {
            activated: true,
            usedMs: 7_150_000,
            remainingMs: 50_000,
          },
        },
      }),
      'utf8',
    );

    const pool = new NexaraKeyPool({
      apiKeys: ['nx-persisted-low', 'nx-fresh-backup'],
      stateFile,
    });

    expect(pool.summary()).toMatchObject({
      deadKeys: 1,
      healthyKeys: 1,
      reserveKeys: 1,
    });

    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      keys: Record<string, { dead?: boolean; deadReason?: string }>;
    };
    expect(persisted.keys[lowKeyId]).toMatchObject({
      dead: true,
      deadReason: 'below_min_balance',
    });

    const l1 = pool.acquire()!;
    expect(l1.key).toBe('nx-fresh-backup');
    l1.release();
    pool.shutdown();
  });
});
