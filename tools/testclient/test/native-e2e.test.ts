import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { NativeClient } from '../src/native.js';
import { startCoreApp, FIXED_CODE, SECRET } from '../../../apps/core/test/helpers/app.js';
import { testSmtp } from '../../../apps/core/test/helpers/smtp.js';
import { createMailer } from '../../../apps/core/src/auth/mailer.js';
import type { CoreConfig } from '../../../apps/core/src/config.js';
import { listCabinetMeetings, readCabinetMeeting } from '../../../apps/core/src/cabinet-meetings.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import { EngineError } from '../../../apps/node/src/engine/engine.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { FakeSpeech } from '../../../apps/node/src/providers/speech-fake.js';
import { FakeText } from '../../../apps/node/src/providers/text-fake.js';
import { writeWav } from './wav-file.js';

async function cli(args: string[], input = ''): Promise<{ code: number | null; out: string; error: string }> {
  return new Promise((resolve, reject) => {
    const compiled = process.env.NATIVE_TESTCLIENT_COMPILED === '1';
    const child = spawn(process.execPath, [...(compiled ? [] : ['--conditions=development', '--import', 'tsx']),
      fileURLToPath(new URL(compiled ? '../dist/src/native-main.js' : '../src/native-main.ts', import.meta.url)), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', error = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
    child.stdout.on('data', (data: Buffer) => { out += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { error += data.toString(); });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, out, error }); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

it('Н3: настоящий CLI, письмо SMTP → stdin → текст по native-пути → закрытая история кабинета; отмена и cleanup', async () => {
  const smtp = await testSmtp();
  const log = pino({ level: 'silent' });
  const core = await startCoreApp({ listen: true, mailer: createMailer({ smtpUrl: smtp.url, from: 'native@example.test', production: true, log }) });
  const config: CoreConfig = core.config;
  config.devFixedCode = undefined;
  const email = 'cli-native@example.test', cancelEmail = 'cancel-native@example.test';
  await core.allow(email); await core.allow(cancelEmail);
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  const node = buildNode({ core: httpCore, log, env: { GRPC_PORT: '0', HTTP_PORT: '0', READER_GRACE_MS: '30' } });
  let client: NativeClient | undefined;
  try {
    const { addr } = await node.start();
    expect(node.providers.text('fake')).toBeInstanceOf(FakeText);
    const fake = node.providers.text('fake') as FakeText;
    fake.behaviors['*'] = { firstTokenMs: 5, tokenMs: 10, text: 'Первый второй третий' };
    const base = ['--addr', addr, '--email', email];
    const request = await cli([...base, '--request-code']);
    expect(request).toMatchObject({ code: 0, error: '', out: 'Login code requested.\n' });
    expect(smtp.messages).toHaveLength(1);
    const code = smtp.messages[0]!.code;
    expect(code).toMatch(/^\d{6}$/);
    const answer = await cli([...base, '--code-stdin', '--title', 'Native CLI e2e', '--text', 'Проверочный вопрос'], code + '\n');
    expect(answer).toMatchObject({ code: 0, error: '', out: 'Первый второй третий\n' });
    expect(answer.out + answer.error + request.out + request.error).not.toContain(code);
    expect(smtp.messages).toHaveLength(1); // confirm-only, not a hidden second RequestLoginCode
    expect(node.engine.activeMeetings()).toEqual([]);
    await node.outbox.stop();
    const { rows: [user] } = await core.db.query<{ id: string }>('select id from users where email = $1', [email]);
    // These are the same read APIs used by /cabinet/api/meetings; token never leaves the CLI.
    const list = await listCabinetMeetings(core.db, user!.id, {});
    expect(list.meetings).toHaveLength(1);
    const meeting = list.meetings[0]!;
    expect(meeting).toMatchObject({ title: 'Native CLI e2e', state: 'closed' });
    expect(meeting.endedAt).not.toBeNull();
    const detail = await readCabinetMeeting(core.db, user!.id, meeting.id);
    expect(detail?.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'request', text: 'Проверочный вопрос' }),
      expect.objectContaining({ type: 'answer', text: 'Первый второй третий', outcome: 'done' }),
      expect.objectContaining({ type: 'service', kind: 'meeting_close' }),
    ]));

    // A second real channel checks terminal failure and cancellation without replacing the meeting.
    client = new NativeClient({ addr });
    await client.requestLoginCode(cancelEmail);
    await client.confirmLogin(cancelEmail, smtp.messages[1]!.code);
    const opened = await client.openMeeting('Cancellation');
    expect(Number.isSafeInteger(opened.startedAtUnixMs)).toBe(true);
    fake.behaviors['*'] = { firstTokenMs: 5, text: 'Часть продолжение', failAfterChars: 'Часть '.length };
    const partial: string[] = [];
    await expect(client.askText(opened.meetingId, 'Обрыв модели', (delta) => partial.push(delta))).rejects.toThrow('Answer failed');
    expect(partial).toEqual(['Часть ']);

    fake.behaviors['*'] = { firstTokenMs: 5, tokenMs: 100, text: 'Часть продолжение ещё продолжение' };
    const controller = new AbortController();
    const chunks: string[] = [];
    await expect(client.askText(opened.meetingId, 'Отмена', (delta) => { chunks.push(delta); controller.abort(); }, controller.signal)).rejects.toThrow();
    expect(chunks).toEqual(['Часть ']);
    await expect.poll(() => fake.calls.filter((call) => call.req.messages.some((message) => message.parts.some((part) => part.type === 'text' && part.text.includes('Отмена')))).some((call) => call.aborted), { timeout: 5_000 }).toBe(true);
    await client.closeMeeting(opened.meetingId);
    client.close();
    await expect(client.openMeeting('must not reopen')).rejects.toThrow('Client is closed.');
    expect(node.engine.activeMeetings()).toEqual([]);
  } finally {
    client?.close();
    await node.stop(); await httpCore.close(); await core.stop(); await smtp.stop();
  }
}, 45_000);

