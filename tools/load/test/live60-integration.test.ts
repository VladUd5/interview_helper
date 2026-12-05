import { describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { MemoryCore } from '../../../apps/node/src/core/memory-core.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { runLive60 } from '../src/live60.js';

const endpoint = vi.hoisted(() => ({ url: '' }));
// Only replace the remote URL: real adapter, metrics, HTTP, gRPC and clients remain in use.
vi.mock('../../../apps/node/src/providers/speech-deepgram.js', async (original) => {
  const actual = await original<typeof import('../../../apps/node/src/providers/speech-deepgram.js')>();
  return { DeepgramSpeech: class extends actual.DeepgramSpeech {
    constructor(options: ConstructorParameters<typeof actual.DeepgramSpeech>[0]) {
      super({ ...options, url: endpoint.url });
    }
  } };
});

describe.skipIf(!bundleAvailable())('live60 local transport integration (not live-provider acceptance)', () => {
  it.each([false, true])('real protocol and adapter, reject handshake = %s', async (reject) => {
    const sockets = new Set<WebSocket>();
    const received = new Map<WebSocket, number>();
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_info, done) => done(!reject, reject ? 401 : undefined) });
    server.on('connection', (ws) => {
      sockets.add(ws);
      received.set(ws, 0);
      ws.on('close', () => sockets.delete(ws));
      ws.on('message', (data, binary) => {
        if (!binary) return;
        received.set(ws, received.get(ws)! + (data as Buffer).length);
        ws.send(JSON.stringify({ type: 'Results', channel: { alternatives: [{ transcript: '' }] } }));
      });
    });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    endpoint.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/listen`;
    const core = new MemoryCore();
    const credentials = [];
    for (const email of ['one@test.local', 'two@test.local']) {
      core.allow(email);
      await core.startLogin(email);
      credentials.push({ email, code: core.lastCode(email)! });
    }
    const startLogin = vi.spyOn(core, 'startLogin');
    const node = buildNode({ core, env: { GRPC_PORT: '0', HTTP_PORT: '0', SPEECH_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'local-test-only' }, log: pino({ level: 'silent' }) });
    try {
      const address = await node.start();
      const metrics = `http://127.0.0.1:${address.httpPort}/metrics`;
      const result = await runLive60({ addr: address.addr, metrics, credentials, them: Buffer.from([1, 2, 3, 4]), me: Buffer.from([4, 3, 2, 1]), seconds: 0.5, startupTimeoutMs: 5000 });
      expect(result.passed).toBe(!reject);
      expect(result.authenticatedUsers).toBe(2);
      expect(startLogin).not.toHaveBeenCalled();
      if (!reject) {
        expect(result.samples.at(-1)!.metrics.speechConnections).toMatchObject({ active: 4, opened: 4, closed: 0, failed: 0 });
        expect(received.size).toBe(4);
        for (const bytes of received.values()) expect(bytes).toBeGreaterThan(0);
      } else {
        expect(result.reasons).toContain('speech_connection_changed');
      }
      expect(node.engine.activeMeetings()).toHaveLength(0);
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 5000 });
      const final = await (await fetch(metrics)).json();
      expect(final).toMatchObject({ speechConnections: { active: 0 } });
    } finally {
      await node.stop();
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
