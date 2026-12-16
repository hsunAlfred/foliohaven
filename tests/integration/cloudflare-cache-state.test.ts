import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
} from '../../scripts/asset-cache.mjs';
const state = await import(
  new URL('../../scripts/cloudflare/state.mjs', import.meta.url).href
);
const io = await import(
  new URL('../../scripts/cloudflare/io.mjs', import.meta.url).href
);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const target = {
  schemaVersion: 1,
  workersPlan: 'free',
  accountId: 'a'.repeat(32),
  workerName: 'fixture-blog',
  bucketName: 'fixture-assets',
};
async function fixture(changes: Record<string, unknown> = {}) {
  const repositoryRoot = await mkdtemp(
    join(tmpdir(), 'foliohaven-cache-state-'),
  );
  roots.push(repositoryRoot);
  const deploymentId = randomUUID();
  const root = join(repositoryRoot, '.foliohaven/deployments', deploymentId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = {
    kind: 'file',
    path: 'assets/site.Abc12345.css',
    target: 'r2',
    byteSize: 4,
    sha256: 'b'.repeat(64),
    mime: 'text/css',
    ...changes,
  };
  const document = {
    schemaVersion: 1,
    artifactDigest: 'a'.repeat(64),
    filesDigest: io.digest([file]),
    siteUrl: 'https://blog.example.com/',
    build: { jobId: randomUUID(), snapshotRevision: 'c'.repeat(64) },
    files: [file],
  };
  const journal = {
    schemaVersion: 1,
    deploymentId,
    target,
    phase: 'complete',
    uploadStatus: 'uploaded',
    domainVerification: 'pending',
    manifestDigest: io.digest(document),
  };
  await writeFile(join(root, 'manifest.json'), JSON.stringify(document), {
    mode: 0o600,
  });
  await writeFile(join(root, 'journal.json'), JSON.stringify(journal), {
    mode: 0o600,
  });
  return { repositoryRoot, deploymentId, root, document, journal };
}
describe('Cloudflare cache policy persisted compatibility', () => {
  it('reads a legacy hashed-looking manifest without filling defaults or changing digests', async () => {
    const f = await fixture();
    const path = join(f.root, 'manifest.json');
    const before = await readFile(path);
    const context = await state.loadDeployment(
      f.repositoryRoot,
      f.deploymentId,
      target,
    );
    expect(context.manifestDocument).toEqual(f.document);
    expect(Object.hasOwn(context.manifest[0], 'cacheControl')).toBe(false);
    expect(io.digest(context.manifestDocument)).toBe(f.journal.manifestDigest);
    expect(await readFile(path)).toEqual(before);
  });
  it.each([IMMUTABLE_CACHE_CONTROL, REVALIDATE_CACHE_CONTROL])(
    'reads exact frozen new policy: %s',
    async (cacheControl) => {
      const f = await fixture({ cacheControl });
      const context = await state.loadDeployment(
        f.repositoryRoot,
        f.deploymentId,
        target,
      );
      expect(context.manifest[0].cacheControl).toBe(cacheControl);
      expect(context.manifestDocument).toEqual(f.document);
      expect(io.digest(context.manifestDocument)).toBe(
        f.journal.manifestDigest,
      );
    },
  );
  it.each([
    { cacheControl: '' },
    { cacheControl: null },
    { cacheControl: 'public, max-age=60' },
    { cacheControl: 'public, max-age=31536000, immutable\r\n' },
    { cacheControl: IMMUTABLE_CACHE_CONTROL, path: 'media/image.webp' },
    {
      cacheControl: REVALIDATE_CACHE_CONTROL,
      path: 'index.html',
      target: 'worker',
    },
  ])('rejects illegal or misplaced frozen policy %j', async (changes) => {
    const f = await fixture(changes);
    await expect(
      state.loadDeployment(f.repositoryRoot, f.deploymentId, target),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_JOURNAL_INVALID' });
  });
  it('rejects policy tampering without recomputed immutable manifest evidence', async () => {
    const f = await fixture({ cacheControl: REVALIDATE_CACHE_CONTROL });
    const first = f.document.files[0];
    if (!first) throw new Error('fixture file missing');
    const changed = {
      ...f.document,
      files: [{ ...first, cacheControl: IMMUTABLE_CACHE_CONTROL }],
    };
    await writeFile(join(f.root, 'manifest.json'), JSON.stringify(changed), {
      mode: 0o600,
    });
    await expect(
      state.loadDeployment(f.repositoryRoot, f.deploymentId, target),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_JOURNAL_INVALID' });
  });
});
