import { writeFileSync } from 'node:fs';

/** Writes a PCM WAV file (header plus silence of the given number of data bytes). */
export function writeWav(path: string, o: { rate: number; channels: number; bits: number; dataBytes: number }): void {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + o.dataBytes, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(o.channels, 22);
  h.writeUInt32LE(o.rate, 24); h.writeUInt32LE((o.rate * o.channels * o.bits) / 8, 28);
  h.writeUInt16LE((o.channels * o.bits) / 8, 32); h.writeUInt16LE(o.bits, 34);
  h.write('data', 36); h.writeUInt32LE(o.dataBytes, 40);
  writeFileSync(path, Buffer.concat([h, Buffer.alloc(o.dataBytes)]));
}
