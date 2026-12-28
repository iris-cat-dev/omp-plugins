import { crc32 as zlibCrc32, inflateRawSync } from 'node:zlib';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;

const MAX_EOCD_COMMENT = 65535;
const EOCD_MIN_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_MIN_SIZE = 56;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const FLAG_UTF8_FILENAME = 0x0800;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const METHOD_AES_ENCRYPTED = 99;

const EXTRA_ZIP64 = 0x0001;
const EXTRA_INFOZIP_UNICODE_PATH = 0x7075;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

export const ZIP_DEFAULT_MAX_ENTRIES = 512;
export const ZIP_DEFAULT_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
export const ZIP_DEFAULT_MAX_TOTAL_BYTES = 96 * 1024 * 1024;
export const ZIP_DEFAULT_MAX_COMPRESSION_RATIO = 200;
export const ZIP_RATIO_CHECK_MIN_BYTES = 1024 * 1024;

export class ZipArchiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipArchiveError';
    this.code = code;
  }
}

function readUInt64Safe(buffer, offset, fieldName) {
  if (offset < 0 || offset + 8 > buffer.length) {
    throw new ZipArchiveError('CORRUPT_ZIP', '压缩包结构损坏，无法读取 ZIP64 字段。');
  }
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipArchiveError('ZIP_BOMB', `压缩包字段 ${fieldName} 超出安全范围。`);
  }
  return Number(value);
}

function parseExtraFields(extraBuffer) {
  const fields = new Map();
  let cursor = 0;
  while (cursor + 4 <= extraBuffer.length) {
    const headerId = extraBuffer.readUInt16LE(cursor);
    const dataSize = extraBuffer.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > extraBuffer.length) break;
    if (!fields.has(headerId)) {
      fields.set(headerId, extraBuffer.subarray(dataStart, dataEnd));
    }
    cursor = dataEnd;
  }
  return fields;
}

function tryDecodeText(bytes, encoding, fatal) {
  try {
    return new TextDecoder(encoding, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeEntryName(rawNameBytes, flags, extraFields) {
  const unicodeExtra = extraFields.get(EXTRA_INFOZIP_UNICODE_PATH);
  if (unicodeExtra && unicodeExtra.length >= 5 && unicodeExtra[0] === 1) {
    const expectedCrc = unicodeExtra.readUInt32LE(1);
    const actualCrc = zlibCrc32(rawNameBytes) >>> 0;
    if (actualCrc === expectedCrc) {
      const decoded = tryDecodeText(unicodeExtra.subarray(5), 'utf-8', true);
      if (decoded !== null) return decoded;
    }
  }

  if ((flags & FLAG_UTF8_FILENAME) !== 0) {
    const decoded = tryDecodeText(rawNameBytes, 'utf-8', true);
    if (decoded !== null) return decoded;
  }

  const strictUtf8 = tryDecodeText(rawNameBytes, 'utf-8', true);
  if (strictUtf8 !== null) return strictUtf8;

  const strictGb18030 = tryDecodeText(rawNameBytes, 'gb18030', true);
  if (strictGb18030 !== null) return strictGb18030;

  return new TextDecoder('windows-1252', { fatal: false }).decode(rawNameBytes);
}

function normalizeEntryPath(rawName, isDirectoryHint) {
  if (!rawName || rawName.length === 0) {
    throw new ZipArchiveError('UNSAFE_PATH', '压缩包包含空文件名条目，已拒绝解析。');
  }
  if (CONTROL_CHAR_PATTERN.test(rawName)) {
    throw new ZipArchiveError('UNSAFE_PATH', '压缩包路径包含控制字符或空字符，已拒绝解析。');
  }
  if (rawName.includes(':')) {
    throw new ZipArchiveError('UNSAFE_PATH', '压缩包路径包含盘符或备用数据流（:），已拒绝解析。');
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\')) {
    throw new ZipArchiveError('UNSAFE_PATH', '压缩包包含绝对路径或 UNC 路径，已拒绝解析。');
  }

  const trailingSlash = rawName.endsWith('/') || rawName.endsWith('\\');
  const trimmed = trailingSlash ? rawName.slice(0, -1) : rawName;
  if (!trimmed) {
    throw new ZipArchiveError('UNSAFE_PATH', '压缩包包含非法根目录路径，已拒绝解析。');
  }

  const unified = trimmed.replaceAll('\\', '/');
  const segments = unified.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new ZipArchiveError('UNSAFE_PATH', '压缩包包含不安全的相对路径（. 或 ..），已拒绝解析。');
    }
  }

  const normalizedPath = segments.join('/');
  const basename = segments[segments.length - 1];
  const isDirectory = trailingSlash || isDirectoryHint;
  const foldKey = normalizedPath.normalize('NFC').toLowerCase();

  return { normalizedPath, basename, isDirectory, foldKey };
}

function findEocd(buffer) {
  if (buffer.length < EOCD_MIN_SIZE) {
    throw new ZipArchiveError('CORRUPT_ZIP', '压缩包长度不足，不是有效的 ZIP 文件。');
  }
  const minOffset = Math.max(0, buffer.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT);
  for (let offset = buffer.length - EOCD_MIN_SIZE; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIG) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_SIZE + commentLength === buffer.length) {
      return offset;
    }
  }
  throw new ZipArchiveError('CORRUPT_ZIP', '未找到有效的 ZIP 目录结束标记，文件可能已损坏。');
}

