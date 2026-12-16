import { exportJWK, exportPKCS8, generateKeyPair as joseGenerateKeyPair, importPKCS8,
  importJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import type { UserDto } from './types.js';

export interface AuthUser { userId: string; email: string; role: 'user' | 'admin'; sessionId?: string }

export async function generateKeyPair(): Promise<{ privatePem: string; jwk: object & { kid: string } }> {
  const { publicKey, privateKey } = await joseGenerateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const privatePem = await exportPKCS8(privateKey);
  const pub = await exportJWK(publicKey);
  const kid = crypto.randomUUID();
  const jwk: object & { kid: string } = { ...pub, kid, alg: 'EdDSA', use: 'sig' } as JWK & { kid: string };
  return { privatePem, jwk };
}

export async function signToken(privatePem: string, kid: string, user: UserDto, ttlSec: number,
  nowSec: number = Math.floor(Date.now() / 1000), sessionId?: string): Promise<string> {
  const key = await importPKCS8(privatePem, 'EdDSA');
  const jwt = new SignJWT({ email: user.email, role: user.role })
    .setProtectedHeader({ alg: 'EdDSA', kid })
    .setSubject(user.id)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSec);
  if (sessionId) jwt.setJti(sessionId);
  return jwt.sign(key);
}

const importedJwkCache = new WeakMap<object, ReturnType<typeof importJWK>>();

export async function verifyToken(jwks: { keys: object[] }, token: string,
  nowSec: number = Math.floor(Date.now() / 1000)): Promise<AuthUser> {
  const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString()) as { kid?: unknown };
  if (typeof header.kid !== 'string' || !header.kid) throw new Error('unknown key id');
  const jwk = (jwks.keys as JWK[]).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown key id');
  let keyPromise = importedJwkCache.get(jwk);
  if (!keyPromise) {
    keyPromise = importJWK(jwk, 'EdDSA');
    importedJwkCache.set(jwk, keyPromise);
  }
  const key = await keyPromise;
  const { payload } = await jwtVerify(token, key, { algorithms: ['EdDSA'], currentDate: new Date(nowSec * 1000),
    requiredClaims: ['exp', 'sub'] });
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string'
    || (payload['role'] !== 'user' && payload['role'] !== 'admin')) throw new Error('malformed token');
  return { userId: payload.sub, email: payload.email, role: payload['role'],
    ...(typeof payload.jti === 'string' ? { sessionId: payload.jti } : {}) };
}
