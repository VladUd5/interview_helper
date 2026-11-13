import pino, { type Logger } from 'pino';
import type { CoreApi } from '@ia/shared';
import type { NodeConfig } from '../../config.js';
import { withAuth, type Verifier } from '../auth.js';
import type { Handlers } from '../server.js';
import { authHandlers } from './auth.js';
import type { MeetingEngine } from '../../engine/engine.js';
import { answerHandlers } from './answer.js';
import { audioHandlers } from './audio.js';
import { sessionHandlers } from './session.js';
import { stubHandlers } from './stubs.js';
import { userHandlers } from './user.js';

/** All gRPC handlers of the node; every method except the four login ones is wrapped in withAuth. */
export function buildHandlers(core: CoreApi, cfg: NodeConfig, verifier: Verifier, engine: MeetingEngine,
  log: Logger = pino({ level: 'silent' })): Handlers {
  const stubs = Object.fromEntries(
    Object.entries(stubHandlers).map(([k, h]) => [k, withAuth(verifier, (_u, call, cb) => (h as any)(call, cb))]),
  );
  return { ...stubs, ...authHandlers(core, log), ...userHandlers(core, cfg, verifier),
    ...sessionHandlers(engine, verifier), ...audioHandlers(engine, verifier), ...answerHandlers(engine, verifier) };
}
