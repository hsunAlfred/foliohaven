import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASSET_CACHE_MANIFEST_PATH,
  MAX_ASSET_CACHE_BYTES,
  MAX_ASSET_CACHE_FILES,
  AssetCacheError,
  parseAssetCacheManifest,
  readAssetCacheManifest,
} from '../../scripts/asset-cache.mjs';

const growth = vi.hoisted(() => ({
  path: undefined as string | undefined,
  requested: [] as number[],
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'read' && String(args[0]) === growth.path)
            return async (buffer: Buffer) => {
              growth.path = undefined;
              growth.requested.push(buffer.byteLength);
              await actual.appendFile(args[0], Buffer.alloc(128 * 1024, 120));
              return target.read(buffer);
            };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const asset = (path = 'assets/style.ABCD1234.css', value = 'body{}') => ({
  path,
  byteSize: Buffer.byteLength(value),
  sha256: hash(value),
});
const roots: string[] = [];
afterEach(async () => {
  growth.path = undefined;
  growth.requested = [];
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'foliohaven-asset-cache-'));
  roots.push(root);
  const files = new Map<string, { byteSize: number; sha256: string }>();
  await mkdir(join(root, 'assets'));
  const save = async (value: unknown, bytes?: Buffer) => {
    const body = bytes ?? Buffer.from(JSON.stringify(value));
    await writeFile(join(root, ASSET_CACHE_MANIFEST_PATH), body);
    files.set(ASSET_CACHE_MANIFEST_PATH, {
      byteSize: body.length,
      sha256: hash(body),
    });
  };
  return { root, files, save };
}

describe('asset cache manifest', () => {
  it('accepts only the sorted paths whose bytes match the captured artifact', () => {
    const item = asset();
    expect([
      ...parseAssetCacheManifest(
        { schemaVersion: 1, files: [item] },
        new Map([[item.path, item]]),
      ),
    ]).toEqual([item.path]);
    expect([
      ...parseAssetCacheManifest({ schemaVersion: 1, files: [] }, new Map()),
    ]).toEqual([]);
  });

  it.each([
    '../escape.css',
    '/assets/style.css',
    'assets/../escape.css',
    'assets//style.css',
    'assets/style.css?version=1',
    'assets/style.css#version',
    'assets/%2e%2e/style.css',
    'assets/hidden\\style.css',
    'media/a/image.webp',
    ASSET_CACHE_MANIFEST_PATH,
  ])('rejects an ineligible path: %s', (path) => {
    const item = asset(path);
    expect(() =>
      parseAssetCacheManifest(
        { schemaVersion: 1, files: [item] },
        new Map([[path, item]]),
      ),
    ).toThrow(AssetCacheError);
  });

  it('rejects unknown fields, invalid counts, bad hashes, missing files and reordered or duplicate entries', () => {
    const first = asset('assets/a.ABCD1234.css');
    const second = asset('assets/b.ABCD1234.css');
    const files = new Map([
      [first.path, first],
      [second.path, second],
    ]);
    for (const value of [
      { schemaVersion: 2, files: [] },
      { schemaVersion: 1, files: [], sourcePath: '/private/source' },
      { schemaVersion: 1, files: Array(MAX_ASSET_CACHE_FILES + 1) },
      { schemaVersion: 1, files: [second, first] },
      { schemaVersion: 1, files: [first, first] },
      {
        schemaVersion: 1,
        files: [{ ...first, sourcePath: '/private/source' }],
      },
      { schemaVersion: 1, files: [{ ...first, byteSize: -1 }] },
      { schemaVersion: 1, files: [{ ...first, byteSize: first.byteSize + 1 }] },
      { schemaVersion: 1, files: [{ ...first, sha256: 'a'.repeat(64) }] },
      { schemaVersion: 1, files: [{ ...first, sha256: 'invalid' }] },
      { schemaVersion: 1, files: [asset('assets/missing.ABCD1234.css')] },
    ])
      expect(() => parseAssetCacheManifest(value, files)).toThrow(
        AssetCacheError,
      );
  });

  it('treats absent metadata as a legacy build, never guessing from a hash-looking filename', async () => {
    const { root, files } = await fixture();
    const item = asset();
    files.set(item.path, item);
    expect([...(await readAssetCacheManifest(root, files))]).toEqual([]);
  });

  it('reads valid metadata and checks its own bytes against the artifact', async () => {
    const { root, files, save } = await fixture();
    const item = asset();
    files.set(item.path, item);
    await save({ schemaVersion: 1, files: [item] });
    expect([...(await readAssetCacheManifest(root, files))]).toEqual([
      item.path,
    ]);
    await writeFile(join(root, ASSET_CACHE_MANIFEST_PATH), '{}');
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
  });

  it('rejects malformed UTF-8, invalid JSON and data not listed in the artifact', async () => {
    const { root, files, save } = await fixture();
    for (const body of [
      Buffer.from([0xff]),
      Buffer.from('{broken'),
      Buffer.from('{"schemaVersion":1,"files":[{}]}'),
    ]) {
      await save(null, body);
      await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
        AssetCacheError,
      );
    }
    await save({ schemaVersion: 1, files: [] });
    files.clear();
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
  });

  it('rejects an over-limit sidecar before reading it and rejects a missing captured file', async () => {
    const { root, files, save } = await fixture();
    await save({ schemaVersion: 1, files: [] });
    files.set(ASSET_CACHE_MANIFEST_PATH, {
      byteSize: MAX_ASSET_CACHE_BYTES + 1,
      sha256: hash(''),
    });
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
    await rm(join(root, ASSET_CACHE_MANIFEST_PATH));
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
  });

  it('bounds a read when the metadata grows after the initial stat', async () => {
    const { root, files, save } = await fixture();
    await save({ schemaVersion: 1, files: [] });
    const expected = files.get(ASSET_CACHE_MANIFEST_PATH);
    if (!expected) throw new Error('Missing test metadata');
    growth.path = join(root, ASSET_CACHE_MANIFEST_PATH);
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
    expect(growth.requested).toEqual([expected.byteSize + 1]);
  });

  it('rejects symlink metadata and parents and respects cancellation', async () => {
    const { root, files, save } = await fixture();
    await save({ schemaVersion: 1, files: [] });
    const real = join(root, 'real.json');
    await writeFile(real, '{}');
    await rm(join(root, ASSET_CACHE_MANIFEST_PATH));
    await symlink(real, join(root, ASSET_CACHE_MANIFEST_PATH));
    await expect(readAssetCacheManifest(root, files)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
    await rm(join(root, 'assets'), { recursive: true });
    await mkdir(join(root, 'other'));
    await symlink(join(root, 'other'), join(root, 'assets'));
    await expect(
      readAssetCacheManifest(root, new Map()),
    ).rejects.toBeInstanceOf(AssetCacheError);
    const controller = new AbortController();
    controller.abort();
    await expect(
      readAssetCacheManifest(root, files, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