function readDirectoryMetadata(buffer) {
  const eocdOffset = findEocd(buffer);
  let diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  let cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  let entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdSize = buffer.readUInt32LE(eocdOffset + 12);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  let cdLimit = eocdOffset;

  const needsZip64 =
    diskNumber === 0xffff ||
    cdDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff;

  const hasZip64Locator =
    eocdOffset >= ZIP64_LOCATOR_SIZE &&
    buffer.readUInt32LE(eocdOffset - ZIP64_LOCATOR_SIZE) === ZIP64_EOCD_LOCATOR_SIG;

  if (needsZip64 || hasZip64Locator) {
    if (!hasZip64Locator) {
      throw new ZipArchiveError('CORRUPT_ZIP', '缺少 ZIP64 目录定位记录，无法解析压缩包。');
    }
    const locatorOffset = eocdOffset - ZIP64_LOCATOR_SIZE;
    const zip64Disk = buffer.readUInt32LE(locatorOffset + 4);
    const zip64EocdOffset = readUInt64Safe(buffer, locatorOffset + 8, 'zip64EocdOffset');
    const totalDisks = buffer.readUInt32LE(locatorOffset + 16);
    if (zip64Disk !== 0 || (totalDisks !== 0 && totalDisks !== 1)) {
      throw new ZipArchiveError('UNSUPPORTED_ZIP', '不支持分卷压缩包，请分享单个完整 ZIP 文件。');
    }
    if (
      zip64EocdOffset + ZIP64_EOCD_MIN_SIZE > locatorOffset ||
      buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIG
    ) {
      throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP64 目录记录损坏或越界。');
    }
    const recordSize = readUInt64Safe(buffer, zip64EocdOffset + 4, 'zip64RecordSize');
    if (recordSize < 44 || zip64EocdOffset + 12 + recordSize > locatorOffset) {
      throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP64 目录记录长度无效。');
    }
    diskNumber = buffer.readUInt32LE(zip64EocdOffset + 16);
    cdDisk = buffer.readUInt32LE(zip64EocdOffset + 20);
    entriesOnDisk = readUInt64Safe(buffer, zip64EocdOffset + 24, 'zip64EntriesOnDisk');
    totalEntries = readUInt64Safe(buffer, zip64EocdOffset + 32, 'zip64TotalEntries');
    cdSize = readUInt64Safe(buffer, zip64EocdOffset + 40, 'zip64CdSize');
    cdOffset = readUInt64Safe(buffer, zip64EocdOffset + 48, 'zip64CdOffset');
    cdLimit = zip64EocdOffset;
  }

  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipArchiveError('UNSUPPORTED_ZIP', '不支持分卷压缩包，请分享单个完整 ZIP 文件。');
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > cdLimit) {
    throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP 中央目录偏移或长度越界。');
  }

  return { totalEntries, cdSize, cdOffset };
}

function checkCompressionRatio(compressedSize, uncompressedSize, maxCompressionRatio) {
  if (uncompressedSize <= ZIP_RATIO_CHECK_MIN_BYTES) return;
  if (compressedSize === 0 || uncompressedSize / compressedSize > maxCompressionRatio) {
    throw new ZipArchiveError('ZIP_BOMB', '检测到异常高压缩比内容，已出于安全原因中止解包。');
  }
}