it('Н4: WAV с двух дорожек и повторное подключение к той же встрече по реальному gRPC', async () => {
  const core = await startCoreApp({ listen: true });
  const files = await mkdtemp(join(tmpdir(), 'ia-native-audio-'));
  const httpCore = new HttpCore({ url: core.url, secret: SECRET });
  try {
    const mic = join(files, 'microphone.wav');
    const system = join(files, 'system.wav');
    const script = join(files, 'utterances.json');
    const dataBytes = 64_000;
    for (const path of [mic, system]) writeWav(path, { rate: 16000, channels: 1, bits: 16, dataBytes });
    await writeFile(script, JSON.stringify([
      { lane: 'me', atSec: 0.1, text: 'Микрофон' },
      { lane: 'them', atSec: 0.2, text: 'Система' },
    ]));
    const email = 'native-audio@example.test';
    await core.allow(email);
    const node = buildNode({
      core: httpCore, log: pino({ level: 'silent' }),
      env: { GRPC_PORT: '0', HTTP_PORT: '0', FAKE_SPEECH_SCRIPT: script },
    });
    try {
      const { addr } = await node.start();
      const speech = node.providers.speech;
      expect(speech).toBeInstanceOf(FakeSpeech);
      if (!(speech instanceof FakeSpeech)) throw new Error('Expected local fake speech');
      const openMeeting = vi.spyOn(node.engine, 'openMeeting');
      const attach = vi.spyOn(node.engine, 'attachLane')
        .mockRejectedValueOnce(new EngineError('restarting'));
      const base = ['--addr', addr, '--email', email];
      expect(await cli([...base, '--request-code'])).toMatchObject({ code: 0, error: '' });
      const result = await cli([...base, '--code-stdin', '--title', 'Native audio',
        '--text', 'Ручной вопрос', '--me', mic, '--system', system], FIXED_CODE + '\n');

      expect(result.code).toBe(1); // Recovery does not hide the failed stream.
      expect(result.error).toContain('Audio interrupted; some audio was not transmitted.');
      expect(result.error).not.toContain('Request failed');
      expect(result.out).toContain('[audio] microphone: Микрофон\n');
      expect(result.out).toContain('[audio] system: Система\n');
      expect(openMeeting).toHaveBeenCalledOnce();
      const opened = await openMeeting.mock.results[0]!.value;
      expect(attach.mock.calls.map(([args]) => [args.meetingId, args.lane])).toEqual([
        [opened.meetingId, 'me'], [opened.meetingId, 'me'], [opened.meetingId, 'them'],
      ]);
      const fakeText = node.providers.text('fake') as FakeText;
      expect(fakeText.calls).toHaveLength(1);
      expect(fakeText.calls[0]!.req.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ parts: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('Ручной вопрос') }),
        ]) }),
      ]));
      for (const lane of ['me', 'them'] as const) {
        expect(speech.streams(lane)).toEqual([expect.objectContaining({ bytes: dataBytes, closed: true })]);
      }
      expect(node.engine.activeLanes()).toBe(0);
      expect(node.engine.activeMeetings()).toEqual([]);

      // Break a live stream after the fake provider has accepted the first
      // chunk. Drive each write explicitly so the fault has no timing race.
      const resumeEmail = 'native-audio-resume@example.test';
      await core.allow(resumeEmail);
      const client = new NativeClient({ addr });
      try {
        await client.requestLoginCode(resumeEmail);
        await client.confirmLogin(resumeEmail, FIXED_CODE);
        const { meetingId } = await client.openMeeting('Live audio interruption');
        const first = client.openAudio(meetingId, 1, () => undefined);
        await first.ready;
        const provider = speech.streams('me').at(-1)!;
        const write = vi.spyOn(provider, 'write');
        const initial = Buffer.alloc(640, 0x11);
        const continuation = Buffer.alloc(640, 0x22);
        await first.write(initial);
        await expect.poll(() => provider.bytes, { timeout: 5_000 }).toBe(initial.length);
        attach.mock.lastCall![0].onEnd(new EngineError('restarting'));
        await expect(first.done).rejects.toThrow('some audio was not transmitted');
        expect(node.engine.activeLanes()).toBe(0);

        const resumed = client.openAudio(meetingId, 1, () => undefined);
        await resumed.ready;
        await resumed.write(continuation);
        await resumed.finish();
        expect(write.mock.calls).toEqual([[initial], [continuation]]);
        expect(openMeeting).toHaveBeenCalledTimes(2); // One meeting per scenario.
        expect(attach.mock.calls.slice(-2).map(([args]) => args.meetingId)).toEqual([meetingId, meetingId]);
        expect(node.engine.activeLanes()).toBe(0);
        await client.closeMeeting(meetingId);
        expect(provider.closed).toBe(true);
        expect(node.engine.activeMeetings()).toEqual([]);
      } finally {
        client.close();
      }
    } finally {
      await node.stop();
    }
  } finally {
    await httpCore.close(); await core.stop(); await rm(files, { recursive: true, force: true });
  }
}, 45_000);
