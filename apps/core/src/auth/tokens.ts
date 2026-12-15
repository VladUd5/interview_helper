import { createPublicKey } from 'node:crypto';
import { calculateJwkThumbprint, exportJWK } from 'jose';
import { signToken, type UserDto } from '@ia/shared';
import { loadCoreConfig } from '../config.js';

const ttlSec = loadCoreConfig({}).tokenTtlMs / 1000;

/** Signs tokens with `privatePem`; the public JWK and its kid (thumbprint) are derived from it. */
export async function createSigner(privatePem: string): Promise<{
  sign(user: UserDto, nowSec?: number, sessionId?: string): Promise<string>;
  jwks(): { keys: object[] };
}> {
  const pub = await exportJWK(createPublicKey(privatePem));
  const kid = await calculateJwkThumbprint(pub);
  const jwk = { ...pub, kid, alg: 'EdDSA', use: 'sig' };
  return {
    sign: (user, nowSec, sessionId) => signToken(privatePem, kid, user, ttlSec, nowSec, sessionId),
    jwks: () => ({ keys: [jwk] }),
  };
}
