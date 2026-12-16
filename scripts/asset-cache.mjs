import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export const ASSET_CACHE_MANIFEST_PATH = 'assets/foliohaven-cache.json';
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const REVALIDATE_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
export const MAX_ASSET_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_ASSET_CACHE_FILES = 200000;

export class AssetCacheError extends Error {
  constructor() {
    super('靜態資源快取清單缺漏、損壞或與網站產物不符，請重新建置。');
    this.name = 'AssetCacheError';
    this.code = 'ASSET_CACHE_MANIFEST_INVALID';
  }
}

const invalid = () => {
  throw new AssetCacheError();
};
const record = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) =>
  record(value) && Object.keys(value).sort().join(',') === keys;
export const isCacheAssetPath = (value) =>
  typeof value === 'string' &&
  value.length <= 4096 &&
  value.startsWith('assets/') &&
  value !== ASSET_CACHE_MANIFEST_PATH &&
  !/[\\?#%]/u.test(value) &&
  ![...value].some(
    (character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  ) &&
  value.split('/').every((part) => part && part !== '.' && part !== '..');

/** Only paths whose final bytes agree with the captured artifact are eligible. */
export function parseAssetCacheManifest(value, files) {
  if (
    !keysAre(value, 'files,schemaVersion') ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.files) ||
    value.files.length > MAX_ASSET_CACHE_FILES
  )
    invalid();
  const result = new Set();
  let previous;
  for (const item of value.files) {
    if (
      !keysAre(item, 'byteSize,path,sha256') ||
      !isCacheAssetPath(item.path) ||
      (previous !== undefined && previous >= item.path) ||
      !Number.isSafeInteger(item.byteSize) ||
      item.byteSize < 0 ||
      typeof item.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(item.sha256)
    )
      invalid();
    const actual = files.get(item.path);
    if (actual?.byteSize !== item.byteSize || actual.sha256 !== item.sha256)
      invalid();
    result.add(item.path);
    previous = item.path;
  }
  return result;
}

/** Reject symlink parents before opening a fixed, known artifact resource. */
async function manifestPath(root) {
  let path = root;
  const parts = ['', ...ASSET_CACHE_MANIFEST_PATH.split('/')];
  for (const [index, part] of parts.entries()) {
    if (part) path = join(path, part);
    const info = await lstat(path);
    if (info.isSymbolicLink()) invalid();
    if (index === parts.length - 1) {
      if (!info.isFile()) invalid();
    } else if (!info.isDirectory()) invalid();
  }
  return path;
}

/** Missing metadata keeps legacy Builds conservative; malformed metadata fails. */
export async function readAssetCacheManifest(outputRoot, files, options = {}) {
  options.signal?.throwIfAborted();
  if (!isAbsolute(outputRoot)) invalid();
  try {
    const root = await lstat(outputRoot);
    if (!root.isDirectory() || root.isSymbolicLink()) invalid();
  } catch {
    invalid();
  }
  const expected = files.get(ASSET_CACHE_MANIFEST_PATH);
  let path;
  try {
    path = await manifestPath(resolve(outputRoot));
  } catch (error) {
    if (error?.code === 'ENOENT' && expected === undefined) return new Set();
    if (error instanceof AssetCacheError) throw error;
    invalid();
  }
  if (
    !expected ||
    !Number.isSafeInteger(expected.byteSize) ||
    expected.byteSize < 0 ||
    expected.byteSize > MAX_ASSET_CACHE_BYTES
  )
    invalid();
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(expected.byteSize))
      invalid();
    const chunks = [];
    let length = 0;
    // A changing file must not turn the initial stat check into an unbounded read.
    const limit = Math.min(expected.byteSize + 1, MAX_ASSET_CACHE_BYTES + 1);
    while (length < limit) {
      options.signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit - length));
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      length += bytesRead;
      if (length > expected.byteSize || length > MAX_ASSET_CACHE_BYTES)
        invalid();
    }
    const bytes = Buffer.concat(chunks, length);
    const after = await handle.stat({ bigint: true });
    options.signal?.throwIfAborted();
    if (
      bytes.length !== expected.byteSize ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.size !== before.size ||
      createHash('sha256').update(bytes).digest('hex') !== expected.sha256
    )
      invalid();
    return parseAssetCacheManifest(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      files,
    );
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted();
    if (error instanceof AssetCacheError) throw error;
    invalid();
  } finally {
    await handle?.close();
  }
}
