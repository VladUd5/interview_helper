import { inflateRawSync } from 'node:zlib';
import { CoreError } from '@ia/shared';

export const SUPPORTED_DOCUMENT_FORMATS = ['txt', 'md', 'pdf', 'docx'] as const;
export type DocumentFormat = (typeof SUPPORTED_DOCUMENT_FORMATS)[number];

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_MAX_COMMENT_LEN = 65_535;

export const MAX_DOCX_ENTRIES = 512;
export const MAX_DOCX_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const DOCX_MAIN_XML_PATH = 'word/document.xml';

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findZipEocd(bytes: Buffer): number {
  const minOffset = Math.max(0, bytes.length - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT_LEN);
  for (let offset = bytes.length - ZIP_EOCD_MIN_SIZE; offset >= minOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== ZIP_EOCD_SIG) continue;
    const commentLen = bytes.readUInt16LE(offset + 20);
    if (offset + ZIP_EOCD_MIN_SIZE + commentLen === bytes.length) {
      return offset;
    }
  }
  return -1;
}

function findDocxXmlEntry(bytes: Buffer): ZipCentralEntry {
  if (bytes.length < ZIP_EOCD_MIN_SIZE || bytes.readUInt32LE(0) !== ZIP_LOCAL_HEADER_SIG) {
    throw new CoreError('invalid', 'Файл не является корректным DOCX-документом');
  }
  const eocdOffset = findZipEocd(bytes);
  if (eocdOffset < 0) {
    throw new CoreError('invalid', 'Повреждённый архив DOCX');
  }

  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_DOCX_ENTRIES) {
    throw new CoreError('invalid', 'Файл DOCX содержит недопустимое число элементов');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new CoreError('invalid', 'Повреждённая структура архива DOCX');
  }

  let pos = cdOffset;
  let totalUncompressed = 0;
  let documentEntry: ZipCentralEntry | null = null;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || bytes.readUInt32LE(pos) !== ZIP_CENTRAL_DIR_SIG) {
      throw new CoreError('invalid', 'Повреждённая структура архива DOCX');
    }
    const compressionMethod = bytes.readUInt16LE(pos + 10);
    const compressedSize = bytes.readUInt32LE(pos + 20);
    const uncompressedSize = bytes.readUInt32LE(pos + 24);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localHeaderOffset = bytes.readUInt32LE(pos + 42);

    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new CoreError('invalid', 'Повреждённая структура архива DOCX');
    }

    totalUncompressed += uncompressedSize;
    if (uncompressedSize > MAX_DOCX_UNCOMPRESSED_BYTES || totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new CoreError('invalid', 'Файл DOCX превышает допустимый распакованный размер (4 МБ)');
    }

    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name.startsWith('/') || name.includes('\\') || name.includes('\0') || name.split('/').includes('..')) {
      throw new CoreError('invalid', 'Файл DOCX содержит недопустимый путь внутри архива');
    }
    if (name === DOCX_MAIN_XML_PATH) {
      if (documentEntry) {
        throw new CoreError('invalid', 'Файл DOCX содержит дублирующуюся запись word/document.xml');
      }
      documentEntry = {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      };
    }

    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (!documentEntry) {
    throw new CoreError('invalid', 'Файл DOCX не содержит текстового содержимого (word/document.xml)');
  }
  return documentEntry;
}

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (
          !Number.isInteger(codePoint)
          || codePoint <= 0
          || codePoint > 0x10ffff
          || (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return '';
        }
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return match;
        }
      }
    }
  });
}

function extractXmlText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<w:(?:br|cr)\b[^>]*\/?>/g, '\n')
    .replace(/<w:tab\b[^>]*\/?>/g, '\t')
    .replace(/<\/w:tc>/g, ' ')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeXmlEntities(withBreaks);
  return decoded
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Safely extracts plain text from a DOCX buffer using built-in node:zlib,
 * enforcing strict entry-count and uncompressed-size limits against ZIP bombs.
 */
export function extractDocxText(bytes: Buffer): string {
  const entry = findDocxXmlEntry(bytes);
  const localOffset = entry.localHeaderOffset;
  if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== ZIP_LOCAL_HEADER_SIG) {
    throw new CoreError('invalid', 'Повреждённая запись в архиве DOCX');
  }
  const localNameLen = bytes.readUInt16LE(localOffset + 26);
  const localExtraLen = bytes.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new CoreError('invalid', 'Повреждённые сжатые данные в файле DOCX');
  }

  const compressed = bytes.subarray(dataStart, dataEnd);
  let xmlBytes: Buffer;
  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new CoreError('invalid', 'Повреждённые данные в файле DOCX');
    }
    if (compressed.length > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new CoreError('invalid', 'Файл DOCX превышает допустимый распакованный размер (4 МБ)');
    }
    xmlBytes = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      xmlBytes = inflateRawSync(compressed, { maxOutputLength: MAX_DOCX_UNCOMPRESSED_BYTES });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new CoreError('invalid', 'Файл DOCX превышает допустимый распакованный размер (4 МБ)');
      }
      throw new CoreError('invalid', 'Не удалось распаковать файл DOCX');
    }
  } else {
    throw new CoreError('invalid', 'Неподдерживаемый метод сжатия в файле DOCX');
  }

  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(xmlBytes);
  } catch {
    throw new CoreError('invalid', 'Некорректная кодировка внутри файла DOCX');
  }

  return extractXmlText(xml);
}

/**
 * Validates raw uploaded document bytes against the declared format before persisting.
 */
export function validateDocumentContent(format: DocumentFormat, bytes: Buffer): void {
  if (bytes.length === 0) {
    throw new CoreError('invalid', 'Файл пуст');
  }
  if (format === 'pdf') {
    if (bytes.length < PDF_MAGIC.length || !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new CoreError('invalid', 'Файл не является корректным PDF-документом');
    }
    return;
  }
  if (format === 'docx') {
    // Validates ZIP magic bytes, entry count, uncompressed limits, and word/document.xml extraction.
    extractDocxText(bytes);
    return;
  }
  // txt / md: reject binary garbage (NUL bytes) and invalid UTF-8.
  if (bytes.includes(0)) {
    throw new CoreError('invalid', 'Текстовый файл содержит недопустимые бинарные данные');
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CoreError('invalid', 'Текстовый файл должен быть в кодировке UTF-8');
  }
}
