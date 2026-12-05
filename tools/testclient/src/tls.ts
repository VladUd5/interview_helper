import { readFileSync } from 'node:fs';

/** Shared by the legacy bundle transport and the independent native client. */
export function clientCredentials<T>(
  options: { secure?: boolean; caFile?: string },
  credentials: { createSsl(root?: Buffer): T; createInsecure(): T },
): T {
  if (options.caFile && !options.secure) throw new Error('caFile requires secure');
  const root = options.caFile ? readFileSync(options.caFile) : undefined;
  return options.secure ? credentials.createSsl(root) : credentials.createInsecure();
}
