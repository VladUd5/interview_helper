import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ssl: vi.fn(), insecure: vi.fn(), client: vi.fn(function () { return { close() {} }; }) }));
vi.mock('@ia/bundle-tools/loader', () => ({
  GRPC_MODULE: 'grpc', PROTO_MODULE: 'proto',
  loadBundleModule: (name: string) => name === 'grpc'
    ? { credentials: { createSsl: mocks.ssl, createInsecure: mocks.insecure } }
    : { InterviewServiceClient: mocks.client },
}));
import { connect } from '../src/raw.js';
import { TestClient } from '../src/client.js';
const dirs: string[] = [];
afterEach(() => { vi.clearAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });

it('передаёт содержимое CA в TLS credentials через TestClient', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ia-ca-')); dirs.push(dir);
  const caFile = join(dir, 'root.pem');
  writeFileSync(caFile, 'test root certificate');
  const client = new TestClient({ addr: 'localhost:443', secure: true, caFile });
  try {
    expect(mocks.ssl).toHaveBeenCalledWith(Buffer.from('test root certificate'));
    expect(mocks.insecure).not.toHaveBeenCalled();
  } finally { client.close(); }
});
it('без CA использует системные корни', () => {
  connect('localhost:443', { secure: true }).close();
  expect(mocks.ssl).toHaveBeenCalledWith(undefined);
});
it('не допускает CA без TLS', () => {
  expect(() => connect('localhost:443', { caFile: '/missing.pem' })).toThrow('caFile requires secure');
  expect(mocks.client).not.toHaveBeenCalled();
});
it('отсутствующий CA не приводит к небезопасному соединению', () => {
  expect(() => connect('localhost:443', { secure: true, caFile: '/missing.pem' })).toThrow();
  expect(mocks.client).not.toHaveBeenCalled();
});
