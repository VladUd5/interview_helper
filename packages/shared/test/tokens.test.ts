import { describe, it, expect } from 'vitest';
import { generateKeyPair, signToken, verifyToken } from '../src/tokens.js';

describe('tokens', () => {
  const user = { id: 'u1', email: 'a@b.c', role: 'user', createdAt: '2026-01-01T00:00:00Z' } as const;
  it('токен подписывается и проверяется, истёкший отвергается', async () => {
    const { privatePem, jwk } = await generateKeyPair();
    const t = await signToken(privatePem, jwk.kid, user, 30 * 86400, 1000);
    expect(await verifyToken({ keys: [jwk] }, t, 1001)).toEqual({ userId: 'u1', email: 'a@b.c', role: 'user' });
    await expect(verifyToken({ keys: [jwk] }, t, 1000 + 30 * 86400 + 1)).rejects.toThrow();
    expect(JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).exp).toBe(1000 + 30 * 86400);
  });
  it('чужая подпись отвергается', async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const t = await signToken(a.privatePem, a.jwk.kid, user, 100, 1000);
    await expect(verifyToken({ keys: [b.jwk] }, t, 1001)).rejects.toThrow();
  });
});
