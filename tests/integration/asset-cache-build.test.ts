import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';
import { astroAssetCache } from '../../scripts/astro-asset-cache.mjs';
import {
  ASSET_CACHE_MANIFEST_PATH,
  AssetCacheError,
  readAssetCacheManifest,
} from '../../scripts/asset-cache.mjs';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../../', import.meta.url));
const roots: string[] = [];
const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function root() {
  const value = await mkdtemp(join(tmpdir(), 'foliohaven-cache-build-'));
  roots.push(value);
  await mkdir(join(value, 'public/assets'), { recursive: true });
  return value;
}
async function viteFixture() {
  const directory = await root();
  await writeFile(
    join(directory, 'index.html'),
    '<script type="module" src="/main.js"></script>',
  );
  await writeFile(
    join(directory, 'main.js'),
    'import "./style.css"; console.log("fixture");',
  );
  await writeFile(join(directory, 'style.css'), 'body{color:green}');
  const cache = astroAssetCache();
  await build({
    root: directory,
    configFile: false,
    logLevel: 'silent',
    cacheDir: join(directory, 'cache'),
    build: { outDir: join(directory, 'dist') },
    plugins: [cache.vitePlugin],
  });
  const files = await readdir(join(directory, 'dist/assets'));
  const stylesheet = files.find((file) => file.endsWith('.css'));
  if (!stylesheet) throw new Error('Missing emitted stylesheet');
  return { directory, output: join(directory, 'dist'), stylesheet, cache };
}

