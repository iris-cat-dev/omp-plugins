import { randomUUID } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { PLUGIN_FILE_ATTACHMENT_CHUNK_BYTES as chunkSize } from '@omp-desktop/plugin/server';
import { parseZipArchive, ZipArchiveError } from './zip.mjs';
import { resolveWechatArchive } from './wechat-archive.mjs';

const archiveId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const resolvedAssetId = /^asset:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):(\d+)$/;
const archiveNamePattern = /^[^\\/:*?"<>|\u0000-\u001f\u007f-\u009f]+\.zip$/iu;
const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const maxSize = 50 * 1024 * 1024;
const maxResults = 50;
const defaultMaxSessions = 6;
const defaultSessionTtlMs = 10 * 60 * 1000;
const invalidEntry = '这份聊天记录不可读取。请检查原件或重新分享。';
const expiredAsset = '这份解析后的图片预览已失效，请返回重新选择聊天记录。';

class InboxEntryError extends Error {
  constructor(message = invalidEntry) {
    super(message);
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function ordinary(p, directory) {
  const info = await lstat(p);
  if (!(directory ? info.isDirectory() : info.isFile()) || path.relative(p, await realpath(p)) !== '') {
    throw new InboxEntryError();
  }
  return info;
}

async function readExactly(file, bytes, position) {
  for (let cursor = 0; cursor < bytes.length;) {
    const { bytesRead } = await file.read(bytes, cursor, bytes.length - cursor, position + cursor);
    if (bytesRead === 0) throw new InboxEntryError();
    cursor += bytesRead;
  }
}

async function readOpened(p, info, length, offset) {
  const file = await open(p, 'r');
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !sameFile(opened, info)) throw new InboxEntryError();
    const bytes = Buffer.allocUnsafe(length);
    await readExactly(file, bytes, offset);
    if (!sameFile(await file.stat(), opened)) throw new InboxEntryError();
    return bytes;
  } finally {
    await file.close();
  }
}

function buildFileAttachmentItem(id, name, info) {
  return {
    kind: 'file',
    id,
    title: name,
    fileName: name,
    mimeType: 'application/zip',
    size: info.size,
    identifier: new Date(info.mtimeMs).toLocaleString(),
    subtitle: `${(info.size / 1024 / 1024).toFixed(2)} MiB`,
  };
}

export function createInbox(directory, options = {}) {
  const maxSessions = options.maxSessions ?? defaultMaxSessions;
  const sessionTtlMs = options.sessionTtlMs ?? defaultSessionTtlMs;
  const now = options.now ?? (() => Date.now());
  const sharpOverride = options.sharp;
  const sessions = new Map();

  function pruneExpired(currentTime) {
    for (const [key, session] of sessions) {
      if (session.expiresAt <= currentTime) {
        sessions.delete(key);
      }
    }
  }

  function storeSession(jobId, buffers) {
    if (buffers.length === 0) return;
    const currentTime = now();
    pruneExpired(currentTime);
    sessions.set(jobId, {
      expiresAt: currentTime + sessionTtlMs,
      buffers,
    });
    while (sessions.size > maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  }

  function getCachedAssetBuffer(jobId, index) {
    const currentTime = now();
    pruneExpired(currentTime);
    const session = sessions.get(jobId);
    if (!session) return null;
    if (!Number.isInteger(index) || index < 0 || index >= session.buffers.length) return null;
    // Refresh LRU order on read.
    sessions.delete(jobId);
    sessions.set(jobId, session);
    return session.buffers[index];
  }

  async function record(root, id) {
    const folder = path.join(root, id);
    await ordinary(folder, true);
    const archive = path.join(folder, 'archive.zip');
    const info = await ordinary(archive, false);
    if (info.size < zipHeader.length || info.size > maxSize) throw new InboxEntryError();
    return { folder, archive, info };
  }

  async function readArchiveName(folder) {
    const namePath = path.join(folder, 'name.txt');
    const nameInfo = await ordinary(namePath, false);
    if (nameInfo.size < 1 || nameInfo.size > 1020) throw new InboxEntryError();
    const name = new TextDecoder('utf-8', { fatal: true }).decode(
      await readOpened(namePath, nameInfo, nameInfo.size, 0),
    );
    if (!archiveNamePattern.test(name)) throw new InboxEntryError();
    return name;
  }

  return {
    async search(query, signal) {
      const root = path.join(await realpath(directory), 'inbox');
      try {
        await ordinary(root, true);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const ids = await readdir(root, { withFileTypes: true });
      const filter = query.trim().toLowerCase();
      const items = [];
      for (const entry of ids) {
        signal.throwIfAborted();
        if (!entry.isDirectory() || !archiveId.test(entry.name)) continue;
        try {
          const { folder, info } = await record(root, entry.name);
          const name = await readArchiveName(folder);
          if (!name.toLowerCase().includes(filter)) continue;
          items.push({
            date: info.mtimeMs,
            item: buildFileAttachmentItem(entry.name, name, info),
          });
        } catch (error) {
          // A removed or unreadable item cannot prevent other receipts from being listed.
          if (
            !(error instanceof InboxEntryError) &&
            error.code !== 'ENOENT' &&
            error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA'
          ) {
            throw error;
          }
        }
      }
      return items
        .sort((a, b) => b.date - a.date || a.item.id.localeCompare(b.item.id))
        .slice(0, maxResults)
        .map(({ item }) => item);
    },

    async resolve(id, signal) {
      if (!archiveId.test(id)) throw new InboxEntryError();
      signal.throwIfAborted();
      const root = path.join(await realpath(directory), 'inbox');
      try {
        await ordinary(root, true);
        const { folder, archive, info } = await record(root, id);
        const name = await readArchiveName(folder);
        const zipBytes = await readOpened(archive, info, info.size, 0);
        if (!zipBytes.subarray(0, zipHeader.length).equals(zipHeader)) {
          throw new InboxEntryError();
        }
        signal.throwIfAborted();

        const { entries } = parseZipArchive(zipBytes, { signal });
        const resolved = await resolveWechatArchive({
          archiveFileName: name,
          entries,
          sharp: sharpOverride,
          signal,
        });
        signal.throwIfAborted();

        const jobUuid = randomUUID();
        const buffers = [];
        const imageAssets = resolved.images.map((image, index) => {
          buffers.push(image.bytes);
          return {
            id: `asset:${jobUuid}:${index}`,
            fileName: image.fileName,
            mimeType: image.mimeType,
            size: image.size,
            ...(image.width ? { width: image.width } : {}),
            ...(image.height ? { height: image.height } : {}),
            ...(image.label ? { label: image.label } : {}),
            defaultSelected: image.defaultSelected,
          };
        });

        storeSession(jobUuid, buffers);

        return {
          title: resolved.title,
          ...(resolved.subtitle ? { subtitle: resolved.subtitle } : {}),
          ...(resolved.quotedText ? { quotedText: resolved.quotedText } : {}),
          images: imageAssets,
          ...(resolved.warnings?.length ? { warnings: resolved.warnings } : {}),
          rawFile: buildFileAttachmentItem(id, name, info),
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ZipArchiveError || error instanceof InboxEntryError) throw error;
        if (
          error.code === 'ENOENT' ||
          error.code === 'EACCES' ||
          error.code === 'EPERM' ||
          error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
        ) {
          throw new InboxEntryError();
        }
        throw error;
      }
    },

    async read({ id, offset, size }, signal) {
      if (offset < 0 || offset >= size || offset % chunkSize !== 0) {
        throw new InboxEntryError();
      }
      signal.throwIfAborted();

      const assetMatch = resolvedAssetId.exec(id);
      if (assetMatch) {
        const jobId = assetMatch[1];
        const index = Number(assetMatch[2]);
        const buffer = getCachedAssetBuffer(jobId, index);
        if (!buffer || buffer.length !== size) {
          throw new InboxEntryError(expiredAsset);
        }
        const chunkLength = Math.min(chunkSize, size - offset);
        return Buffer.from(buffer.subarray(offset, offset + chunkLength));
      }

      if (!archiveId.test(id)) throw new InboxEntryError();
      const root = path.join(await realpath(directory), 'inbox');
      try {
        await ordinary(root, true);
        const { archive, info } = await record(root, id);
        if (info.size !== size) throw new InboxEntryError();
        const bytes = await readOpened(archive, info, Math.min(chunkSize, size - offset), offset);
        if (offset === 0 && !bytes.subarray(0, zipHeader.length).equals(zipHeader)) {
          throw new InboxEntryError();
        }
        signal.throwIfAborted();
        return bytes;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof InboxEntryError) throw error;
        if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') {
          throw new InboxEntryError();
        }
        throw error;
      }
    },

    clear() {
      sessions.clear();
    },
  };
}
