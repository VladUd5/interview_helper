import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import type { MeetingEvent } from '@ia/shared';
import { startCoreApp, SECRET } from '../../../apps/core/test/helpers/app.js';
import { meetingFeed } from '../../../apps/core/src/events.js';
import { loadConfig } from '../../../apps/node/src/config.js';
import { createGrpcServer } from '../../../apps/node/src/compat/server.js';
import { buildHandlers } from '../../../apps/node/src/compat/handlers/index.js';
import { createVerifier } from '../../../apps/node/src/compat/auth.js';
import { loadPrompts } from '../../../apps/node/src/engine/prompt.js';
import { MeetingEngine } from '../../../apps/node/src/engine/engine.js';
import { Outbox } from '../../../apps/node/src/engine/outbox.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import { FakeSpeech, type FakeUtterance } from '../../../apps/node/src/providers/speech-fake.js';
import { FakeText } from '../../../apps/node/src/providers/text-fake.js';

/** The core (own database schema, dev catalog) and the node (HttpCore, fake providers) in one process on free ports. */
export async function startSystem(o: { script?: FakeUtterance[]; email?: string; code?: string } = {}) {
  const email = o.email ?? 'user@mail.ru';
  const core = await startCoreApp({ listen: true, code: o.code ?? '000000' });
  await core.allow(email);
  const log = pino({ level: 'silent' });
  const config = loadConfig({});
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  const outbox = new Outbox({ core: httpCore, config: config.engine, log });
  const fakeText = new FakeText();
  const engine = new MeetingEngine({
    core: httpCore, config: config.engine, log, sink: outbox,
    speech: new FakeSpeech(o.script ?? []), text: () => fakeText,
    prompts: loadPrompts(fileURLToPath(new URL('../../../apps/node/prompts', import.meta.url))),
  });
  const verifier = createVerifier(httpCore, Date.now, log);
  await verifier.start();
  const server = createGrpcServer(buildHandlers(httpCore, config, verifier, engine, log));
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))));
  let stopped = false;
  return {
    addr: `127.0.0.1:${port}`,
    /** Sends what the node's event queue still holds to the core. */
    flush: (): Promise<void> => outbox.stop(),
    feed: (id: string): Promise<MeetingEvent[]> => meetingFeed(core.db, id),
    async meetingRow(id: string): Promise<Record<string, any>> {
      return (await core.db.query('select * from meetings where id = $1', [id])).rows[0];
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      verifier.stop();
      await engine.shutdown();
      await outbox.stop();
      server.forceShutdown();
      await httpCore.close();
      await core.stop();
    },
  };
}
