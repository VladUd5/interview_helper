import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import { interviewService } from '../../src/compat/proto.js';
import { startNode } from '../harness.js';

const LOGIN = ['startEmailLogin', 'startEmailRegistration', 'confirmEmailLogin', 'confirmEmailRegistration'];

describe('every registered handler requires a token', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  let client: any;
  beforeAll(async () => {
    node = await startNode();
    const Ctor = grpc.makeClientConstructor(interviewService, 'Anon');
    client = new Ctor(node.addr, grpc.credentials.createInsecure());
  });
  afterAll(async () => { client.close(); await node.stop(); });

  const status = (name: string, def: any): Promise<number> => new Promise((resolve) => {
    const done = (e: any) => resolve(e ? e.code : grpc.status.OK);
    if (!def.requestStream && !def.responseStream) client[name]({}, done);
    else if (!def.requestStream) {
      const s = client[name]({});
      s.on('data', () => {}); s.on('error', done); s.on('end', () => done(null));
    } else if (!def.responseStream) {
      client[name](done).end();
    } else {
      const s = client[name]();
      s.on('data', () => {}); s.on('error', done); s.on('end', () => done(null));
      s.end();
    }
  });

  it('без токена все методы, кроме четырёх входных, отвечают кодом 16', async () => {
    const defs = Object.values(interviewService) as any[];
    const names = Object.keys(node.deps.handlers).filter((n) => !LOGIN.includes(n));
    expect(names.length).toBeGreaterThan(10);
    for (const name of LOGIN) expect(Object.keys(node.deps.handlers)).toContain(name);
    const wrong: string[] = [];
    for (const name of names) {
      const def = defs.find((d) => d.originalName === name);
      expect(def, `method ${name} is not in the protocol`).toBeDefined();
      const code = await status(name, def);
      if (code !== grpc.status.UNAUTHENTICATED) wrong.push(`${name}=${code}`);
    }
    expect(wrong).toEqual([]);
  });
});