export function parseZipArchive(input, options = {}) {
  const signal = options.signal;
  const maxEntries = options.maxEntries ?? ZIP_DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? ZIP_DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? ZIP_DEFAULT_MAX_TOTAL_BYTES;
  const maxCompressionRatio = options.maxCompressionRatio ?? ZIP_DEFAULT_MAX_COMPRESSION_RATIO;

  signal?.throwIfAborted();
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  const { totalEntries, cdSize, cdOffset } = readDirectoryMetadata(buffer);
  if (totalEntries > maxEntries) {
    throw new ZipArchiveError('TOO_MANY_ENTRIES', `压缩包条目数（${totalEntries}）超过安全上限（${maxEntries}）。`);
  }

  const cdEnd = cdOffset + cdSize;
  let cursor = cdOffset;
  let totalDeclaredUncompressed = 0;
  let totalExtractedBytes = 0;

  const seenPaths = new Map();
  const entries = [];

  for (let index = 0; index < totalEntries; index++) {
    signal?.throwIfAborted();
    if (cursor + 46 > cdEnd) {
      throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP 中央目录条目不完整。');
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP 中央目录签名无效。');
    }

    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const expectedCrc32 = buffer.readUInt32LE(cursor + 16);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    let diskStart = buffer.readUInt16LE(cursor + 34);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    let localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const extraStart = nameStart + fileNameLen;
    const commentStart = extraStart + extraLen;
    const nextCursor = commentStart + commentLen;
    if (nextCursor > cdEnd) {
      throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP 中央目录条目边界越界。');
    }

    const rawNameBytes = buffer.subarray(nameStart, extraStart);
    const extraBuffer = buffer.subarray(extraStart, commentStart);
    const extraFields = parseExtraFields(extraBuffer);
    cursor = nextCursor;

    const zip64Extra = extraFields.get(EXTRA_ZIP64);
    if (zip64Extra) {
      let zOffset = 0;
      if (uncompressedSize === 0xffffffff) {
        uncompressedSize = readUInt64Safe(zip64Extra, zOffset, 'entry.uncompressedSize');
        zOffset += 8;
      }
      if (compressedSize === 0xffffffff) {
        compressedSize = readUInt64Safe(zip64Extra, zOffset, 'entry.compressedSize');
        zOffset += 8;
      }
      if (localHeaderOffset === 0xffffffff) {
        localHeaderOffset = readUInt64Safe(zip64Extra, zOffset, 'entry.localHeaderOffset');
        zOffset += 8;
      }
      if (diskStart === 0xffff) {
        if (zOffset + 4 > zip64Extra.length) {
          throw new ZipArchiveError('CORRUPT_ZIP', 'ZIP64 扩展字段不完整。');
        }
        diskStart = zip64Extra.readUInt32LE(zOffset);
      }
    }

    if (diskStart !== 0) {
      throw new ZipArchiveError('UNSUPPORTED_ZIP', '不支持分卷压缩包条目。');
    }

    if (
      (flags & FLAG_ENCRYPTED) !== 0 ||
      (flags & FLAG_STRONG_ENCRYPTED) !== 0 ||
      compressionMethod === METHOD_AES_ENCRYPTED
    ) {
      throw new ZipArchiveError('ENCRYPTED_ENTRY', '压缩包包含加密文件，暂不支持自动解包。');
    }

    if (compressionMethod !== METHOD_STORED && compressionMethod !== METHOD_DEFLATE) {
      throw new ZipArchiveError('UNSUPPORTED_METHOD', `压缩包使用了不受支持的压缩算法（method ${compressionMethod}）。`);
    }

    const hostSystem = versionMadeBy >> 8;
    const isUnixLike = hostSystem === 3 || hostSystem === 19;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (isUnixLike && unixMode === 0o120000) {
      throw new ZipArchiveError('UNSAFE_PATH', '压缩包包含符号链接条目，已拒绝解析。');
    }
    const isDirectoryHint =
      uncompressedSize === 0 &&
      ((isUnixLike && unixMode === 0o040000) || (hostSystem === 0 && (externalAttr & 0x10) !== 0));

    const decodedName = decodeEntryName(rawNameBytes, flags, extraFields);
    const { normalizedPath, basename, isDirectory, foldKey } = normalizeEntryPath(decodedName, isDirectoryHint);

    if (seenPaths.has(foldKey)) {
      throw new ZipArchiveError('DUPLICATE_PATH', `压缩包内存在冲突或重复路径（${normalizedPath}），已拒绝解析。`);
    }
    seenPaths.set(foldKey, isDirectory ? 'dir' : 'file');

    if (isDirectory) {
      if (uncompressedSize !== 0 || compressedSize !== 0) {
        throw new ZipArchiveError('CORRUPT_ZIP', '压缩包目录条目包含异常数据。');
      }
      entries.push({
        path: normalizedPath,
        basename,
        isDirectory: true,
        size: 0,
        compressedSize: 0,
        crc32: expectedCrc32,
        data: Buffer.alloc(0),
      });
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new ZipArchiveError(
        'ENTRY_TOO_LARGE',
        `压缩包内文件“${basename}”解压后超过单文件上限（${Math.round(maxEntryBytes / 1024 / 1024)} MiB）。`,
      );
    }
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > maxTotalBytes) {
      throw new ZipArchiveError(
        'TOTAL_TOO_LARGE',
        `压缩包解压总大小超过安全上限（${Math.round(maxTotalBytes / 1024 / 1024)} MiB）。`,
      );
    }

    if (compressionMethod === METHOD_DEFLATE) {
      checkCompressionRatio(compressedSize, uncompressedSize, maxCompressionRatio);
    } else if (compressedSize !== uncompressedSize) {
      throw new ZipArchiveError('CORRUPT_ZIP', `压缩包内未压缩条目“${basename}”长度不一致。`);
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new ZipArchiveError('CORRUPT_ZIP', '压缩包本地文件头位置越界。');
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new ZipArchiveError('CORRUPT_ZIP', '压缩包本地文件头签名无效。');
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    if ((localFlags & FLAG_ENCRYPTED) !== 0 || (localFlags & FLAG_STRONG_ENCRYPTED) !== 0) {
      throw new ZipArchiveError('ENCRYPTED_ENTRY', '压缩包包含加密文件，暂不支持自动解包。');
    }
    if (localMethod !== compressionMethod) {
      throw new ZipArchiveError('CORRUPT_ZIP', '压缩包本地文件头与中央目录压缩方式不一致。');
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset || dataEnd > buffer.length) {
      throw new ZipArchiveError('CORRUPT_ZIP', '压缩包条目数据区越界。');
    }

    const remainingBudget = maxTotalBytes - totalExtractedBytes;
    const allowedOutput = Math.min(maxEntryBytes, remainingBudget);
    const compressedSlice = buffer.subarray(dataStart, dataEnd);

    let data;
    if (compressionMethod === METHOD_STORED) {
      if (compressedSlice.length > allowedOutput) {
        throw new ZipArchiveError('TOTAL_TOO_LARGE', '压缩包解压体积超过安全上限。');
      }
      data = Buffer.from(compressedSlice);
    } else {
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: Math.max(allowedOutput, 1) });
      } catch (error) {
        if (error && (error.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than/i.test(String(error.message)))) {
          throw new ZipArchiveError('ZIP_BOMB', '压缩包实际解压体积超出安全上限，已中止解包。');
        }
        throw new ZipArchiveError('CORRUPT_ZIP', `压缩包条目“${basename}”解压失败，文件可能已损坏。`);
      }
    }

    if (data.length !== uncompressedSize) {
      throw new ZipArchiveError('CORRUPT_ZIP', `压缩包条目“${basename}”解压后字节数与目录声明不符。`);
    }

    if (compressionMethod === METHOD_DEFLATE) {
      checkCompressionRatio(compressedSize, data.length, maxCompressionRatio);
    }

    totalExtractedBytes += data.length;
    if (totalExtractedBytes > maxTotalBytes) {
      throw new ZipArchiveError('TOTAL_TOO_LARGE', '压缩包解压总大小超过安全上限。');
    }

    const actualCrc32 = zlibCrc32(data) >>> 0;
    if (actualCrc32 !== expectedCrc32) {
      throw new ZipArchiveError('CRC_MISMATCH', `压缩包条目“${basename}”校验失败（CRC 不匹配）。`);
    }

    entries.push({
      path: normalizedPath,
      basename,
      isDirectory: false,
      size: data.length,
      compressedSize,
      crc32: actualCrc32,
      data,
    });
  }

  return { entries, totalExtractedBytes };
}
