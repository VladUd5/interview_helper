import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { status } from '@grpc/grpc-js';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextChoice, TextModel } from '@ia/shared';
import { parseCatalog } from '../../../apps/core/src/catalog.js';
import { MemoryCore } from '../../../apps/node/src/core/memory-core.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { NativeClient, type NativeAskImage, type NativeSessionAnswer } from '../src/native.js';

// An 8-bit, noninterlaced 1×1 PNG; no device or user data.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const QUESTION = 'Что на тестовом снимке?';
const ANSWER = { short: 'Один пиксель.', detail: 'Размер синтетического изображения — 1×1.' };
const EMAIL = 'vision@example.test';
const CODE = '123456';

describe('native screenshot through the Codex CLI adapter', () => {
  let folder: string;
  let invocationLog: string;
  let core: MemoryCore;
  let node: ReturnType<typeof buildNode> | undefined;
  let client: NativeClient | undefined;
  let request: NativeAskImage;

  beforeEach(async () => {
    const catalog = parseCatalog(await readFile(new URL('../../../config/catalog.codex-local.yaml', import.meta.url), 'utf8'));
    const model = (key: string): TextModel => {
      const entry = catalog.models.find((m) => m.key === key)!;
      return { key, provider: entry.provider, model: entry.model, reasoning: entry.reasoning!, firstTokenDeadlineMs: entry.firstTokenDeadlineMs! };
    };
    const choice = (key: string): TextChoice => {
      const [first, second] = catalog.models.find((m) => m.key === key)?.fallbacks ?? [];
      if (!first || !second) throw new Error(`Missing fallback profiles for ${key}`);
      return { primary: model(key), fallbacks: [model(first), model(second)] };
    };
    // Keep text at a different effort to detect use of the wrong snapshot profile.
    const vision = choice('codex-vision-high');
    const text = choice(catalog.defaults.text);
    core = new MemoryCore({ fixedCode: CODE });
    const speech = catalog.models.find((entry) => entry.key === catalog.defaults.speech)!;
    // No audio is opened; avoid requiring a Vosk install for the contract test.
    core.snapshotOverrides = { models: { speech: { ...speech, provider: 'fake' }, text, vision, fast: model(catalog.defaults.fast) } };
    core.allow(EMAIL);

    folder = await mkdtemp(join(tmpdir(), 'replika-codex-vision-test-'));
    const executable = join(folder, 'codex-fixture.cjs');
    invocationLog = join(folder, 'invocations');
    await writeFile(executable, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const cwd = process.cwd();
fs.appendFileSync(${JSON.stringify(invocationLog)}, cwd + '\\n');
const args = process.argv.slice(2);
const option = (flag) => args[args.indexOf(flag) + 1];
assert.equal(args[0], 'exec');
assert.ok(args.includes('--json') && args.includes('--ephemeral'));
assert.ok(args.includes('model_reasoning_effort="high"'));
assert.equal(args.at(-1), '-');
const image = option('--image');
assert.equal(image, cwd + '/image-1.png');
assert.equal(createHash('sha256').update(fs.readFileSync(image)).digest('hex'), ${JSON.stringify(createHash('sha256').update(PNG).digest('hex'))});
const schema = JSON.parse(fs.readFileSync(option('--output-schema'), 'utf8'));
assert.deepEqual(schema.required, ['short', 'detail']);
assert.ok(fs.readFileSync(0, 'utf8').includes(${JSON.stringify(QUESTION)}));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(JSON.stringify(ANSWER))} } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`, { mode: 0o700 });
    node = buildNode({ core, log: pino({ level: 'silent' }),
      env: { GRPC_PORT: '0', HTTP_PORT: '0', REPLIKA_CODEX_BIN: executable, RACE_ON_DEADLINE: '0' } });
    client = new NativeClient({ addr: (await node.start()).addr });
    await client.requestLoginCode(EMAIL);
    await client.confirmLogin(EMAIL, CODE);
    const session = await client.startSession({ commandLease: (await client.getActiveMeeting()).startCommandLease,
      opId: randomUUID(), contextRevision: core.sessionContext(core.userByEmail(EMAIL).id).revision });
    request = { meetingId: session.meetingId, expectedEpoch: session.epoch, commandLease: session.commandLease,
      opId: randomUUID(), mime: 'image/png', image: PNG, text: QUESTION, previewExpiresAtUnixMs: Date.now() + 60_000 };
  });

  afterEach(async () => {
    client?.close();
    try { await node?.stop(); }
    finally { if (folder) await rm(folder, { recursive: true, force: true }); }
  });

  it('sends the selected vision profile and returns one turn with ordered sections also kept in history', async () => {
    const chunks: NativeSessionAnswer[] = [];
    await client!.askImage(request, (chunk) => chunks.push(chunk));
    const turnId = chunks[0]!.turnId;
    expect(turnId).not.toBe('');
    expect(new Set(chunks.map((chunk) => chunk.turnId))).toEqual(new Set([turnId]));
    const textChunks = chunks.filter((chunk) => chunk.textDelta);
    const shortChunks = textChunks.filter((chunk) => chunk.section === 'short');
    const detailChunks = textChunks.filter((chunk) => chunk.section === 'detail');
    expect(shortChunks.length).toBeGreaterThanOrEqual(1);
    expect(detailChunks.length).toBeGreaterThanOrEqual(2);
    expect(textChunks.map((chunk) => chunk.section)).toEqual([
      ...shortChunks.map(() => 'short'),
      ...detailChunks.map(() => 'detail'),
    ]);
    expect(shortChunks.map((chunk) => chunk.textDelta).join('')).toBe(ANSWER.short);
    expect(detailChunks.map((chunk) => chunk.textDelta).join('')).toBe(ANSWER.detail);
    const [cwd, ...otherCalls] = (await readFile(invocationLog, 'utf8')).trim().split('\n');
    expect(otherCalls).toEqual([]);
    expect(cwd).toMatch(/^\/dev\/shm\/replika-codex-/);
    await expect(stat(cwd!)).rejects.toMatchObject({ code: 'ENOENT' });

    await vi.waitFor(() => {
      const history = core.events.filter((e) => (e.type === 'request' || e.type === 'answer') && e.turnId === turnId);
      expect(history).toEqual([
        expect.objectContaining({ meetingId: request.meetingId, type: 'request', kind: 'screenshot', text: QUESTION, fileKeys: [] }),
        expect.objectContaining({ meetingId: request.meetingId, type: 'answer', model: 'codex-vision-high', outcome: 'done', sections: [
          { section: 'short', text: ANSWER.short, outcome: 'done' }, { section: 'detail', text: ANSWER.detail, outcome: 'done' },
        ] }),
      ]);
      const stored = JSON.stringify(history);
      expect(stored).not.toContain('"type":"Buffer"');
      expect(stored).not.toContain(PNG.toString('base64'));
      expect(stored).not.toContain(cwd!);
    }, { timeout: 5000 });
    expect(core.files.size).toBe(0);
  });

  it('rejects a truncated PNG before starting Codex', async () => {
    await expect(client!.askImage({ ...request, image: PNG.subarray(0, -1) }, () => {}))
      .rejects.toMatchObject({ status: status.INVALID_ARGUMENT });
    await expect(stat(invocationLog)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
