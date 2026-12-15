import pino from 'pino';
import { coreStartupError, loadConfig } from './config.js';
import { buildNode } from './node.js';
import { MemoryCore } from './core/memory-core.js';
import { HttpCore } from './core/http-core.js';
import type { CoreApi } from '@ia/shared';

const startupError = coreStartupError();
if (startupError) {
  console.error(startupError);
  process.exit(1);
}
const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });

let core: CoreApi;
const coreUrl = process.env.CORE_URL ?? '';
if (coreUrl === 'memory:') {
  const devCodes = !process.env.DEV_FIXED_CODE && process.env.NODE_ENV !== 'production';
  const mem = new MemoryCore({
    fixedCode: process.env.DEV_FIXED_CODE || undefined,
    // the only place where a login code is logged: local development with the in-memory core, never in production
    ...(devCodes ? { onCode: (email: string, code: string) => log.info({ email, code }, 'dev login code') } : {}),
  });
  for (const e of (process.env.DEV_ALLOW ?? '').split(',')) if (e.trim()) mem.allow(e);
  core = mem;
} else if (/^https?:\/\//.test(coreUrl)) {
  core = new HttpCore({ url: coreUrl, secret: process.env.NODE_SECRET ?? '' });
} else {
  console.error(`CORE_URL="${coreUrl}" is not supported. Use CORE_URL=http://host:port or CORE_URL=memory:`);
  process.exit(1);
}

const node = buildNode({ core, env: process.env, log });
await node.start();

let stopping: Promise<void> | undefined;
function stop() {
  stopping ??= (async () => {
    await node.stop();
    if (core instanceof HttpCore) await core.close();
    process.exit(0);
  })();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
