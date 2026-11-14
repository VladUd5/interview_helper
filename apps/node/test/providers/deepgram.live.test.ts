import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { DeepgramSpeech } from '../../src/providers/speech-deepgram.js';
import type { SpeechSignal } from '../../src/providers/speech.js';

const live = Boolean(process.env.DEEPGRAM_API_KEY && process.env.LIVE_WAV);
const WAV_HEADER = 44;
const CHUNK = 3200;

async function playLive(file: string): Promise<SpeechSignal[]> {
  const got: SpeechSignal[] = [];
  const p = new DeepgramSpeech({ apiKey: process.env.DEEPGRAM_API_KEY!, config: { pauseMs: 200, utteranceEndMs: 1000 }, log: pino({ level: 'silent' }) });
  const s = p.open({ lane: 'me', model: process.env.LIVE_MODEL || 'nova-3', language: 'multi', terms: [], onSignal: (x) => got.push(x) });
  const pcm = fs.readFileSync(file).subarray(WAV_HEADER);
  for (let i = 0; i < pcm.length; i += CHUNK) { s.write(pcm.subarray(i, i + CHUNK)); await new Promise((r) => setTimeout(r, 100)); }
  s.write(Buffer.alloc(64_000)); // trailing silence so the utterance can end
  await new Promise((r) => setTimeout(r, 3000));
  s.close();
  return got;
}

describe('Deepgram live', () => {
  it.skipIf(!live)('живой провайдер: запись даёт куски, паузу и конец реплики', async () => {
    const got = await playLive(process.env.LIVE_WAV!);
    expect(got.filter((s) => s.kind === 'piece').length).toBeGreaterThan(0);
    expect(got.map((s) => s.kind)).toEqual(expect.arrayContaining(['pause', 'utterance_end']));
  }, 120_000);
});
