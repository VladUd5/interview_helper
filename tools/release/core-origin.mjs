import { isIP } from 'node:net';

export function validateCoreOrigin(value) {
  try {
    const origin = new URL(value);
    if (origin.protocol === 'https:' && !origin.port && origin.origin === value
        && origin.hostname.includes('.') && isIP(origin.hostname) === 0
        && !/\.(?:localhost|local|test|invalid|example)$/.test(origin.hostname)) {
      return origin.origin;
    }
  } catch {
    // Fail without printing malformed configuration.
  }
  throw new Error('RELEASE_CORE_ORIGIN must be the canonical HTTPS origin of the release service.');
}
