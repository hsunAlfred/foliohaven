import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASSET_CACHE_MANIFEST_PATH,
  AssetCacheError,
  MAX_ASSET_CACHE_BYTES,
  MAX_ASSET_CACHE_FILES,
  isCacheAssetPath,
  parseAssetCacheManifest,
} from './asset-cache.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sourceKey = (asset) =>
  JSON.stringify([asset.names ?? [], hash(asset.source)]);
function emittedSourceKeys(asset) {
  const keys = [sourceKey(asset)];
  // Vite removes this pinned CSS hash marker in its generateBundle hook.
  const marker = '/*$vite$:1*/';
  if (
    typeof asset.source === 'string' &&
    asset.names?.some((name) => name.endsWith('.css')) &&
    asset.source.endsWith(marker)
  )
    keys.push(
      sourceKey({ ...asset, source: asset.source.slice(0, -marker.length) }),
    );
  return keys;
}
const hashTemplate = /\[hash(?::[1-9]\d*)?\]/u;
const placeholder = /!~\{[\w$]+\}~/u;
const compare = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function matchesTemplate(path, template) {
  let expression = '';
  let index = 0;
  for (const match of template.matchAll(
    /\[(name|extname|ext|hash(?::\d+)?)\]/gu,
  )) {
    expression += template
      .slice(index, match.index)
      .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    expression += match[1].startsWith('hash')
      ? `[a-zA-Z0-9_-]{${match[1].split(':')[1] ?? '1,64'}}`
      : '.+?';
    index = match.index + match[0].length;
  }
  expression += template.slice(index).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${expression}$`, 'u').test(path);
}

async function fileInfo(root, path) {
  let current = root;
  const parts = path.split('/');
  for (const part of ['', ...parts]) {
    if (part) current = join(current, part);
    const info = await lstat(current);
    if (
      info.isSymbolicLink() ||
      (current === join(root, ...parts) ? !info.isFile() : !info.isDirectory())
    )
      throw new AssetCacheError();
  }
  const handle = await open(
    current,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new AssetCacheError();
    const digest = createHash('sha256');
    let byteSize = 0;
    for await (const bytes of handle.createReadStream({ autoClose: false })) {
      digest.update(bytes);
      byteSize += bytes.length;
    }
    const after = await handle.stat({ bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size ||
      BigInt(byteSize) !== before.size
    )
      throw new AssetCacheError();
    return { path, byteSize, sha256: digest.digest('hex') };
  } finally {
    await handle.close();
  }
}

async function rejectPublicCollision(publicDirectory, path) {
  if (!publicDirectory) return;
  let current = publicDirectory;
  for (const part of ['', ...path.split('/')]) {
    if (part) current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new AssetCacheError();
  }
  throw new AssetCacheError();
}

/** Capture bundler provenance before reducing it to public paths and hashes. */
export function astroAssetCache() {
  const environments = new Map();
  const publicDirectories = new Set();
  const environmentKey = (context) => context.environment?.name ?? 'default';
  const scopeFor = (context) => {
    const key = environmentKey(context);
    if (!environments.has(key))
      environments.set(key, {
        sources: new Map(),
        candidates: new Map(),
        assetNames: new Map(),
      });
    return environments.get(key);
  };
  const vitePlugin = {
    name: 'foliohaven-asset-cache',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      if (typeof config.publicDir === 'string' && config.publicDir)
        publicDirectories.add(config.publicDir);
    },
    buildStart() {
      const scope = scopeFor(this);
      scope.sources.clear();
      scope.candidates.clear();
      scope.assetNames.clear();
    },
    outputOptions(options) {
      const original = options.assetFileNames;
      const scope = scopeFor(this);
      return {
        ...options,
        assetFileNames(asset) {
          const template =
            typeof original === 'function' ? original(asset) : original;
          if (typeof template === 'string' && hashTemplate.test(template)) {
            for (const key of emittedSourceKeys(asset)) {
              const templates = scope.sources.get(key) ?? new Set();
              templates.add(template);
              scope.sources.set(key, templates);
            }
          }
          return template;
        },
      };
    },
    writeBundle(_options, bundle) {
      const scope = scopeFor(this);
      const client = this.environment?.config.consumer === 'client';
      for (const output of Object.values(bundle)) {
        if (output.type === 'asset') {
          const key = sourceKey(output);
          const paths = scope.assetNames.get(key) ?? new Set();
          paths.add(output.fileName);
          scope.assetNames.set(key, paths);
        }
        if (!isCacheAssetPath(output.fileName)) continue;
        let bytes;
        if (output.type === 'chunk') {
          if (!client || !placeholder.test(output.preliminaryFileName))
            continue;
          bytes = Buffer.from(output.code);
        } else {
          const templates = scope.sources.get(sourceKey(output));
          if (
            !templates ||
            ![...templates].some((template) =>
              matchesTemplate(output.fileName, template),
            )
          )
            continue;
          bytes = Buffer.from(output.source);
        }
        const item = {
          path: output.fileName,
          byteSize: bytes.length,
          sha256: hash(bytes),
          ...(output.type === 'asset' ? { assetKey: sourceKey(output) } : {}),
        };
        const previous = scope.candidates.get(item.path);
        if (previous && previous.sha256 !== item.sha256)
          throw new AssetCacheError();
        scope.candidates.set(item.path, item);
      }
    },
  };

  async function finalize(outputRoot) {
    try {
      if (!isAbsolute(outputRoot)) throw new AssetCacheError();
      for (const publicDirectory of publicDirectories)
        await rejectPublicCollision(publicDirectory, ASSET_CACHE_MANIFEST_PATH);
      const candidates = new Map();
      const assetNames = new Map();
      for (const scope of environments.values())
        for (const [key, paths] of scope.assetNames) {
          const names = assetNames.get(key) ?? new Set();
          for (const path of paths) names.add(path);
          assetNames.set(key, names);
        }
      for (const scope of environments.values())
        for (const [path, item] of scope.candidates) {
          // A fixed-name alias must not borrow another asset's naming proof.
          if (item.assetKey && assetNames.get(item.assetKey)?.size !== 1)
            continue;
          const previous = candidates.get(path);
          if (previous && previous.sha256 !== item.sha256)
            throw new AssetCacheError();
          candidates.set(path, item);
        }
      if (candidates.size > MAX_ASSET_CACHE_FILES) throw new AssetCacheError();
      const files = [];
      for (const [path, item] of candidates) {
        for (const publicDirectory of publicDirectories)
          await rejectPublicCollision(publicDirectory, path);
        const actual = await fileInfo(outputRoot, path);
        if (actual.byteSize !== item.byteSize || actual.sha256 !== item.sha256)
          throw new AssetCacheError();
        files.push(actual);
      }
      files.sort(compare);
      const manifest = { schemaVersion: 1, files };
      parseAssetCacheManifest(
        manifest,
        new Map(files.map((file) => [file.path, file])),
      );
      const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
      if (bytes.length > MAX_ASSET_CACHE_BYTES) throw new AssetCacheError();
      await mkdir(join(outputRoot, dirname(ASSET_CACHE_MANIFEST_PATH)), {
        recursive: true,
      });
      for (const path of [outputRoot, join(outputRoot, 'assets')]) {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new AssetCacheError();
      }
      await writeFile(join(outputRoot, ASSET_CACHE_MANIFEST_PATH), bytes, {
        flag: 'wx',
        mode: 0o644,
      });
    } catch {
      throw new AssetCacheError();
    }
  }

  return {
    vitePlugin,
    finalize,
    integration: {
      name: 'foliohaven-asset-cache',
      hooks: {
        'astro:build:done': async ({ dir }) => finalize(fileURLToPath(dir)),
      },
    },
  };
}
