import { coreContract } from '@ia/shared/testkit';
import { HttpCore } from '../../node/src/core/http-core.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';

coreContract('HttpCore', async () => {
  const s = await startCoreApp({ listen: true });
  return {
    core: new HttpCore({ url: s.url, secret: SECRET }),
    allow: s.allow,
    codeFor: async () => FIXED_CODE,
    cleanup: s.stop,
  };
});
