import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readWavPcm } from '../src/wav.js';
import { writeWav } from './wav-file.js';

const dir = mkdtempSync(join(tmpdir(), 'ia-wav-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const make = (name: string, o: Partial<Parameters<typeof writeWav>[1]>): string => {
  const p = join(dir, name);
  writeWav(p, { rate: 16000, channels: 1, bits: 16, dataBytes: 32000, ...o });
  return p;
};

describe('readWavPcm', () => {
  it('WAV другого формата отклоняется с названием параметра', () => {
    const wav44k = make('44k.wav', { rate: 44100 });
    const wav16kMono = make('ok.wav', {});
    expect(() => readWavPcm(wav44k)).toThrow(/sample rate/i);
    expect(readWavPcm(wav16kMono).length).toBe(32000);
  });
  it('стерео и не 16 бит названы отдельно', () => {
    expect(() => readWavPcm(make('st.wav', { channels: 2 }))).toThrow(/channels/i);
    expect(() => readWavPcm(make('8.wav', { bits: 8 }))).toThrow(/bits/i);
  });
});
