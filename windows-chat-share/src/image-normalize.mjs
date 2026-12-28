import { createRequire } from 'node:module';
import path from 'node:path';

export const PLUGIN_RESOLVED_IMAGE_MAX_COUNT = 64;
export const PLUGIN_RESOLVED_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_SELECTED_MAX_COUNT = 12;
export const DEFAULT_SELECTED_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export const LONG_SCREENSHOT_MIN_HEIGHT = 2400;
export const LONG_SCREENSHOT_MIN_ASPECT_RATIO = 2.2;
export const LONG_SCREENSHOT_ABSOLUTE_HEIGHT = 3200;
export const LONG_SCREENSHOT_SLICE_HEIGHT = 1800;
export const LONG_SCREENSHOT_OVERLAP = 80;
export const LONG_SCREENSHOT_MAX_SLICES = 8;

export const MAX_INPUT_PIXELS = 100_000_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50];

const FORMAT_BY_MIME = {
  'image/png': { mimeType: 'image/png', ext: '.png', canonicalExts: ['.png'] },
  'image/jpeg': { mimeType: 'image/jpeg', ext: '.jpg', canonicalExts: ['.jpg', '.jpeg'] },
  'image/gif': { mimeType: 'image/gif', ext: '.gif', canonicalExts: ['.gif'] },
  'image/webp': { mimeType: 'image/webp', ext: '.webp', canonicalExts: ['.webp'] },
};

