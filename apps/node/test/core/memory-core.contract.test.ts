import { coreContract } from '@ia/shared/testkit';
import { MemoryCore } from '../../src/core/memory-core.js';

coreContract('MemoryCore', async () => {
  const mem = new MemoryCore();
  return {
    core: mem,
    allow: async (email) => mem.allow(email),
    codeFor: async (email) => mem.lastCode(email)!,
    disableModel: async (key) => mem.disableModel(key),
    cleanup: async () => undefined,
  };
});
