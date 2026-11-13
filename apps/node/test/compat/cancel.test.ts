import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { createVerifier, type Verifier } from '../../src/compat/auth.js';
import { buildHandlers } from '../../src/compat/handlers/index.js';
import { loadConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { MeetingEngine } from '../../src/engine/engine.js';
import pino from 'pino';
import { audioStream, call, startNode } from '../harness.js';

const have = bundleAvailable();

describe.skipIf(!have)('cancel during token verification', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  let engine: MeetingEngine;
  let gate: Promise<void> = Promise.resolve();
  let openGate: () => void = () => {};
  const seen = { call: Promise.resolve(), cancelled: Promise.resolve() };
  let sawCall: () => void = () => {};
  let sawCancel: () => void = () => {};

  /** From now on the next verification waits for openGate(); resolves of seen.* tell what the server noticed. */
  const closeGate = () => {
    gate = new Promise((r) => { openGate = r; });
    seen.call = new Promise((r) => { sawCall = r; });
    seen.cancelled = new Promise((r) => { sawCancel = r; });
  };

  beforeAll(async () => {
    const core = new MemoryCore();
    const config = loadConfig({});
    const real: Verifier = createVerifier(core);
    const verifier: Verifier = { ...real, verify: async (t) => { await gate; return real.verify(t); } };
    engine = new MeetingEngine({ core, config: config.engine, log: pino({ level: 'silent' }) });
    const handlers = buildHandlers(core, config, verifier, engine);
    const watch = (h: any) => (call: any, cb: any) => {
      sawCall();
      call.on('cancelled', () => sawCancel());
      h(call, cb);
    };
    handlers.sendManualMessage = watch(handlers.sendManualMessage);
    handlers.streamAudio = watch(handlers.streamAudio);
    node = await startNode({ core, config, verifier, engine, handlers });
  });
  afterAll(async () => { await node.stop(); });

  it('SendManualMessage: отмена до конца проверки токена не запускает ответ', async () => {
    const { client } = await node.login('user@mail.ru');
    const id = (await call(client, 'createSession', { title: 'x', autoDetectionEnabled: true, resumeSessionId: '' })).id;
    const ask = vi.spyOn(engine, 'ask');
    closeGate();
    const s = client.sendManualMessage({ sessionId: id, text: '', ragEnabled: false });
    s.on('error', () => {});
    await seen.call;
    s.cancel();
    await seen.cancelled;
    openGate();
    await new Promise((r) => setTimeout(r, 50));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  it('StreamAudio: отмена до конца проверки токена не оставляет дорожку', async () => {
    const { client } = await node.login('audio@mail.ru');
    const id = (await call(client, 'createSession', { title: 'x', autoDetectionEnabled: true, resumeSessionId: '' })).id;
    const attach = vi.spyOn(engine, 'attachLane');
    closeGate();
    const s = audioStream(client, { sessionId: id, speaker: 'user', data: Buffer.alloc(320) });
    s.on('error', () => {});
    await seen.call;
    s.cancel();
    await seen.cancelled;
    openGate();
    await new Promise((r) => setTimeout(r, 50));
    expect(attach).not.toHaveBeenCalled();
    attach.mockRestore();
  });
});
