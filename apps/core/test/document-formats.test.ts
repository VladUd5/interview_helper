import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CoreError } from '@ia/shared';
import {
  extractDocxText,
  MAX_DOCX_ENTRIES,
  MAX_DOCX_UNCOMPRESSED_BYTES,
  validateDocumentContent,
} from '../src/document-formats.js';

interface ZipFileSpec {
  name: string;
  data: Buffer;
  compress?: boolean;
  declaredUncompressedSize?: number;
  dataDescriptor?: boolean;
}

function buildZip(files: ZipFileSpec[], comment = ''): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const method = file.compress ? 8 : 0;
    const payload = file.compress ? deflateRawSync(file.data) : file.data;
    const uncompressedSize = file.declaredUncompressedSize ?? file.data.length;
    const flags = file.dataDescriptor ? 0x0008 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(file.dataDescriptor ? 0 : payload.length, 18);
    localHeader.writeUInt32LE(file.dataDescriptor ? 0 : uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);
    let descriptorLen = 0;
    if (file.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(0, 4);
      dd.writeUInt32LE(payload.length, 8);
      dd.writeUInt32LE(uncompressedSize, 12);
      localParts.push(dd);
      descriptorLen = dd.length;
    }

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length + descriptorLen;
  }

  const centralDir = Buffer.concat(centralParts);
  const commentBuf = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22 + commentBuf.length);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  commentBuf.copy(eocd, 22);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('document format validation and DOCX extraction', () => {
  it('validates txt and md files and rejects binary NUL bytes or invalid UTF-8', () => {
    expect(() => validateDocumentContent('txt', Buffer.from('Привет, мир!\nHello world', 'utf8'))).not.toThrow();
    expect(() => validateDocumentContent('md', Buffer.from('# Заголовок\n- Пункт 1', 'utf8'))).not.toThrow();
    expect(() => validateDocumentContent('txt', Buffer.from([0x41, 0x00, 0x42]))).toThrow(CoreError);
    expect(() => validateDocumentContent('md', Buffer.from([0xff, 0xfe, 0xfd]))).toThrow(CoreError);
    expect(() => validateDocumentContent('txt', Buffer.alloc(0))).toThrow(CoreError);
  });

  it('validates PDF magic bytes %PDF-', () => {
    expect(() => validateDocumentContent('pdf', Buffer.from('%PDF-1.4\n1 0 obj\n', 'ascii'))).not.toThrow();
    expect(() => validateDocumentContent('pdf', Buffer.from('not a pdf file', 'utf8'))).toThrow(CoreError);
  });

  it('extracts text from stored and deflated DOCX archives including entities and paragraphs', () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
      '<w:body>',
      '<w:p><w:r><w:t>Резюме: Backend &amp; Distributed Systems</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>Опыт &lt;5 лет&gt;</w:t><w:br/><w:t>PostgreSQL &#1080; Node.js</w:t></w:r></w:p>',
      '</w:body>',
      '</w:document>',
    ].join('');

    const deflatedDocx = buildZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>'), compress: true },
      { name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), compress: true },
    ]);
    expect(() => validateDocumentContent('docx', deflatedDocx)).not.toThrow();
    expect(extractDocxText(deflatedDocx)).toBe(
      'Резюме: Backend & Distributed Systems\nОпыт <5 лет>\nPostgreSQL и Node.js',
    );

    const storedDocx = buildZip([
      { name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), compress: false },
    ]);
    expect(extractDocxText(storedDocx)).toContain('PostgreSQL и Node.js');
  });

  it('rejects non-ZIP files and ZIP archives without word/document.xml', () => {
    expect(() => validateDocumentContent('docx', Buffer.from('plain text'))).toThrow(CoreError);
    const zipWithoutDoc = buildZip([
      { name: 'hello.txt', data: Buffer.from('hi'), compress: true },
    ]);
    expect(() => validateDocumentContent('docx', zipWithoutDoc)).toThrow(CoreError);
  });

  it('blocks ZIP bombs by entry count, declared uncompressed size, and actual inflated size', () => {
    // 1) Too many entries
    const manyFiles: ZipFileSpec[] = Array.from({ length: MAX_DOCX_ENTRIES + 1 }, (_, i) => ({
      name: `entry_${i}.txt`,
      data: Buffer.from('a'),
    }));
    expect(() => extractDocxText(buildZip(manyFiles))).toThrow(CoreError);

    // 2) Declared uncompressed size > 4 MB
    const declaredBomb = buildZip([
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:document/>'),
        compress: true,
        declaredUncompressedSize: MAX_DOCX_UNCOMPRESSED_BYTES + 1,
      },
    ]);
    expect(() => extractDocxText(declaredBomb)).toThrow(CoreError);

    // 3) Lying header: declares 100 bytes, actually inflates to > 4 MB
    const bigPayload = Buffer.alloc(MAX_DOCX_UNCOMPRESSED_BYTES + 64 * 1024, 0x41);
    const lyingBomb = buildZip([
      {
        name: 'word/document.xml',
        data: bigPayload,
        compress: true,
        declaredUncompressedSize: 100,
      },
    ]);
    expect(() => extractDocxText(lyingBomb)).toThrow(CoreError);
  });

  it('supports EOCD comments, bit-3 data descriptors, paired br/tab tags, and strips surrogate entities', () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>Line 1</w:t><w:br></w:br><w:t>A</w:t><w:tab></w:tab><w:t>B&#xD800;C</w:t></w:r></w:p></w:body></w:document>';
    const docx = buildZip(
      [{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), compress: true, dataDescriptor: true }],
      'docx-archive-comment',
    );
    expect(extractDocxText(docx)).toBe('Line 1\nA BC');
  });

  it('rejects duplicate word/document.xml, path traversal entries, and mismatched stored sizes', () => {
    const dupDocx = buildZip([
      { name: 'word/document.xml', data: Buffer.from('<w:p>First</w:p>'), compress: true },
      { name: 'word/document.xml', data: Buffer.from('<w:p>Second</w:p>'), compress: true },
    ]);
    expect(() => extractDocxText(dupDocx)).toThrow(CoreError);

    for (const badName of ['../evil.xml', '/etc/passwd', 'word\\document.xml']) {
      const traversalZip = buildZip([
        { name: badName, data: Buffer.from('x'), compress: false },
        { name: 'word/document.xml', data: Buffer.from('<w:p>Ok</w:p>'), compress: false },
      ]);
      expect(() => extractDocxText(traversalZip)).toThrow(CoreError);
    }

    const mismatchedStored = buildZip([
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:p>Ok</w:p>'),
        compress: false,
        declaredUncompressedSize: 999,
      },
    ]);
    expect(() => extractDocxText(mismatchedStored)).toThrow(CoreError);
  });
});
