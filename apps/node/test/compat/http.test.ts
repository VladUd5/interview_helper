import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startNode } from '../harness.js';

describe('http', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  beforeAll(async () => { node = await startNode(); });
  afterAll(async () => { await node.stop(); });

  it('HTTP: формат звука, устройства, живость', async () => {
    const httpUrl = node.httpUrl;
    expect(await (await fetch(httpUrl + '/api/v1/audio/capabilities')).json()).toEqual({ opus: false });
    const saved = await fetch(httpUrl + '/api/v1/devices/save', { method: 'POST', body: '{}' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({});
    expect((await fetch(httpUrl + '/healthz')).status).toBe(200);
  });
  it('devices/save принимает и не-JSON тело', async () => {
    const r = await fetch(node.httpUrl + '/api/v1/devices/save', { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } });
    expect(r.status).toBe(200);
  });
});
