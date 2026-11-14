import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import type { MeetingEvent } from '@ia/shared';
import { startCoreApp, SECRET } from '../../../apps/core/test/helpers/app.js';
import { meetingFeed } from '../../../apps/core/src/events.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import type { FakeUtterance } from '../../../apps/node/src/providers/speech-fake.js';

/** The core (own database schema, dev catalog) and the node built as in production (HttpCore, fake providers) on free ports. */
export async function startSystem(o: { script?: FakeUtterance[]; email?: string; code?: string } = {}) {
  const email = o.email ?? 'user@mail.ru';
  const core = await startCoreApp({ listen: true, code: o.code ?? '000000' });
  await core.allow(email);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-system-'));
  const scriptFile = path.join(dir, 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(o.script ?? []));
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  const node = buildNode({
    core: httpCore, log: pino({ level: 'silent' }),
    env: { GRPC_PORT: '0', HTTP_PORT: '0', FAKE_SPEECH_SCRIPT: scriptFile },
  });
  const { addr, httpPort } = await node.start();
  let stopped = false;
  return {
    addr,
    httpUrl: `http://127.0.0.1:${httpPort}`,
    /** Sends what the node's event queue still holds to the core. */
    flush: (): Promise<void> => node.outbox.stop(),
    feed: (id: string): Promise<MeetingEvent[]> => meetingFeed(core.db, id),
    async meetingRow(id: string): Promise<Record<string, any>> {
      return (await core.db.query('select * from meetings where id = $1', [id])).rows[0];
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await node.stop();
      await httpCore.close();
      await core.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
