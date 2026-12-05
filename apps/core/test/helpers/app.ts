import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { generateKeyPair } from '@ia/shared';
import { createCoreApp } from '../../src/http.js';
import { createSigner } from '../../src/auth/tokens.js';
import { allowEmail } from '../../src/auth/codes.js';
import { loadCoreConfig } from '../../src/config.js';
import { parseCatalog, syncCatalog } from '../../src/catalog.js';
import type { Mailer } from '../../src/auth/mailer.js';
import { testDb } from './db.js';

export const SECRET = 'test-secret';
export const FIXED_CODE = '424242';

/** The real core app on a fresh schema, with the dev catalog synced; `url` is set once listening. */
export async function startCoreApp(o: { listen?: boolean; log?: pino.Logger; mailer?: Mailer; code?: string; reviewWorkerSecret?: string } = {}) {
  const { db, drop } = await testDb();
  await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../../config/catalog.dev.yaml', import.meta.url), 'utf8')));
  const filesDir = await mkdtemp(join(tmpdir(), 'ia-files-'));
  const config = { ...loadCoreConfig({}), nodeSecret: SECRET, reviewWorkerSecret: o.reviewWorkerSecret, devFixedCode: o.code ?? FIXED_CODE, filesDir };
  const signer = await createSigner((await generateKeyPair()).privatePem);
  const mailer: Mailer = o.mailer ?? { sendCode: async () => undefined };
  const app = createCoreApp({ db, signer, mailer, config, log: o.log ?? pino({ level: 'silent' }) });
  let url = '';
  if (o.listen) url = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    app, db, url, config,
    allow: (email: string) => allowEmail(db, email),
    async stop() { await app.close(); await drop(); await rm(filesDir, { recursive: true, force: true }); },
  };
}
