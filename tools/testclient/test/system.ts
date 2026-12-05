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
export async function startSystem(o: { script?: FakeUtterance[]; email?: string; emails?: string[]; code?: string } = {}) {
  const email = o.email ?? 'user@mail.ru';
  const core = await startCoreApp({ listen: true, code: o.code ?? '000000' });
  await Promise.all([...new Set([email, ...(o.emails ?? [])])].map((allowedEmail) => core.allow(allowedEmail)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-system-'));
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  let scripts = 0;
  const startNode = async (script: FakeUtterance[] | undefined, grpcPort: number) => {
    const scriptFile = path.join(dir, `script${scripts++}.json`);
    fs.writeFileSync(scriptFile, JSON.stringify(script ?? []));
    const node = buildNode({
      core: httpCore, log: pino({ level: 'silent' }),
      env: { GRPC_PORT: String(grpcPort), HTTP_PORT: '0', FAKE_SPEECH_SCRIPT: scriptFile },
    });
    return { node, ...(await node.start()) };
  };
  let { node, addr, grpcPort, httpPort } = await startNode(o.script, 0);
  let stopped = false;
  return {
    get addr() { return addr; },
    get httpUrl() { return `http://127.0.0.1:${httpPort}`; },
    /** Sends what the node's event queue still holds to the core. */
    flush: (): Promise<void> => node.outbox.stop(),
    feed: (id: string): Promise<MeetingEvent[]> => meetingFeed(core.db, id),
    async activeMeetingIds(): Promise<string[]> {
      const result = await core.db.query("select id from meetings where state = 'active'");
      return result.rows.map((row: { id: string }) => row.id);
    },
    async meetingRow(id: string): Promise<Record<string, any>> {
      return (await core.db.query('select * from meetings where id = $1', [id])).rows[0];
    },
    /** Stops the node and starts a new one on the same address with the same core (a node restart). */
    async restartNode(r: { script?: FakeUtterance[] } = {}): Promise<void> {
      await node.stop();
      ({ node, addr, grpcPort, httpPort } = await startNode(r.script, grpcPort));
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
