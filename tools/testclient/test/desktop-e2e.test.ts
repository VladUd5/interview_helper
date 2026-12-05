import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pino from 'pino';
import { expect, it } from 'vitest';
import { FIXED_CODE, SECRET, startCoreApp } from '../../../apps/core/test/helpers/app.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { FakeSpeech } from '../../../apps/node/src/providers/speech-fake.js';
import { FakeText } from '../../../apps/node/src/providers/text-fake.js';

const exec = promisify(execFile);

// Requires an isolated, patched X11 display, an isolated PulseAudio server,
// the compiled worker and local PostgreSQL. Never opens the user's desktop.
it.skipIf(process.env.NATIVE_DESKTOP_E2E !== '1')('GTK protects its window and runs a complete local meeting', async () => {
  const core = await startCoreApp({ listen: true });
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  const fixtures = await mkdtemp(join(tmpdir(), 'ia-desktop-smoke-'));
  const speechScript = join(fixtures, 'speech.json');
  await writeFile(speechScript, JSON.stringify([
    { lane: 'me', atSec: 0.1, text: 'Контроль микрофона' },
    { lane: 'them', atSec: 0.1, text: 'Контроль выхода' },
  ]));
  const node = buildNode({
    core: httpCore, log: pino({ level: 'silent' }),
    env: { GRPC_PORT: '0', HTTP_PORT: '0', FAKE_SPEECH_SCRIPT: speechScript },
  });
  try {
    const email = 'desktop-smoke@example.test';
    await core.allow(email);
    const { addr } = await node.start();
    const speech = node.providers.speech;
    const text = node.providers.text('fake');
    if (!(speech instanceof FakeSpeech) || !(text instanceof FakeText)) throw new Error('Expected local fake providers');
    text.behaviors['*'] = { firstTokenMs: 15, tokenMs: 20, text: 'Проверенный ответ' };
    const script = fileURLToPath(new URL('desktop-smoke.py', import.meta.url));
    const { stdout } = await exec('python3', ['-B', script, addr, email], {
      env: { ...process.env, IA_DESKTOP_SMOKE_CODE: FIXED_CODE }, timeout: 25_000,
    });
    expect(stdout).toContain('desktop-smoke: OK');
    expect(text.calls).toHaveLength(1);
    for (const lane of ['me', 'them'] as const) {
      expect(speech.streams(lane)).toEqual([expect.objectContaining({ closed: true })]);
      expect(speech.streams(lane)[0]!.bytes).toBeGreaterThan(0);
    }
    expect(node.engine.activeLanes()).toBe(0);
    expect(node.engine.activeMeetings()).toEqual([]);
  } finally {
    await node.stop(); await httpCore.close(); await core.stop(); await rm(fixtures, { recursive: true, force: true });
  }
}, 35_000);
