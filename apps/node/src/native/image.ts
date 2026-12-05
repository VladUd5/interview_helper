import { inflate } from 'node:zlib';
import { promisify } from 'node:util';
import { EngineError, type ImageIn } from '../engine/engine.js';

export const SESSION_IMAGE_BYTES = 5 * 1024 * 1024;
const inflateImage = promisify(inflate);
let validations = 0;
const MAX_VALIDATIONS = 2;
const MAX_SIDE = 4096;
const MAX_PIXELS = 8_000_000;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const invalid = () => new EngineError('bad_request');
function dimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) throw invalid();
}
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
async function png(data: Buffer): Promise<void> {
  if (!data.subarray(0, 8).equals(PNG_MAGIC)) throw invalid();
  let offset = 8; let width = 0; let height = 0; let channels = 0;
  let palette = false; let indexed = false; let sawData = false; let endedData = false; let ended = false;
  const compressed: Buffer[] = [];
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    if (length > data.length - offset - 12) throw invalid();
    const type = data.toString('ascii', offset + 4, offset + 8);
    const chunk = data.subarray(offset + 8, offset + 8 + length);
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) throw invalid();
    if (!width && type !== 'IHDR') throw invalid();
    if (type === 'IHDR') {
      if (width || length !== 13) throw invalid();
      width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4); dimensions(width, height);
      // Screenshots use 8-bit non-interlaced PNG. Reject unsupported encodings before decompression.
      if (chunk[8] !== 8 || chunk[10] !== 0 || chunk[11] !== 0 || chunk[12] !== 0) throw invalid();
      channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[chunk[9]!] ?? 0;
      if (!channels) throw invalid(); indexed = chunk[9] === 3;
    } else if (type === 'PLTE') {
      if (sawData || length < 3 || length > 768 || length % 3) throw invalid();
      palette = true;
    } else if (type === 'IDAT') {
      if (endedData || (indexed && !palette)) throw invalid();
      sawData = true; compressed.push(chunk);
    } else if (type === 'IEND') {
      if (length !== 0 || !sawData) throw invalid();
      ended = true; offset += 12; break;
    } else {
      if (sawData) endedData = true;
      // Unknown critical chunks (including animation controls) are not part of this image contract.
      if (!/^[a-z][A-Za-z]{3}$/.test(type)) throw invalid();
      if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw invalid();
    }
    offset += length + 12;
  }
  if (!ended || offset !== data.length) throw invalid();
  const rowBytes = width * channels + 1;
  const expected = rowBytes * height;
  let decoded: Buffer;
  try { decoded = await inflateImage(Buffer.concat(compressed), { maxOutputLength: expected + 1 }); }
  catch { throw invalid(); }
  if (decoded.length !== expected) throw invalid();
  for (let row = 0; row < height; row++) if (decoded[row * rowBytes]! > 4) throw invalid();
}
function jpeg(data: Buffer): void {
  if (data[0] !== 0xff || data[1] !== 0xd8) throw invalid();
  let offset = 2; let frame = false; let scan = false; let ended = false;
  while (offset < data.length) {
    if (data[offset++] !== 0xff) throw invalid();
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === 0xd9) { ended = true; break; }
    if (marker === undefined || marker === 0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) throw invalid();
    if (offset + 2 > data.length) throw invalid();
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) throw invalid();
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || length < 11 || data[offset + 2] !== 8) throw invalid();
      dimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3));
      const components = data[offset + 7]!;
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) throw invalid();
      frame = true;
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) throw invalid();
    offset += length;
    if (marker === 0xda) {
      if (!frame) throw invalid(); scan = true;
      // Entropy-coded bytes, escaped FF00 and restart markers, then the next real segment.
      for (;;) {
        if (offset >= data.length) throw invalid();
        if (data[offset] !== 0xff) { offset++; continue; }
        const next = data[offset + 1];
        if (next === 0 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) { offset += 2; continue; }
        if (next === 0xff) { offset++; continue; }
        break;
      }
    }
  }
  if (!frame || !scan || !ended || offset !== data.length) throw invalid();
}

/** Bytes are owned only by this request; no URLs, file keys, disk writes, or event payloads. */
export async function sessionImage(mime: unknown, bytes: unknown): Promise<ImageIn> {
  if ((mime !== 'image/png' && mime !== 'image/jpeg') || !Buffer.isBuffer(bytes)
    || bytes.length < 16 || bytes.length > SESSION_IMAGE_BYTES) throw invalid();
  if (validations >= MAX_VALIDATIONS) throw new EngineError('limit');
  validations++;
  try {
    if (mime === 'image/png') await png(bytes); else jpeg(bytes);
    return { mime, data: bytes };
  } finally { validations--; }
}
