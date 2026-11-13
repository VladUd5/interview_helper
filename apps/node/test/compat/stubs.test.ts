import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { connect } from '@ia/testclient/raw';
import { audioStream, call, chunk, startNode } from '../harness.js';

const have = bundleAvailable();
if (!have) console.warn('GHOSTGPT_MAIN_JS bundle not found: stub tests are skipped');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!have)('grpc stubs', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  let conn: ReturnType<typeof connect>;
  let client: any;
  beforeAll(async () => {
    node = await startNode();
    conn = connect(node.addr, { token: (await node.login()).token });
    client = conn.client;
  });
  afterAll(async () => {
    conn.close();
    await node.stop();
  });

  it('заглушки отвечают без ошибок', async () => {
    expect(await call(client, 'getTrackerStages', {})).toEqual({ stages: [] });
    expect(await call(client, 'listSessions', { limit: 10, offset: 0 })).toEqual({ sessions: [], total: 0 });
    expect((await call(client, 'executeCode', { language: 'python', files: [], stdin: '' })).error).toBe('В этой версии недоступно');
  });
  it('остальные заглушки по таблице', async () => {
    expect(await call(client, 'setAiCheckboxesEnabled', { enabled: true })).toEqual({ success: true, aiCheckboxesEnabled: false });
    expect(await call(client, 'analyzeTrackerProgress', {})).toEqual({ matchedQuestionIds: [] });
    expect(await call(client, 'getSessionProgress', {})).toEqual({ questions: [] });
    expect(await call(client, 'markTrackerQuestion', {})).toEqual({});
    expect(await call(client, 'getClientPortrait', {})).toEqual({ content: '', sourceMessageCount: 0 });
    expect(await call(client, 'analyzeClientPortrait', {})).toEqual({ content: '', sourceMessageCount: 0 });
    expect((await call(client, 'executeCode', { language: 'python', files: [], stdin: '' })).status).toBe('error');
  });
  it('UploadFile отказывает кодом 12 без двоеточий в тексте', async () => {
    const e = await call(client, 'uploadFile', { fileName: 'a', fileData: Buffer.alloc(1) }).catch((x) => x);
    expect(e.code).toBe(12);
    expect(e.details).toBe('В этой версии недоступно');
  });
  it('SynthesizeText отказывает кодом 12', async () => {
    const e = await new Promise<any>((resolve) => {
      const s = client.synthesizeText({ sessionId: 's', text: 't', audioFormat: 0, voice: '', useSsml: false });
      s.on('data', () => {});
      s.on('error', resolve);
      s.on('end', () => resolve(null));
    });
    expect(e.code).toBe(12);
    expect(e.details).toBe('В этой версии недоступно');
  });
  it('необъявленный метод отвечает «не реализовано»', async () => {
    const e = await call(client, 'getSession', { sessionId: 'x' }).catch((x) => x);
    expect(e.code).toBe(12);
  });
  it.skipIf(!process.env.SLOW)('поток звука и одиночные вызовы переживают 25 с молчания', async () => {
    const { client: c, userId } = await node.login('slow@mail.ru');
    const sessionId = (await call(c, 'createSession', { title: 'k', autoDetectionEnabled: true, resumeSessionId: '' })).id;
    expect(userId).toBeTruthy();
    const s = audioStream(c, { sessionId, speaker: 'user', format: 'pcm', data: Buffer.alloc(320) });
    let ended: unknown = 'open';
    s.on('data', () => {});
    s.on('error', (e: unknown) => { ended = e; });
    s.on('end', () => { ended = null; });
    await sleep(25_000);
    expect(ended).toBe('open');
    const written = await new Promise<Error | null | undefined>((resolve) =>
      s.write(chunk({ sessionId, data: Buffer.alloc(320) }), (e?: Error | null) => resolve(e)));
    expect(written ?? null).toBeNull();
    await sleep(200);
    expect(ended).toBe('open');
    expect(await call(c, 'getTrackerStages', {})).toEqual({ stages: [] });
    s.cancel();
  }, 60_000);
});
