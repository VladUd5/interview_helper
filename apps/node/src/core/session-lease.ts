import { createHmac, timingSafeEqual } from 'node:crypto';
import { CoreError } from '@ia/shared';

/** Verify only: no persistence, no lease renewal, no public ownership input. */
export function verifySessionLease(secret: string, value: string, owner: string, scope: string, now: number): number {
  const stale = () => new CoreError('not_resumable');
  if (!secret || typeof value !== 'string' || value.length > 2048) throw stale();
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) throw stale();
  const wanted = createHmac('sha256', secret).update(`desktop-command-v1.${payload}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw stale();
  let claims: { owner: string; scope: string; issued?: number; expires: number; window: string };
  try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims; }
  catch { throw stale(); }
  if (claims.owner !== owner || claims.scope !== scope || !Number.isSafeInteger(claims.expires) || claims.expires <= now
    || claims.expires > now + 5 * 60_000 || typeof claims.window !== 'string'
    || (claims.issued !== undefined && (!Number.isSafeInteger(claims.issued) || claims.issued > now
      || claims.expires - claims.issued !== 5 * 60_000))) throw stale();
  return claims.expires;
}
