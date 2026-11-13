import type { Logger } from 'pino';
import type { CoreApi } from '@ia/shared';
import type { EngineConfig } from '../config.js';

/** Dependencies of the meeting engine; later tasks add providers, the event sink and prompts. */
export interface EngineDeps {
  core: CoreApi;
  config: EngineConfig;
  log: Logger;
}