describe('build-proven asset caching', () => {
  it('records real Astro prerender CSS, client JS and fonts, while excluding copied and fixed-name lookalikes', async () => {
    const directory = await root();
    await mkdir(join(directory, 'src/pages'), { recursive: true });
    await mkdir(join(directory, 'node_modules'));
    const requireSite = createRequire(join(repository, 'site/package.json'));
    const astroPackage = dirname(requireSite.resolve('astro/package.json'));
    await symlink(astroPackage, join(directory, 'node_modules/astro'));
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(
      join(directory, 'src/pages/index.astro'),
      '---\nimport "./style.css";\n---\n<html><head><title>Cache fixture</title></head><body>fixture<script>console.log("fixture")</script></body></html>',
    );
    await writeFile(
      join(directory, 'src/pages/style.css'),
      '@font-face{font-family:fixture;src:url(./font.woff2)}body{font-family:fixture;color:green}',
    );
    await writeFile(join(directory, 'src/pages/font.woff2'), 'fixture-font');
    await writeFile(
      join(directory, 'public/assets/copied.ABCD1234.css'),
      'copied',
    );
    const runner = join(directory, 'runner.mjs');
    await writeFile(
      runner,
      `
      import { build } from ${JSON.stringify(pathToFileURL(requireSite.resolve('astro')).href)};
      import { astroAssetCache } from ${JSON.stringify(new URL('../../scripts/astro-asset-cache.mjs', import.meta.url).href)};
      const cache = astroAssetCache();
      await build({
        root: process.cwd(), configFile: false, logLevel: 'silent',
        cacheDir: process.cwd() + '/cache', outDir: process.cwd() + '/dist',
        build: { assets: 'assets', inlineStylesheets: 'never' },
        integrations: [cache.integration],
        vite: { cacheDir: process.cwd() + '/vite-cache', build: { assetsInlineLimit: 0 }, plugins: [
          cache.vitePlugin,
          { name: 'fixed-asset-fixture', buildStart() {
            if (this.environment.config.consumer === 'client')
              this.emitFile({type:'asset', name:'fixed.css',fileName:'assets/fixed.ABCD1234.css', source:'fixed'});
          } },
        ] },
      });
    `,
    );
    await execute(process.execPath, [runner], {
      cwd: directory,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
      maxBuffer: 1024 * 1024,
    });
    const output = join(directory, 'dist');
    const bytes = await readFile(join(output, ASSET_CACHE_MANIFEST_PATH));
    const manifest = JSON.parse(bytes.toString()) as {
      schemaVersion: number;
      files: { path: string; byteSize: number; sha256: string }[];
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.files.some((file) => file.path.endsWith('.css'))).toBe(
      true,
    );
    expect(manifest.files.some((file) => file.path.endsWith('.js'))).toBe(true);
    expect(manifest.files.some((file) => file.path.endsWith('.woff2'))).toBe(
      true,
    );
    expect(manifest.files.map((file) => file.path)).not.toContain(
      'assets/copied.ABCD1234.css',
    );
    expect(manifest.files.map((file) => file.path)).not.toContain(
      'assets/fixed.ABCD1234.css',
    );
    expect(manifest.files.map((file) => file.path)).not.toContain(
      ASSET_CACHE_MANIFEST_PATH,
    );
    expect(bytes.toString()).not.toMatch(
      /node_modules|src\/|modules|facadeModuleId|\/tmp\/|\.foliohaven|\.alfred/u,
    );
    const files = new Map<string, { byteSize: number; sha256: string }>([
      [
        ASSET_CACHE_MANIFEST_PATH,
        { byteSize: bytes.length, sha256: digest(bytes) },
      ],
    ]);
    for (const file of manifest.files) {
      const body = await readFile(join(output, file.path));
      expect(file.byteSize).toBe(body.length);
      expect(file.sha256).toBe(digest(body));
      files.set(file.path, file);
    }
    expect([...(await readAssetCacheManifest(output, files))]).toEqual(
      manifest.files.map((file) => file.path),
    );
    const inlineRunner = (await readFile(runner, 'utf8'))
      .replace("inlineStylesheets: 'never'", "inlineStylesheets: 'always'")
      .replace(
        "outDir: process.cwd() + '/dist'",
        "outDir: process.cwd() + '/dist-inline'",
      );
    await writeFile(runner, inlineRunner);
    await execute(process.execPath, [runner], {
      cwd: directory,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
      maxBuffer: 1024 * 1024,
    });
    const inlined = JSON.parse(
      await readFile(
        join(directory, 'dist-inline', ASSET_CACHE_MANIFEST_PATH),
        'utf8',
      ),
    ) as { files: { path: string }[] };
    expect(inlined.files.some((file) => file.path.endsWith('.css'))).toBe(
      false,
    );
    expect(inlined.files.some((file) => file.path.endsWith('.js'))).toBe(true);
    expect(inlined.files.some((file) => file.path.endsWith('.woff2'))).toBe(
      true,
    );
  });

  it('rejects public directory collisions even after another environment has publicDir disabled', async () => {
    const { directory, output, stylesheet, cache } = await viteFixture();
    await writeFile(
      join(directory, 'public/assets', stylesheet),
      'copied collision',
    );
    const resolved = cache.vitePlugin.configResolved;
    if (typeof resolved !== 'function')
      throw new Error('Missing configuration hook');
    Reflect.apply(resolved, {}, [{ publicDir: false }]);
    await expect(cache.finalize(output)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
  });

  it('does not let an explicit filename borrow the proof of an equal named and equal byte asset', async () => {
    const directory = await root();
    await writeFile(
      join(directory, 'index.html'),
      '<script type="module" src="/main.js"></script>',
    );
    await writeFile(
      join(directory, 'main.js'),
      'import font from "./font.woff2"; console.log(font);',
    );
    await writeFile(join(directory, 'font.woff2'), 'equal-font');
    const cache = astroAssetCache();
    await build({
      root: directory,
      configFile: false,
      logLevel: 'silent',
      cacheDir: join(directory, 'cache'),
      build: {
        outDir: join(directory, 'dist'),
        assetsInlineLimit: 0,
        rolldownOptions: {
          output: { assetFileNames: 'assets/[name].[hash][extname]' },
        },
      },
      plugins: [
        cache.vitePlugin,
        {
          name: 'equal-fixed-asset',
          buildStart() {
            this.emitFile({
              type: 'asset',
              name: 'font.woff2',
              fileName: 'assets/font.FAKE1234.woff2',
              source: Buffer.from('equal-font'),
            });
          },
        },
      ],
    });
    await cache.finalize(join(directory, 'dist'));
    const manifest = JSON.parse(
      await readFile(
        join(directory, 'dist', ASSET_CACHE_MANIFEST_PATH),
        'utf8',
      ),
    ) as { files: { path: string }[] };
    expect(
      await readFile(
        join(directory, 'dist/assets/font.FAKE1234.woff2'),
        'utf8',
      ),
    ).toBe('equal-font');
    expect(
      manifest.files.filter((file) => file.path.endsWith('.woff2')),
    ).toEqual([]);
  });

  it('keeps custom stable naming templates conservative even when their names look hashed', async () => {
    const directory = await root();
    await writeFile(
      join(directory, 'index.html'),
      '<script type="module" src="/main.js"></script>',
    );
    await writeFile(
      join(directory, 'main.js'),
      'import "./style.css"; console.log("fixed");',
    );
    await writeFile(join(directory, 'style.css'), 'body{color:green}');
    const cache = astroAssetCache();
    await build({
      root: directory,
      configFile: false,
      logLevel: 'silent',
      cacheDir: join(directory, 'cache'),
      build: {
        outDir: join(directory, 'dist'),
        rolldownOptions: {
          output: {
            assetFileNames: 'assets/fixed.ABCD1234.css',
            entryFileNames: 'assets/fixed.ABCD1234.js',
            chunkFileNames: 'assets/chunk.ABCD1234.js',
          },
        },
      },
      plugins: [cache.vitePlugin],
    });
    await cache.finalize(join(directory, 'dist'));
    const manifest = JSON.parse(
      await readFile(
        join(directory, 'dist', ASSET_CACHE_MANIFEST_PATH),
        'utf8',
      ),
    ) as { files: unknown[] };
    expect(manifest.files).toEqual([]);
  });

  it('rejects a late change to emitted bytes and never creates a misleading manifest', async () => {
    const { output, stylesheet, cache } = await viteFixture();
    await writeFile(
      join(output, 'assets', stylesheet),
      'changed after bundling',
    );
    await expect(cache.finalize(output)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
    await expect(
      readFile(join(output, ASSET_CACHE_MANIFEST_PATH)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reserves the sidecar path and preserves an existing copied file on failure', async () => {
    const { directory, output, cache } = await viteFixture();
    await writeFile(
      join(directory, 'public', ASSET_CACHE_MANIFEST_PATH),
      'reserved collision',
    );
    await writeFile(join(output, ASSET_CACHE_MANIFEST_PATH), 'existing output');
    await expect(cache.finalize(output)).rejects.toBeInstanceOf(
      AssetCacheError,
    );
    expect(
      await readFile(join(output, ASSET_CACHE_MANIFEST_PATH), 'utf8'),
    ).toBe('existing output');
  });
});
