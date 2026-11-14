import { readFileSync } from 'node:fs';

/** PCM data of a WAV file; only 16 kHz, mono, 16-bit is accepted, anything else is an Error naming the parameter. */
export function readWavPcm(path: string): Buffer {
  const b = readFileSync(path);
  if (b.length < 12 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  for (let at = 12; at + 8 <= b.length;) {
    const id = b.toString('ascii', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ') {
      fmt = { format: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data chunk before the format chunk');
      if (fmt.format !== 1) throw new Error(`WAV format must be PCM, got ${fmt.format}`);
      if (fmt.rate !== 16000) throw new Error(`WAV sample rate must be 16000, got ${fmt.rate}`);
      if (fmt.channels !== 1) throw new Error(`WAV channels must be 1, got ${fmt.channels}`);
      if (fmt.bits !== 16) throw new Error(`WAV bits per sample must be 16, got ${fmt.bits}`);
      return b.subarray(body, Math.min(body + size, b.length));
    }
    at = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}
