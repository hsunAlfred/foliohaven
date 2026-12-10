import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(
  new URL('../../scripts/prepare-ci-disk.sh', import.meta.url),
);
const sdkDirectories = [
  '/usr/share/dotnet',
  '/usr/local/lib/android',
  '/opt/ghc',
];
const minimumFreeBytes = 20 * 1024 ** 3;
const directories: string[] = [];

interface Call {
  command: string;
  args: string[];
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'foliohaven-ci-disk-'));
  directories.push(root);
  const bin = join(root, 'bin');
  const log = join(root, 'commands.ndjson');
  const sentinel = join(root, 'author-data.txt');
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(sentinel, 'author data must remain unchanged\n');
  for (const command of ['sudo', 'df']) {
    const path = join(bin, command);
    await writeFile(
      path,
      `#!${process.execPath}\n` +
        String.raw`
const fs = require('node:fs');
const path = require('node:path');
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CI_DISK_TEST_LOG, JSON.stringify({ command, args }) + '\n');
if (command === 'sudo') {
  const directories = ['/usr/share/dotnet', '/usr/local/lib/android', '/opt/ghc'];
  const expected = ['-n', 'rm', '-rf', '--one-file-system', '--'];
  if (args.length !== 6 || !expected.every((value, index) => args[index] === value) || !directories.includes(args[5])) {
    process.stderr.write('MOCK_UNSAFE_SUDO_ARGUMENTS\n');
    process.exit(81);
  }
  // Record only: this mock never executes sudo, rm or any supplied command.
  process.exit(process.env.CI_DISK_TEST_SUDO_FAIL === 'true' ? 9 : 0);
}
if (args.includes('-B1')) {
  if (process.env.CI_DISK_TEST_DF_FAIL === 'true') process.exit(7);
  process.stdout.write(process.env.CI_DISK_TEST_DF_OUTPUT ?? 'Avail\n21474836480\n');
} else process.stdout.write('mock disk summary\n');
`,
    );
    await chmod(path, 0o755);
  }
  async function run(
    overrides: Record<string, string> = {},
    args: string[] = [],
  ) {
    const result = await new Promise<{
      code: number;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      execFile(
        '/bin/bash',
        [script, ...args],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            GITHUB_ACTIONS: 'true',
            RUNNER_ENVIRONMENT: 'github-hosted',
            RUNNER_OS: 'Linux',
            CI_DISK_TEST_LOG: log,
            CI_DISK_TEST_SUDO_FAIL: 'false',
            CI_DISK_TEST_DF_FAIL: 'false',
            CI_DISK_TEST_DF_OUTPUT: `Avail\n${minimumFreeBytes}\n`,
            BASH_ENV: '/dev/null',
            ENV: '/dev/null',
            ...overrides,
          },
          timeout: 5_000,
          maxBuffer: 256 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ code: 0, stdout, stderr });
          } else if (typeof error.code === 'number') {
            resolve({ code: error.code, stdout, stderr });
          } else {
            reject(error);
          }
        },
      );
    });
    const calls = (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
    expect(await readFile(sentinel, 'utf8')).toBe(
      'author data must remain unchanged\n',
    );
    return { ...result, calls };
  }
  return { root, run };
}

describe('hosted CI disk preparation', () => {
  it.each([
    { name: 'GITHUB_ACTIONS', value: 'false' },
    { name: 'RUNNER_ENVIRONMENT', value: 'self-hosted' },
    { name: 'RUNNER_OS', value: 'Windows' },
  ])(
    'skips without invoking tools when the hosted guard is absent: %j',
    async (environment) => {
      const { run } = await fixture();
      const result = await run({ [environment.name]: environment.value });
      expect(result.code).toBe(0);
      expect(result.stdout + result.stderr).toMatch(/skip|略過|跳過/iu);
      expect(result.calls).toEqual([]);
    },
  );

  it('cleans only the fixed SDK allowlist and checks free bytes after cleanup', async () => {
    const { run } = await fixture();
    const result = await run();
    expect(result.code).toBe(0);
    const expected: string[] = [];
    for (const path of sdkDirectories) {
      const metadata = await lstat(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!metadata || metadata.isDirectory()) expected.push(path);
    }
    expect(
      result.calls
        .filter((call) => call.command === 'sudo')
        .map((call) => call.args),
    ).toEqual(
      expected.map((path) => [
        '-n',
        'rm',
        '-rf',
        '--one-file-system',
        '--',
        path,
      ]),
    );
    const diskChecks = result.calls.filter((call) => call.command === 'df');
    expect(diskChecks.filter((call) => call.args.includes('-B1'))).toHaveLength(
      1,
    );
    for (const call of diskChecks)
      expect([
        ['-h', '/'],
        ['-i', '/'],
        ['-B1', '--output=avail', '/'],
      ]).toContainEqual(call.args);
    expect(
      result.calls.findIndex((call) => call.args.includes('-B1')),
    ).toBeGreaterThan(
      result.calls.map((call) => call.command).lastIndexOf('sudo'),
    );
    expect(result.calls.at(-1)?.command).toBe('df');
  });

  it('refuses disk space below the fixed 20 GiB minimum', async () => {
    const { run } = await fixture();
    const result = await run({
      CI_DISK_TEST_DF_OUTPUT: `Avail\n${minimumFreeBytes - 1}\n`,
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('CI_DOCKER_DISK_LOW');
    expect(result.calls.some((call) => call.command === 'df')).toBe(true);
  });

  it('interprets the available byte count as decimal when it has leading zeroes', async () => {
    const { run } = await fixture();
    const result = await run({
      CI_DISK_TEST_DF_OUTPUT: `Avail\n000${minimumFreeBytes}\n`,
    });
    expect(result.code).toBe(0);
  });

  it('fails when the mocked privileged cleanup fails', async () => {
    const { run } = await fixture();
    const result = await run({ CI_DISK_TEST_SUDO_FAIL: 'true' });
    expect(result.code).not.toBe(0);
    expect(result.calls.some((call) => call.command === 'sudo')).toBe(true);
  });

  it('fails when the free-space command fails', async () => {
    const { run } = await fixture();
    const result = await run({ CI_DISK_TEST_DF_FAIL: 'true' });
    expect(result.code).not.toBe(0);
    expect(result.calls.some((call) => call.command === 'df')).toBe(true);
  });

  it.each([
    '',
    'Avail\nunknown\n',
    'Avail\n-1\n',
    'Avail\n1\n999999999999\n',
    `Space\n${minimumFreeBytes}\n`,
    `${minimumFreeBytes}\n`,
    'Avail\n9999999999999999999\n',
  ])('rejects malformed free-space output: %j', async (output) => {
    const { run } = await fixture();
    const result = await run({ CI_DISK_TEST_DF_OUTPUT: output });
    expect(result.code).not.toBe(0);
  });

  it.each([{ prefix: ['--path'] }, { prefix: [] }])(
    'does not accept an arbitrary cleanup path with argument prefix %j',
    async ({ prefix }) => {
      const { root, run } = await fixture();
      const result = await run({}, [...prefix, root]);
      expect(result.code).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'CI_DISK_ARGUMENT_INVALID',
      );
      expect(result.calls).toEqual([]);
    },
  );
});
