import { coreContract } from '@ia/shared/testkit';
import { setEnabled } from '../src/catalog.js';
import { HttpCore } from '../../node/src/core/http-core.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';

coreContract('HttpCore', async () => {
  const s = await startCoreApp({ listen: true });
  const core = new HttpCore({ url: s.url, secret: SECRET });
  return {
    core,
    allow: s.allow,
    codeFor: async () => FIXED_CODE,
    disableModel: (key) => setEnabled(s.db, key, false),
    cleanup: async () => { await core.close(); await s.stop(); },
  };
});