function matchesBytesAt(bytes, offset, signature) {
  if (!bytes || bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

export function detectImageFormat(bytes) {
  if (matchesBytesAt(bytes, 0, PNG_SIGNATURE)) return FORMAT_BY_MIME['image/png'];
  if (matchesBytesAt(bytes, 0, JPEG_SIGNATURE)) return FORMAT_BY_MIME['image/jpeg'];
  if (matchesBytesAt(bytes, 0, GIF87A_SIGNATURE) || matchesBytesAt(bytes, 0, GIF89A_SIGNATURE)) {
    return FORMAT_BY_MIME['image/gif'];
  }
  if (matchesBytesAt(bytes, 0, RIFF_SIGNATURE) && matchesBytesAt(bytes, 8, WEBP_SIGNATURE)) {
    return FORMAT_BY_MIME['image/webp'];
  }
  return null;
}

function readPngDimensions(buf) {
  if (buf.length < 24) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readGifDimensions(buf) {
  if (buf.length < 10) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buf) {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

function readWebpDimensions(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

export function readImageDimensionsFallback(bytes, mimeType) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (mimeType === 'image/png') return readPngDimensions(buf);
  if (mimeType === 'image/gif') return readGifDimensions(buf);
  if (mimeType === 'image/jpeg') return readJpegDimensions(buf);
  if (mimeType === 'image/webp') return readWebpDimensions(buf);
  return null;
}

function unwrapSharpModule(mod) {
  if (typeof mod === 'function') return mod;
  if (typeof mod?.default === 'function') return mod.default;
  return null;
}

let cachedSharpPromise;

export async function loadSharp() {
  if (cachedSharpPromise === undefined) {
    cachedSharpPromise = (async () => {
      try {
        if (typeof require === 'function') {
          const loaded = unwrapSharpModule(require('sharp'));
          if (loaded) return loaded;
        }
      } catch {
        // Fallback to ESM import or createRequire below.
      }
      try {
        const loaded = unwrapSharpModule(await import('sharp'));
        if (loaded) return loaded;
      } catch {
        // Fallback to createRequire below (supports NODE_PATH).
      }
      try {
        const req = createRequire(path.join(process.cwd(), 'package.json'));
        const loaded = unwrapSharpModule(req('sharp'));
        if (loaded) return loaded;
      } catch {
        // Sharp is optional; safe passthrough will be used.
      }
      return null;
    })();
  }
  return cachedSharpPromise;
}

function sanitizeBaseName(fileName, fallbackStem = 'image') {
  const rawBase = path.posix.basename(String(fileName ?? '').replaceAll('\\', '/')).trim();
  const cleaned = rawBase.replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '_').trim();
  return cleaned || fallbackStem;
}

export function replaceFileExtension(fileName, targetExt) {
  const clean = sanitizeBaseName(fileName);
  const currentExt = path.posix.extname(clean);
  const stem = currentExt ? clean.slice(0, -currentExt.length) : clean;
  const safeStem = stem || 'image';
  return `${safeStem}${targetExt}`;
}

function buildPartFileName(fileName, partIndex, partCount) {
  const ext = path.posix.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${stem || 'image'}-part${partIndex}of${partCount}${ext}`;
}

export function shouldSliceLongScreenshot(width, height) {
  if (!width || !height || width <= 0 || height <= 0) return false;
  return (
    (height > LONG_SCREENSHOT_MIN_HEIGHT && height / width >= LONG_SCREENSHOT_MIN_ASPECT_RATIO) ||
    height > LONG_SCREENSHOT_ABSOLUTE_HEIGHT
  );
}

export function computeVerticalSlices(height) {
  const step = LONG_SCREENSHOT_SLICE_HEIGHT - LONG_SCREENSHOT_OVERLAP;
  const rawCount = Math.ceil((height - LONG_SCREENSHOT_OVERLAP) / step);
  const sliceCount = Math.min(LONG_SCREENSHOT_MAX_SLICES, Math.max(2, rawCount));
  const halfBefore = Math.floor(LONG_SCREENSHOT_OVERLAP / 2);
  const halfAfter = LONG_SCREENSHOT_OVERLAP - halfBefore;
  const slices = [];

  for (let i = 0; i < sliceCount; i++) {
    const start = Math.round((i * height) / sliceCount);
    const end = Math.round(((i + 1) * height) / sliceCount);
    const top = i === 0 ? 0 : Math.max(0, start - halfBefore);
    const bottom = i === sliceCount - 1 ? height : Math.min(height, end + halfAfter);
    const sliceHeight = bottom - top;
    if (sliceHeight > 0) {
      slices.push({ top, height: sliceHeight });
    }
  }
  return slices;
}

async function encodeWithinLimit(sharpFn, sourceBytes, preferredMimeType, width, height) {
  const createInstance = () => sharpFn(sourceBytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });

  const tryEncode = async (mimeType, opts = {}) => {
    let pipe = createInstance();
    if (opts.maxDimension && Math.max(width, height) > opts.maxDimension) {
      pipe = pipe.resize({
        width: opts.maxDimension,
        height: opts.maxDimension,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    if (mimeType === 'image/png') {
      pipe = pipe.png({ compressionLevel: 6, adaptiveFiltering: true });
    } else if (mimeType === 'image/webp') {
      pipe = pipe.webp({ quality: opts.quality ?? 85 });
    } else if (mimeType === 'image/gif') {
      pipe = pipe.gif();
    } else {
      pipe = pipe.jpeg({ quality: opts.quality ?? 88, mozjpeg: true });
    }
    const { data, info } = await pipe.toBuffer({ resolveWithObject: true });
    return {
      bytes: data,
      mimeType,
      width: info.width,
      height: info.height,
    };
  };

  const initial = await tryEncode(preferredMimeType);
  if (initial.bytes.length <= PLUGIN_RESOLVED_IMAGE_MAX_BYTES) {
    return initial;
  }

  const attempts = [
    { mimeType: 'image/jpeg', quality: 85 },
    { mimeType: 'image/jpeg', quality: 75 },
    { mimeType: 'image/webp', quality: 75 },
    { mimeType: 'image/jpeg', quality: 75, maxDimension: 3200 },
    { mimeType: 'image/jpeg', quality: 70, maxDimension: 2560 },
    { mimeType: 'image/jpeg', quality: 65, maxDimension: 1920 },
  ];

  for (const attempt of attempts) {
    const result = await tryEncode(attempt.mimeType, attempt);
    if (result.bytes.length <= PLUGIN_RESOLVED_IMAGE_MAX_BYTES) {
      return result;
    }
  }

  return null;
}

function isWithinPixelLimit(dims) {
  return Boolean(
    dims &&
      Number.isInteger(dims.width) &&
      Number.isInteger(dims.height) &&
      dims.width > 0 &&
      dims.height > 0 &&
      dims.width * dims.height <= MAX_INPUT_PIXELS,
  );
}

function isPixelLimitError(error) {
  return /pixel limit/i.test(String(error?.message ?? ''));
}

export async function normalizeImageEntry({ bytes, fileName, sharp: sharpOverride, signal }) {
  signal?.throwIfAborted();
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const detected = detectImageFormat(buffer);
  if (!detected) {
    return { ok: false, reason: 'INVALID_IMAGE' };
  }

  const headerDims = readImageDimensionsFallback(buffer, detected.mimeType);
  if (headerDims && !isWithinPixelLimit(headerDims)) {
    return { ok: false, reason: 'TOO_LARGE' };
  }

  const cleanOriginalName = sanitizeBaseName(fileName);
  const originalExt = path.posix.extname(cleanOriginalName).toLowerCase();
  const formatCorrected = !detected.canonicalExts.includes(originalExt);
  const normalizedFileName = formatCorrected
    ? replaceFileExtension(cleanOriginalName, detected.ext)
    : cleanOriginalName;

  const sharpFn = sharpOverride !== undefined ? sharpOverride : await loadSharp();
  signal?.throwIfAborted();

  if (!sharpFn) {
    if (buffer.length > PLUGIN_RESOLVED_IMAGE_MAX_BYTES) {
      return { ok: false, reason: 'TOO_LARGE' };
    }
    if (!headerDims) {
      return { ok: false, reason: 'INVALID_IMAGE' };
    }
    if (!isWithinPixelLimit(headerDims)) {
      return { ok: false, reason: 'TOO_LARGE' };
    }
    return {
      ok: true,
      formatCorrected,
      sliced: false,
      originalFileName: cleanOriginalName,
      detectedMimeType: detected.mimeType,
      assets: [
        {
          bytes: buffer,
          fileName: normalizedFileName,
          mimeType: detected.mimeType,
          size: buffer.length,
          width: headerDims.width,
          height: headerDims.height,
        },
      ],
    };
  }

  const decodeWithSharp = async (failOnMode) => {
    const sharpOpts = { limitInputPixels: MAX_INPUT_PIXELS, failOn: failOnMode };
    const metadata = await sharpFn(buffer, sharpOpts).metadata();
    signal?.throwIfAborted();

    if (!metadata.width || !metadata.height) {
      return { ok: false, reason: 'INVALID_IMAGE' };
    }
    if (!isWithinPixelLimit({ width: metadata.width, height: metadata.height })) {
      return { ok: false, reason: 'TOO_LARGE' };
    }

    const isAnimatedGif = detected.mimeType === 'image/gif' && (metadata.pages ?? 1) > 1;
    if (isAnimatedGif) {
      if (buffer.length > PLUGIN_RESOLVED_IMAGE_MAX_BYTES) {
        return { ok: false, reason: 'TOO_LARGE' };
      }
      // Verify the animated GIF actually decodes within pixel limits before accepting passthrough.
      await sharpFn(buffer, { ...sharpOpts, pages: 1 }).raw().toBuffer();
      signal?.throwIfAborted();
      return {
        ok: true,
        formatCorrected,
        sliced: false,
        originalFileName: cleanOriginalName,
        detectedMimeType: detected.mimeType,
        assets: [
          {
            bytes: buffer,
            fileName: normalizedFileName,
            mimeType: 'image/gif',
            size: buffer.length,
            width: metadata.width,
            height: metadata.height,
          },
        ],
      };
    }

    // EXIF auto-rotate and strip metadata by decoding to upright PNG/raw pipeline.
    const uprightPipeline = sharpFn(buffer, sharpOpts).rotate();
    const { data: uprightRaw, info: uprightInfo } = await uprightPipeline.png({ compressionLevel: 1 }).toBuffer({
      resolveWithObject: true,
    });
    signal?.throwIfAborted();

    const uprightWidth = uprightInfo.width;
    const uprightHeight = uprightInfo.height;
    if (!isWithinPixelLimit({ width: uprightWidth, height: uprightHeight })) {
      return { ok: false, reason: 'TOO_LARGE' };
    }
    const preferredOutputMime = detected.mimeType === 'image/gif' ? 'image/png' : detected.mimeType;

    if (shouldSliceLongScreenshot(uprightWidth, uprightHeight)) {
      const slices = computeVerticalSlices(uprightHeight);
      const assets = [];
      for (let i = 0; i < slices.length; i++) {
        signal?.throwIfAborted();
        const slice = slices[i];
        const extracted = await sharpFn(uprightRaw, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
          .extract({ left: 0, top: slice.top, width: uprightWidth, height: slice.height })
          .png({ compressionLevel: 1 })
          .toBuffer();

        const encoded = await encodeWithinLimit(sharpFn, extracted, preferredOutputMime, uprightWidth, slice.height);
        if (!encoded) {
          return { ok: false, reason: 'TOO_LARGE' };
        }
        const finalExt = FORMAT_BY_MIME[encoded.mimeType].ext;
        const baseForSlice = replaceFileExtension(normalizedFileName, finalExt);
        assets.push({
          bytes: encoded.bytes,
          fileName: buildPartFileName(baseForSlice, i + 1, slices.length),
          mimeType: encoded.mimeType,
          size: encoded.bytes.length,
          width: encoded.width,
          height: encoded.height,
          partIndex: i + 1,
          partCount: slices.length,
        });
      }
      return {
        ok: true,
        formatCorrected,
        sliced: true,
        originalFileName: cleanOriginalName,
        detectedMimeType: detected.mimeType,
        assets,
      };
    }

    const encoded = await encodeWithinLimit(sharpFn, uprightRaw, preferredOutputMime, uprightWidth, uprightHeight);
    if (!encoded) {
      return { ok: false, reason: 'TOO_LARGE' };
    }
    const finalExt = FORMAT_BY_MIME[encoded.mimeType].ext;
    const finalFileName = FORMAT_BY_MIME[encoded.mimeType].canonicalExts.includes(
      path.posix.extname(normalizedFileName).toLowerCase(),
    )
      ? normalizedFileName
      : replaceFileExtension(normalizedFileName, finalExt);

    return {
      ok: true,
      formatCorrected,
      sliced: false,
      originalFileName: cleanOriginalName,
      detectedMimeType: detected.mimeType,
      assets: [
        {
          bytes: encoded.bytes,
          fileName: finalFileName,
          mimeType: encoded.mimeType,
          size: encoded.bytes.length,
          width: encoded.width,
          height: encoded.height,
        },
      ],
    };
  };

  try {
    return await decodeWithSharp('error');
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    if (isPixelLimitError(error)) {
      return { ok: false, reason: 'TOO_LARGE' };
    }
    // Retry real re-encoding with failOn: 'truncated' for slightly truncated non-standard images,
    // while still enforcing MAX_INPUT_PIXELS and never passing raw unverified bytes through.
    try {
      return await decodeWithSharp('truncated');
    } catch (retryError) {
      if (signal?.aborted || retryError?.name === 'AbortError') throw retryError;
      if (isPixelLimitError(retryError)) {
        return { ok: false, reason: 'TOO_LARGE' };
      }
      return { ok: false, reason: 'INVALID_IMAGE' };
    }
  }
}

export function assignDefaultSelectionBudget(images) {
  let defaultSelectedCount = 0;
  let defaultSelectedBytes = 0;
  let unselectedCount = 0;
  let budgetExhausted = false;

  const result = images.map((image) => {
    const fitsCount = defaultSelectedCount < DEFAULT_SELECTED_MAX_COUNT;
    const fitsBytes = defaultSelectedBytes + image.size <= DEFAULT_SELECTED_MAX_TOTAL_BYTES;
    if (!budgetExhausted && fitsCount && fitsBytes) {
      defaultSelectedCount += 1;
      defaultSelectedBytes += image.size;
      return { ...image, defaultSelected: true };
    }
    budgetExhausted = true;
    unselectedCount += 1;
    return { ...image, defaultSelected: false };
  });

  return {
    images: result,
    defaultSelectedCount,
    defaultSelectedBytes,
    unselectedCount,
  };
}
