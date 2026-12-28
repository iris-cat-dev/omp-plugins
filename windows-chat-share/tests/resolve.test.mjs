import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 as zlibCrc32, deflateRawSync } from 'node:zlib';
import {
  PLUGIN_FILE_ATTACHMENT_CHUNK_BYTES as chunkSize,
  PluginResolvedAttachmentBundleSchema as SdkBundleSchema,
} from '@omp-desktop/plugin/server';
import { createInbox } from '../src/inbox.mjs';
import {
  loadSharp,
  detectImageFormat,
  computeVerticalSlices,
  assignDefaultSelectionBudget,
} from '../src/image-normalize.mjs';
import { parseZipArchive, ZipArchiveError } from '../src/zip.mjs';
import { neutralizeFileMentions } from '../src/wechat-archive.mjs';
import {
  PluginResolvedAttachmentBundleSchema as LocalBundleSchema,
  resolveAttachment as resolveAttachmentRpc,
} from '../src/rpc.mjs';

const BundleSchema = SdkBundleSchema ?? LocalBundleSchema;

/**
 * Exact copy of omp-sdk's extractFileMentions logic (packages/coding-agent/src/utils/file-mentions.ts)
 * used to verify @-mention neutralization.
 */
function extractOmpSdkFileMentions(text) {
  const FILE_MENTION_REGEX = /@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g;
  const LEADING_PUNCTUATION_REGEX = /^[`"'([{<]+/;
  const TRAILING_PUNCTUATION_REGEX = /[)\]}>.,;:!?"'`]+$/;
  const MENTION_BOUNDARY_REGEX = /[\s([{<"'`]/;

  const isBoundary = (index) => index === 0 || MENTION_BOUNDARY_REGEX.test(text[index - 1]);
  const sanitize = (raw) => {
    const cleaned = raw.trim().replace(LEADING_PUNCTUATION_REGEX, '').replace(TRAILING_PUNCTUATION_REGEX, '').trim();
    return cleaned.length > 0 ? cleaned : null;
  };

  const mentions = [];
  for (const match of text.matchAll(FILE_MENTION_REGEX)) {
    const index = match.index ?? 0;
    if (!isBoundary(index)) continue;
    const rawPath = match[1] ?? match[2] ?? match[3];
    if (!rawPath) continue;
    const cleaned = match[1] !== undefined || match[2] !== undefined ? rawPath.trim() : sanitize(rawPath);
    if (cleaned) mentions.push(cleaned);
  }
  return [...new Set(mentions)];
}

/**
 * Minimal ZIP / ZIP64 builder for unit tests (zero external dependencies).
 */
function buildZip(entries, options = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const rawName = Buffer.isBuffer(entry.nameBytes)
      ? entry.nameBytes
      : Buffer.from(entry.name, 'utf8');
    const flags = entry.flags ?? (Buffer.isBuffer(entry.nameBytes) ? 0 : 0x0800);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const method = entry.method ?? (data.length > 0 ? 8 : 0);
    const compressed = entry.compressedData ?? (method === 8 ? deflateRawSync(data) : data);
    const crc = entry.crc32 !== undefined ? entry.crc32 >>> 0 : zlibCrc32(data) >>> 0;
    const declaredUncompressed = entry.declaredUncompressedSize ?? data.length;
    const declaredCompressed = entry.declaredCompressedSize ?? compressed.length;
    const extra = entry.extra ?? Buffer.alloc(0);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(entry.localFlags ?? flags, 6);
    localHeader.writeUInt16LE(entry.localMethod ?? method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(declaredCompressed, 18);
    localHeader.writeUInt32LE(declaredUncompressed, 22);
    localHeader.writeUInt16LE(rawName.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localOffset = offset;
    localParts.push(localHeader, rawName, compressed);
    offset += localHeader.length + rawName.length + compressed.length;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(entry.versionMadeBy ?? 0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(declaredCompressed, 20);
    centralHeader.writeUInt32LE(declaredUncompressed, 24);
    centralHeader.writeUInt16LE(rawName.length, 28);
    centralHeader.writeUInt16LE(extra.length, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(entry.externalAttr ?? 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, rawName, extra);
  }

  const centralDir = Buffer.concat(centralParts);
  const cdOffset = offset;
  const cdSize = centralDir.length;

  if (options.zip64) {
    const zip64EocdOffset = cdOffset + cdSize;
    const zip64Eocd = Buffer.alloc(56);
    zip64Eocd.writeUInt32LE(0x06064b50, 0);
    zip64Eocd.writeBigUInt64LE(44n, 4);
    zip64Eocd.writeUInt16LE(45, 12);
    zip64Eocd.writeUInt16LE(45, 14);
    zip64Eocd.writeUInt32LE(0, 16);
    zip64Eocd.writeUInt32LE(0, 20);
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    zip64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    zip64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    locator.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);

    return Buffer.concat([...localParts, centralDir, zip64Eocd, locator, eocd]);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeUnicodeExtra(rawNameBytes, unicodeName) {
  const nameBuf = Buffer.from(unicodeName, 'utf8');
  const payload = Buffer.alloc(5 + nameBuf.length);
  payload[0] = 1;
  payload.writeUInt32LE(zlibCrc32(rawNameBytes) >>> 0, 1);
  nameBuf.copy(payload, 5);
  const field = Buffer.alloc(4 + payload.length);
  field.writeUInt16LE(0x7075, 0);
  field.writeUInt16LE(payload.length, 2);
  payload.copy(field, 4);
  return field;
}

async function createReceipt(root, fileName, zipBuffer) {
  const id = randomUUID();
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'archive.zip'), zipBuffer);
  await writeFile(path.join(dir, 'name.txt'), fileName);
  return id;
}

async function readAllChunks(inbox, id, size, signal) {
  const chunks = [];
  for (let offset = 0; offset < size; offset += chunkSize) {
    const chunk = await inbox.read({ id, offset, size }, signal);
    assert.equal(chunk.length, Math.min(chunkSize, size - offset));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function setupFixture(t, inboxOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'omp-chat-resolve-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'inbox');
  await mkdir(root, { recursive: true });
  const inbox = createInbox(directory, inboxOptions);
  const signal = new AbortController().signal;
  return { directory, root, inbox, signal };
}

test('resolves real JPEG, fixes WeChat PNG-disguised-as-JPG, includes unreferenced images, and validates against PR #2 SDK schema', async (t) => {
  const sharp = await loadSharp();
  assert.ok(sharp, 'expected sharp to be available in test environment');
  assert.ok(SdkBundleSchema, 'expected PR #2 PluginResolvedAttachmentBundleSchema to be exported from @omp-desktop/plugin/server');

  const { root, inbox, signal } = await setupFixture(t);

  const realJpeg = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 220, g: 80, b: 40 } },
  })
    .jpeg({ quality: 90 })
    .toBuffer();

  const disguisedPng = await sharp({
    create: { width: 400, height: 300, channels: 4, background: { r: 40, g: 140, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const extraWebp = await sharp({
    create: { width: 160, height: 120, channels: 4, background: { r: 60, g: 200, b: 90, alpha: 1 } },
  })
    .webp()
    .toBuffer();

  const chatTxt = [
    '张三 10:01:00',
    '先看下正常照片和微信伪装图：',
    '[图片] photo.jpg',
    '[图片] fake_png_as.jpg',
  ].join('\r\n');

  const zip = buildZip([
    { name: '工单记录.txt', data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(chatTxt, 'utf8')]) },
    { name: 'photo.jpg', data: realJpeg },
    { name: 'fake_png_as.jpg', data: disguisedPng },
    { name: 'extra/bonus.webp', data: extraWebp },
  ]);

  const id = await createReceipt(root, '工单复盘.zip', zip);
  const bundle = await inbox.resolve(id, signal);

  // Strict validation against both PR #2 SDK schema and local RPC contract output schema.
  const parsedSdk = BundleSchema.parse(bundle);
  const parsedRpc = resolveAttachmentRpc.output.parse(bundle);
  assert.equal(parsedSdk.title, '工单复盘.zip');
  assert.equal(parsedRpc.images.length, 3);

  const [img1, img2, img3] = parsedSdk.images;
  assert.equal(img1.mimeType, 'image/jpeg');
  assert.equal(img1.fileName, 'photo.jpg');
  assert.equal(img1.width, 320);
  assert.equal(img1.height, 240);
  assert.equal(img1.defaultSelected, true);

  assert.equal(img2.mimeType, 'image/png');
  assert.equal(img2.fileName, 'fake_png_as.png');
  assert.equal(img2.width, 400);
  assert.equal(img2.height, 300);

  assert.equal(img3.mimeType, 'image/webp');
  assert.equal(img3.fileName, 'bonus.webp');

  assert.match(parsedSdk.quotedText.text, /\[图片 #1\]/);
  assert.match(parsedSdk.quotedText.text, /\[图片 #2\]/);
  assert.ok(parsedSdk.warnings?.some((w) => w.level === 'info' && w.message.includes('魔数修正')));
  assert.ok(parsedSdk.warnings?.some((w) => w.level === 'info' && w.message.includes('未被聊天文本直接引用')));
  assert.equal(parsedSdk.rawFile?.id, id);
  assert.equal(parsedSdk.rawFile?.size, zip.length);

  // Verify byte-exact chunked readFile for both resolved image assets and raw ZIP.
  for (const img of parsedSdk.images) {
    const bytes = await readAllChunks(inbox, img.id, img.size, signal);
    assert.equal(detectImageFormat(bytes)?.mimeType, img.mimeType);
  }
  const rawBytes = await readAllChunks(inbox, parsedSdk.rawFile.id, parsedSdk.rawFile.size, signal);
  assert.deepEqual(rawBytes, zip);
});

test('automatically slices tall screenshots with overlap under sharp and degrades safely without sharp', async (t) => {
  const sharp = await loadSharp();
  assert.ok(sharp, 'expected sharp to be available');

  // Synthesize a 1000x4800 PNG with distinct vertical colored bands so slices are verifiable.
  const width = 1000;
  const height = 4800;
  const rawPixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const band = Math.floor(y / 1600);
    const r = band === 0 ? 230 : band === 1 ? 40 : 40;
    const g = band === 0 ? 50 : band === 1 ? 210 : 80;
    const b = band === 0 ? 50 : band === 1 ? 70 : 230;
    const rowStart = y * width * 3;
    for (let x = 0; x < width; x++) {
      rawPixels[rowStart + x * 3] = r;
      rawPixels[rowStart + x * 3 + 1] = g;
      rawPixels[rowStart + x * 3 + 2] = b;
    }
  }
  const tallPng = await sharp(rawPixels, { raw: { width, height, channels: 3 } }).png().toBuffer();

  // Also verify slice geometry calculation for 2154x5558 screenshots.
  const slices5558 = computeVerticalSlices(5558);
  assert.equal(slices5558.length, 4);
  assert.equal(slices5558[0].top, 0);
  assert.equal(slices5558[slices5558.length - 1].top + slices5558[slices5558.length - 1].height, 5558);

  const chatTxt = '客服 14:30:00\n[图片] long_chat.jpg';
  const zip = buildZip([
    { name: '长截图.txt', data: chatTxt },
    { name: 'long_chat.jpg', data: tallPng },
  ]);

  const { root, inbox, signal } = await setupFixture(t);
  const id = await createReceipt(root, '超长截图.zip', zip);
  const bundle = BundleSchema.parse(await inbox.resolve(id, signal));

  assert.equal(bundle.images.length, 3);
  assert.match(bundle.quotedText.text, /\[图片 #1-#3\]/);
  assert.ok(bundle.warnings?.some((w) => w.level === 'info' && w.message.includes('超长截图纵向切分')));
  assert.ok(bundle.warnings?.some((w) => w.level === 'info' && w.message.includes('魔数修正')));

  for (let i = 0; i < bundle.images.length; i++) {
    const asset = bundle.images[i];
    assert.equal(asset.mimeType, 'image/png');
    assert.match(asset.fileName, new RegExp(`long_chat-part${i + 1}of3\\.png$`));
    assert.match(asset.label ?? '', new RegExp(`第 ${i + 1}/3 段`));
    const bytes = await readAllChunks(inbox, asset.id, asset.size, signal);
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 1000);
    assert.ok(meta.height >= 1600 && meta.height <= 1700, `unexpected slice height: ${meta.height}`);
  }

  // Verify safe passthrough when sharp is unavailable (sharp: null).
  const fallbackFixture = await setupFixture(t, { sharp: null });
  const fallbackId = await createReceipt(fallbackFixture.root, '无sharp回退.zip', zip);
  const fallbackBundle = BundleSchema.parse(await fallbackFixture.inbox.resolve(fallbackId, fallbackFixture.signal));
  assert.equal(fallbackBundle.images.length, 1);
  assert.equal(fallbackBundle.images[0].mimeType, 'image/png');
  assert.equal(fallbackBundle.images[0].fileName, 'long_chat.png');
  assert.equal(fallbackBundle.images[0].width, 1000);
  assert.equal(fallbackBundle.images[0].height, 4800);
  const passthroughBytes = await readAllChunks(
    fallbackFixture.inbox,
    fallbackBundle.images[0].id,
    fallbackBundle.images[0].size,
    fallbackFixture.signal,
  );
  assert.deepEqual(passthroughBytes, tallPng);
});

test('reconciles nested missing images, top-level missing images, and bare [图片] lines without false positives on inline text', async (t) => {
  const sharp = await loadSharp();
  const smallPng = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 100, g: 100, b: 200, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const chatTxt = [
    '王五 09:00:00',
    '[图片] present.png',
    '王五 09:00:05',
    '[图片] missing_top.jpg',
    '王五 09:00:10',
    '[聊天记录]',
    '    赵六 08:55:00',
    '    [图片] nested_missing_1.jpg',
    '    [图片] nested_missing_2.png',
    '王五 09:01:00',
    '[图片]',
    '王五 09:01:30',
    '刚才你发的 [图片] 怎么点不开？',
    '这里写着[图片]两个字不算缺图。',
  ].join('\n');

  const zip = buildZip([
    { name: '对账测试.txt', data: chatTxt },
    { name: 'present.png', data: smallPng },
  ]);

  const { root, inbox, signal } = await setupFixture(t);
  const id = await createReceipt(root, '缺图对账.zip', zip);
  const bundle = BundleSchema.parse(await inbox.resolve(id, signal));

  assert.equal(bundle.images.length, 1);
  assert.match(bundle.quotedText.text, /\[图片 #1\]/);

  const warnings = bundle.warnings ?? [];
  const nestedWarn = warnings.find((w) => w.message.includes('嵌套 [聊天记录]'));
  const topWarn = warnings.find((w) => w.message.includes('顶层聊天图片'));
  const bareInfo = warnings.find((w) => w.message.includes('独立的 [图片] 占位行'));

  assert.ok(nestedWarn && nestedWarn.level === 'warning' && nestedWarn.message.includes('2 张'));
  assert.ok(nestedWarn.message.includes('微信桌面端合并转发不支持导出嵌套聊天记录里的图片'));
  assert.ok(topWarn && topWarn.level === 'warning' && topWarn.message.includes('1 张'));
  assert.ok(topWarn.message.includes('原图未在微信中点开加载或缓存已清理'));
  assert.ok(bareInfo && bareInfo.level === 'info' && bareInfo.message.includes('1 处'));
});

test('neutralizes @file-mention syntax against omp-sdk file-mentions parser while preserving emails', async (t) => {
  const dangerousText = [
    '@secrets.env',
    '帮我看看 @src/index.ts 和 @"C:\\Windows\\win.ini"',
    "还有 @'package.json' 以及 (@/etc/passwd)",
    '双艾特 @@.env 也要处理',
    '普通邮箱 alice@example.com 保持原样',
  ].join('\n');

  assert.equal(extractOmpSdkFileMentions(dangerousText).length, 5, 'raw text should trigger all 5 file mentions');
  const neutralized = neutralizeFileMentions(dangerousText);
  assert.deepEqual(extractOmpSdkFileMentions(neutralized), []);
  assert.ok(neutralized.includes('alice@example.com'));

  const zip = buildZip([{ name: 'chat.txt', data: dangerousText }]);
  const { root, inbox, signal } = await setupFixture(t);
  const id = await createReceipt(root, '提及测试.zip', zip);
  const bundle = BundleSchema.parse(await inbox.resolve(id, signal));

  assert.deepEqual(extractOmpSdkFileMentions(bundle.quotedText.text), []);
  assert.match(bundle.quotedText.text, /微信聊天记录开始/);
  assert.match(bundle.quotedText.text, /微信聊天记录结束/);
});

test('decodes GBK/GB18030 Chinese ZIP paths, 0x7075 Unicode Path extra, and ZIP64 archives', async (t) => {
  // GBK bytes for "聊天记录.txt": C1 C4 CC EC BC C7 C2 BC 2E 74 78 74
  const gbkTxtName = Buffer.from([0xc1, 0xc4, 0xcc, 0xec, 0xbc, 0xc7, 0xc2, 0xbc, 0x2e, 0x74, 0x78, 0x74]);
  // GBK bytes for "测试内容": B2 E2 CA D4 C4 DA C8 DD
  const gbkTxtContent = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xc4, 0xda, 0xc8, 0xdd]);

  const gbkZip = buildZip([{ nameBytes: gbkTxtName, flags: 0, data: gbkTxtContent }]);
  const parsedGbk = parseZipArchive(gbkZip);
  assert.equal(parsedGbk.entries[0].path, '聊天记录.txt');

  const { root, inbox, signal } = await setupFixture(t);
  const gbkId = await createReceipt(root, 'GBK中文.zip', gbkZip);
  const gbkBundle = BundleSchema.parse(await inbox.resolve(gbkId, signal));
  assert.match(gbkBundle.quotedText.text, /测试内容/);
  assert.equal(gbkBundle.quotedText.label, '聊天记录文本（聊天记录.txt）');

  // 0x7075 Info-ZIP Unicode Path extra takes priority when CRC32 matches raw name bytes.
  const legacyRawName = Buffer.from('legacy_name.txt', 'ascii');
  const unicodeZip = buildZip([
    {
      nameBytes: legacyRawName,
      flags: 0,
      extra: makeUnicodeExtra(legacyRawName, '中文目录/优先名称.txt'),
      data: Buffer.from('unicode-extra-ok', 'utf8'),
    },
  ]);
  const parsedUnicode = parseZipArchive(unicodeZip);
  assert.equal(parsedUnicode.entries[0].path, '中文目录/优先名称.txt');

  // ZIP64 archive parsing.
  const zip64 = buildZip([{ name: 'zip64.txt', data: Buffer.from('hello zip64', 'utf8') }], { zip64: true });
  const parsedZip64 = parseZipArchive(zip64);
  assert.equal(parsedZip64.entries[0].path, 'zip64.txt');
  assert.equal(parsedZip64.entries[0].data.toString('utf8'), 'hello zip64');
});

test('blocks Zip Slip, duplicate case-folded/NFC paths, encrypted entries, Zip Bombs, and CRC mismatches', () => {
  // Zip Slip paths.
  const badPaths = [
    '../escape.txt',
    'a/../../escape.txt',
    './dot.txt',
    'C:\\Windows\\win.ini',
    'folder/file.txt:ads',
    '/etc/passwd',
    '\\\\server\\share\\x.txt',
    'null\x00byte.txt',
    'ctrl\x07char.txt',
  ];
  for (const badPath of badPaths) {
    const zip = buildZip([{ name: badPath, data: 'x' }]);
    assert.throws(
      () => parseZipArchive(zip),
      (err) => err instanceof ZipArchiveError && err.code === 'UNSAFE_PATH',
      `expected UNSAFE_PATH for ${JSON.stringify(badPath)}`,
    );
  }

  // Case-folded duplicate path.
  const dupCaseZip = buildZip([
    { name: 'Images/Photo.png', data: 'a' },
    { name: 'images/photo.png', data: 'b' },
  ]);
  assert.throws(
    () => parseZipArchive(dupCaseZip),
    (err) => err instanceof ZipArchiveError && err.code === 'DUPLICATE_PATH',
  );

  // NFC/NFD duplicate path ("é" as U+00E9 vs e + U+0301).
  const dupNfcZip = buildZip([
    { name: 'caf\u00e9.txt', data: 'a' },
    { name: 'cafe\u0301.txt', data: 'b' },
  ]);
  assert.throws(
    () => parseZipArchive(dupNfcZip),
    (err) => err instanceof ZipArchiveError && err.code === 'DUPLICATE_PATH',
  );

  // Encrypted entry.
  const encZip = buildZip([{ name: 'secret.txt', flags: 0x0801, data: 'secret' }]);
  assert.throws(
    () => parseZipArchive(encZip),
    (err) => err instanceof ZipArchiveError && err.code === 'ENCRYPTED_ENTRY',
  );

  // Too many entries (> 512).
  const manyEntries = Array.from({ length: 513 }, (_, i) => ({ name: `f${i}.txt`, data: '1', method: 0 }));
  const tooManyZip = buildZip(manyEntries);
  assert.throws(
    () => parseZipArchive(tooManyZip),
    (err) => err instanceof ZipArchiveError && err.code === 'TOO_MANY_ENTRIES',
  );

  // Zip bomb: forged tiny declared uncompressed size but real stream expands beyond maxEntryBytes.
  const bigZeros = Buffer.alloc(2 * 1024 * 1024, 0);
  const compressedZeros = deflateRawSync(bigZeros);
  const forgedZip = buildZip([
    {
      name: 'bomb.txt',
      method: 8,
      compressedData: compressedZeros,
      declaredUncompressedSize: 16,
      declaredCompressedSize: compressedZeros.length,
      crc32: zlibCrc32(bigZeros),
    },
  ]);
  assert.throws(
    () => parseZipArchive(forgedZip, { maxEntryBytes: 512 * 1024 }),
    (err) => err instanceof ZipArchiveError && (err.code === 'ZIP_BOMB' || err.code === 'CORRUPT_ZIP'),
  );

  // Abnormal compression ratio (> 200x for > 1 MiB file).
  const ratioBombZip = buildZip([{ name: 'zeros.txt', method: 8, data: bigZeros }]);
  assert.throws(
    () => parseZipArchive(ratioBombZip),
    (err) => err instanceof ZipArchiveError && err.code === 'ZIP_BOMB',
  );

  // Bad CRC32.
  const badCrcZip = buildZip([{ name: 'corrupt.txt', data: 'hello world', crc32: 0xdeadbeef }]);
  assert.throws(
    () => parseZipArchive(badCrcZip),
    (err) => err instanceof ZipArchiveError && err.code === 'CRC_MISMATCH',
  );
});

test('enforces conservative default selection budget, chunked multi-chunk image reads, LRU/TTL expiry, and clear()', async (t) => {
  const sharp = await loadSharp();
  assert.ok(sharp);

  // Generate 15 small images to test defaultSelected <= 12 budget.
  const tinyPng = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 120, b: 240, alpha: 1 } },
  })
    .png()
    .toBuffer();

  // Generate one random-noise PNG > 256 KiB to exercise multi-chunk readFile on resolved image asset.
  const noiseW = 480;
  const noiseH = 480;
  const noiseRaw = randomBytes(noiseW * noiseH * 3);
  const largePng = await sharp(noiseRaw, { raw: { width: noiseW, height: noiseH, channels: 3 } }).png().toBuffer();
  assert.ok(largePng.length > chunkSize, `expected test image > ${chunkSize} bytes, got ${largePng.length}`);

  // Also verify 8 MiB cumulative byte budget cap (strict contiguous prefix) independently of the 12-image count cap.
  const byteBudget = assignDefaultSelectionBudget([
    { id: 'a', size: 5 * 1024 * 1024 },
    { id: 'b', size: 4 * 1024 * 1024 },
    { id: 'c', size: 2 * 1024 * 1024 },
  ]);
  assert.equal(byteBudget.defaultSelectedCount, 1);
  assert.equal(byteBudget.unselectedCount, 2);
  assert.equal(byteBudget.images[0].defaultSelected, true);
  assert.equal(byteBudget.images[1].defaultSelected, false);
  assert.equal(byteBudget.images[2].defaultSelected, false);

  const entries = [{ name: '00_large.png', data: largePng }];
  for (let i = 1; i < 15; i++) {
    entries.push({ name: `${String(i).padStart(2, '0')}_img.png`, data: tinyPng });
  }
  const zip = buildZip(entries);

  let fakeNow = 1_000_000;
  const { root, inbox, signal } = await setupFixture(t, {
    maxSessions: 2,
    sessionTtlMs: 60_000,
    now: () => fakeNow,
  });

  const id = await createReceipt(root, '批量测试.zip', zip);
  const bundle1 = BundleSchema.parse(await inbox.resolve(id, signal));
  assert.equal(bundle1.images.length, 15);
  assert.equal(bundle1.images.filter((img) => img.defaultSelected).length, 12);
  assert.equal(bundle1.images.filter((img) => !img.defaultSelected).length, 3);
  assert.ok(bundle1.warnings?.some((w) => w.level === 'warning' && w.message.includes('默认勾选前 12 张')));

  // Multi-chunk read of first (>256 KiB) resolved image asset.
  const largeAsset = bundle1.images[0];
  assert.ok(largeAsset.size > chunkSize);
  const largeBytes = await readAllChunks(inbox, largeAsset.id, largeAsset.size, signal);
  assert.equal(detectImageFormat(largeBytes)?.mimeType, 'image/png');

  // LRU eviction when exceeding maxSessions=2.
  const bundle2 = await inbox.resolve(id, signal);
  const bundle3 = await inbox.resolve(id, signal);
  await assert.rejects(
    inbox.read({ id: bundle1.images[0].id, offset: 0, size: bundle1.images[0].size }, signal),
    /已失效/,
  );
  // Session 2 and 3 remain readable.
  const okChunk = await inbox.read({ id: bundle2.images[1].id, offset: 0, size: bundle2.images[1].size }, signal);
  assert.equal(okChunk.length, bundle2.images[1].size);

  // TTL expiry.
  fakeNow += 61_000;
  await assert.rejects(
    inbox.read({ id: bundle3.images[1].id, offset: 0, size: bundle3.images[1].size }, signal),
    /已失效/,
  );

  // clear() immediately drops cached assets while keeping raw ZIP readable.
  const bundle4 = await inbox.resolve(id, signal);
  inbox.clear();
  await assert.rejects(
    inbox.read({ id: bundle4.images[1].id, offset: 0, size: bundle4.images[1].size }, signal),
    /已失效/,
  );
  const rawBytes = await readAllChunks(inbox, id, zip.length, signal);
  assert.deepEqual(rawBytes, zip);
});

function buildMinimalPngWithDimensions(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const makeChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlibCrc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  return Buffer.concat([sig, makeChunk('IHDR', ihdrData), makeChunk('IEND', Buffer.alloc(0))]);
}

test('rejects pixel bombs, truncated/forged magic-byte images, and does not misreport corrupted present files as missing', async (t) => {
  const sharp = await loadSharp();
  assert.ok(sharp, 'expected sharp to be available');

  const validPng = await sharp({
    create: { width: 80, height: 60, channels: 4, background: { r: 30, g: 180, b: 120, alpha: 1 } },
  })
    .png()
    .toBuffer();

  // 20000x20000 = 400,000,000 pixels > 100,000,000 MAX_INPUT_PIXELS, tiny compressed header.
  const pixelBombPng = buildMinimalPngWithDimensions(20000, 20000);
  // Valid PNG magic signature followed by truncated garbage.
  const truncatedFakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  // Unsupported BMP file with image extension.
  const unsupportedBmp = Buffer.from('BM\x00\x00\x00\x00', 'ascii');

  const chatTxt = [
    '测试员 11:00:00',
    '[图片] good.png',
    '[图片] bomb.png',
    '[图片] truncated.png',
    '[图片] legacy.bmp',
  ].join('\n');

  const zip = buildZip([
    { name: '安全测试.txt', data: chatTxt },
    { name: 'good.png', data: validPng },
    { name: 'bomb.png', data: pixelBombPng },
    { name: 'truncated.png', data: truncatedFakePng },
    { name: 'legacy.bmp', data: unsupportedBmp },
  ]);

  for (const mode of [{ label: 'with sharp', options: {} }, { label: 'without sharp', options: { sharp: null } }]) {
    const { root, inbox, signal } = await setupFixture(t, mode.options);
    const id = await createReceipt(root, `安全拦截-${mode.label}.zip`, zip);
    const bundle = BundleSchema.parse(await inbox.resolve(id, signal));

    assert.equal(bundle.images.length, 1, `${mode.label}: only valid image should remain`);
    assert.equal(bundle.images[0].fileName, 'good.png');
    assert.match(bundle.quotedText.text, /\[图片 #1\]/);
    const unreadableMatches = bundle.quotedText.text.match(/\[图片（无法读取）\]/g) ?? [];
    assert.equal(unreadableMatches.length, 3, `${mode.label}: all 3 invalid/oversized files should be marked unreadable`);

    const warnings = bundle.warnings ?? [];
    assert.ok(
      warnings.some((w) => w.level === 'warning' && w.message.includes('超出安全像素或 20 MiB 体积上限')),
      `${mode.label}: expected pixel-limit warning`,
    );
    assert.ok(
      warnings.some((w) => w.level === 'warning' && w.message.includes('损坏或非 PNG/JPEG/GIF/WebP')),
      `${mode.label}: expected invalid-image warning`,
    );
    assert.ok(
      !warnings.some((w) => w.message.includes('顶层聊天图片未包含在压缩包内') || w.message.includes('嵌套 [聊天记录]')),
      `${mode.label}: present but unreadable files must not be misreported as missing`,
    );
  }
});

test('blocks macOS symlinks, handles zero-byte deflate at exact budget boundary, and enforces unique image IDs in schema', () => {
  // macOS (hostSystem = 19) symlink entry must be rejected.
  const macSymlinkZip = buildZip([
    {
      name: 'link.txt',
      data: '/etc/passwd',
      versionMadeBy: (19 << 8) | 20,
      externalAttr: (0o120777 << 16) >>> 0,
    },
  ]);
  assert.throws(
    () => parseZipArchive(macSymlinkZip),
    (err) => err instanceof ZipArchiveError && err.code === 'UNSAFE_PATH',
  );

  // Zero-byte deflate entry right after budget is completely full must not throw RangeError on maxOutputLength: 0.
  const zeroDeflateZip = buildZip([
    { name: 'full.txt', data: Buffer.alloc(16, 0x41), method: 8 },
    { name: 'empty.txt', data: Buffer.alloc(0), method: 8 },
  ]);
  const parsed = parseZipArchive(zeroDeflateZip, { maxTotalBytes: 16 });
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].size, 16);
  assert.equal(parsed.entries[1].size, 0);

  // Unique image ID refinement matches PR #2 SDK schema.
  const duplicateBundle = {
    title: 'dup.zip',
    images: [
      { id: 'asset:same:0', fileName: 'a.png', mimeType: 'image/png', size: 100 },
      { id: 'asset:same:0', fileName: 'b.png', mimeType: 'image/png', size: 100 },
    ],
  };
  assert.throws(() => BundleSchema.parse(duplicateBundle), /unique/i);
  assert.throws(() => LocalBundleSchema.parse(duplicateBundle), /unique/i);
});
