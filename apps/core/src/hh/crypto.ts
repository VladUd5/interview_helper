import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { z } from 'zod';
import { isUuid } from '../ids.js';

export const HH_AES_ALGORITHM = 'aes-256-gcm';
export const HH_KEY_BYTES = 32;
export const HH_IV_BYTES = 12;
export const HH_AUTH_TAG_BYTES = 16;
export const MAX_STORAGE_STATE_BYTES = 512 * 1024;

// Non-strict object schemas tolerate extra Chromium/Playwright 1.52 metadata
// fields (e.g. partitionKey, _crHasCrossSiteAncestor, indexedDB) while stripping
// unknown properties so only canonical storageState fields are persisted.
const hhCookieSchema = z.object({
  name: z.string().min(1).max(256).refine((v) => !v.includes('\0')),
  value: z.string().max(16_384).refine((v) => !v.includes('\0')),
  domain: z.string().min(1).max(255).refine((v) => !v.includes('\0')),
  path: z.string().min(1).max(1_024).default('/'),
  expires: z.number().finite().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
});

const hhOriginStorageItemSchema = z.object({
  name: z.string().min(1).max(512).refine((v) => !v.includes('\0')),
  value: z.string().max(32_768).refine((v) => !v.includes('\0')),
});

const hhOriginSchema = z.object({
  origin: z.string().url().max(512),
  localStorage: z.array(hhOriginStorageItemSchema).max(200).default([]),
});

const rawStorageStateSchema = z.object({
  cookies: z.array(hhCookieSchema).min(1).max(500),
  origins: z.array(hhOriginSchema).max(100).optional(),
});

export type HhCookie = z.output<typeof hhCookieSchema>;
export type HhStorageState = {
  cookies: HhCookie[];
  origins?: Array<z.output<typeof hhOriginSchema>>;
};

export interface HhAadContext {
  userId: string;
  sessionId: string;
}

export interface EncryptedHhStorageState {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

export interface ValidatedHhStorageStateResult {
  state: HhStorageState;
  domain: string;
  cookieCount: number;
}

function normalizeCookieDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\.+/, '');
}

export function isAllowedHhDomain(domain: string, allowLoopback = false): boolean {
  const normalized = normalizeCookieDomain(domain);
  if (normalized === 'hh.ru' || normalized.endsWith('.hh.ru')) return true;
  if (allowLoopback && (normalized === '127.0.0.1' || normalized === 'localhost')) return true;
  return false;
}

function isAllowedHhOrigin(originUrl: string, allowLoopback = false): boolean {
  try {
    const parsed = new URL(originUrl);
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if ((host === 'hh.ru' || host.endsWith('.hh.ru')) && parsed.protocol === 'https:') {
      return true;
    }
    if (
      allowLoopback
      && (host === '127.0.0.1' || host === 'localhost')
      && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Parses a 32-byte AES-256 key from hex (64 chars) or base64/base64url.
 * Returns null when unconfigured (empty string / undefined).
 */
export function parseHhEncryptionKey(raw: string | undefined): Buffer | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed) && trimmed.length >= 43 && trimmed.length <= 48) {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64');
    if (decoded.length === HH_KEY_BYTES) {
      return decoded;
    }
  }

  throw new Error('HH_SESSION_ENCRYPTION_KEY must encode exactly 32 bytes (64 hex chars or 44 base64 chars)');
}

function buildAad(context: HhAadContext): Buffer {
  const userId = context.userId.trim().toLowerCase();
  const sessionId = context.sessionId.trim().toLowerCase();
  if (!isUuid(userId) || !isUuid(sessionId)) {
    throw new CoreError('invalid', 'Некорректный идентификатор сессии');
  }
  return Buffer.from(`${userId}:${sessionId}`, 'utf8');
}

/**
 * Validates Playwright storageState JSON or object, strips unknown metadata and
 * third-party cookies/origins, and never leaks cookie contents in error messages.
 */
export function validateHhStorageState(
  input: unknown,
  options?: { allowLoopback?: boolean },
): ValidatedHhStorageStateResult {
  let parsedInput: unknown = input;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > MAX_STORAGE_STATE_BYTES) {
      throw new CoreError('invalid', 'Файл storageState слишком велик (максимум 512 КБ)');
    }
    try {
      parsedInput = JSON.parse(input);
    } catch {
      throw new CoreError('invalid', 'Некорректный формат JSON в storageState');
    }
  }

  const parsed = rawStorageStateSchema.safeParse(parsedInput);
  if (!parsed.success) {
    throw new CoreError('invalid', 'Некорректная структура storageState (ожидается массив cookies Playwright)');
  }

  const allowLoopback = options?.allowLoopback === true;
  const matchingCookies = parsed.data.cookies.filter((cookie) => isAllowedHhDomain(cookie.domain, allowLoopback));
  if (matchingCookies.length === 0) {
    throw new CoreError('invalid', 'В storageState не найдены cookies домена hh.ru');
  }

  const matchingOrigins = (parsed.data.origins ?? []).filter((entry) =>
    isAllowedHhOrigin(entry.origin, allowLoopback),
  );

  const filteredState: HhStorageState = {
    cookies: matchingCookies,
    ...(matchingOrigins.length > 0 ? { origins: matchingOrigins } : {}),
  };

  const serializedBytes = Buffer.byteLength(JSON.stringify(filteredState), 'utf8');
  if (serializedBytes > MAX_STORAGE_STATE_BYTES) {
    throw new CoreError('invalid', 'Размер storageState превышает допустимый лимит');
  }

  const hasHhDomain = matchingCookies.some((cookie) => {
    const d = normalizeCookieDomain(cookie.domain);
    return d === 'hh.ru' || d.endsWith('.hh.ru');
  });
  const primaryDomain = hasHhDomain ? 'hh.ru' : normalizeCookieDomain(matchingCookies[0]!.domain);

  return {
    state: filteredState,
    domain: primaryDomain,
    cookieCount: matchingCookies.length,
  };
}

export function encryptHhStorageState(
  state: HhStorageState,
  key: Buffer,
  aadContext: HhAadContext,
): EncryptedHhStorageState {
  if (key.length !== HH_KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM key length');
  }
  const aad = buildAad(aadContext);
  const iv = randomBytes(HH_IV_BYTES);
  const cipher = createCipheriv(HH_AES_ALGORITHM, key, iv, { authTagLength: HH_AUTH_TAG_BYTES });
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(state), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

export function decryptHhStorageState(
  encrypted: EncryptedHhStorageState,
  key: Buffer,
  aadContext: HhAadContext,
  options?: { allowLoopback?: boolean },
): HhStorageState {
  if (key.length !== HH_KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM key length');
  }
  if (encrypted.iv.length !== HH_IV_BYTES || encrypted.authTag.length !== HH_AUTH_TAG_BYTES) {
    throw new Error('Invalid AES-256-GCM IV or authTag length');
  }
  const aad = buildAad(aadContext);
  let plaintext: string;
  try {
    const decipher = createDecipheriv(HH_AES_ALGORITHM, key, encrypted.iv, { authTagLength: HH_AUTH_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(encrypted.authTag);
    const buf = Buffer.concat([decipher.update(encrypted.ciphertext), decipher.final()]);
    plaintext = buf.toString('utf8');
  } catch {
    throw new Error('Failed to authenticate or decrypt HH storageState');
  }
  return validateHhStorageState(plaintext, options).state;
}
