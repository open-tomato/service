import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { isStagedConflict, publishCommand } from './publish-package';

/** This repository's own image package. */
const BASE_IMAGE = join(import.meta.dir, '..', 'images', 'service-base');

describe('publishCommand', () => {
  test('publishes the tarball under its dist-tag, passing extra arguments through', () => {
    expect(publishCommand('/tmp/a.tgz', '2.0.0-next.3', ['--dry-run'])).toEqual([
      'npm',
      'publish',
      '/tmp/a.tgz',
      '--tag',
      'next',
      '--dry-run',
    ]);
  });
});

describe('isStagedConflict', () => {
  test('reads npm refusing a version it has already staged', () => {
    const stderr = [
      'npm error code E409',
      'npm error 409 Conflict - PUT https://registry.npmjs.org/@open-tomato%2fservice-express'
        + ' - Cannot publish over previously staged version "1.0.0".',
    ].join('\n');

    expect(isStagedConflict(stderr)).toBe(true);
  });

  test('leaves every other refusal a failure', () => {
    expect(isStagedConflict('npm error code E409\nnpm error 409 Conflict - PUT x - Scope not found')).toBe(false);
    expect(isStagedConflict('npm error code E403\nnpm error 403 Forbidden - You cannot publish over the previously published versions: 1.0.0.')).toBe(false);
    expect(isStagedConflict('npm error code EOTP')).toBe(false);
  });
});

describe('a run in a package folder', () => {
  let root: string;
  let npmLog: string;

  /** Writes a package that packs cleanly, so only the skip can keep it from `npm publish`. */
  function writePackage(folder: string, name: string): void {
    const dir = join(root, folder);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '1.2.3',
      type: 'module',
      exports: './dist/index.js',
      files: ['dist', 'NOTICE'],
    }));
    writeFileSync(join(dir, 'README.md'), '# Fixture\n');
    writeFileSync(join(dir, 'LICENSE'), 'fixture license\n');
    writeFileSync(join(dir, 'NOTICE'), 'fixture notice\n');
    writeFileSync(join(dir, 'dist', 'index.js'), 'export {};\n');
  }

  /**
   * Runs `../../scripts/publish-package.ts` in `folder`, as `rafa release publish` does: the
   * tree's own copy for a folder of the tree, the real script for an absolute path in this repository.
   */
  function publishIn(folder: string, extra: readonly string[] = []): { exitCode: number | null; stdout: string; stderr: string } {
    const proc = Bun.spawnSync([process.execPath, '../../scripts/publish-package.ts', ...extra], {
      cwd: resolve(root, folder),
      env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}`, NPM_LOG: npmLog },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'publish-test-'));
    npmLog = join(root, 'npm.log');
    mkdirSync(join(root, 'scripts'));
    ['publish-package.ts', 'pack.ts'].forEach((file) => cpSync(join(import.meta.dir, file), join(root, 'scripts', file)));
    writeFileSync(join(root, 'LICENSE'), 'fixture license\n');
    writeFileSync(join(root, 'NOTICE'), 'fixture notice\n');
    writePackage('packages/fixture', '@example/package-fixture');
    writePackage('images/fixture', '@example/image-fixture');
    mkdirSync(join(root, 'bin'));
    // One line per call; a call whose tarball is not on disk fails.
    writeFileSync(join(root, 'bin', 'npm'), '#!/bin/sh\necho "$*" >> "$NPM_LOG"\ntest -f "$2"\n');
    chmodSync(join(root, 'bin', 'npm'), 0o755);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function expectSkipped(run: { exitCode: number | null; stdout: string; stderr: string }): void {
    expect(run.stderr).toBe('');
    expect(run.stdout).toMatch(/^@example\/image-fixture@1\.2\.3: [^\n]*not published[^\n]*\n$/);
    expect(run.exitCode).toBe(0);
    expect(existsSync(npmLog)).toBe(false);
  }

  test('skips an image package with one line and never calls npm', () => {
    expectSkipped(publishIn('images/fixture'));
  });

  test('skips an image package that has no dist', () => {
    rmSync(join(root, 'images/fixture/dist'), { recursive: true });

    expectSkipped(publishIn('images/fixture'));
  });

  test('skips an image package under --dry-run', () => {
    expectSkipped(publishIn('images/fixture', ['--dry-run']));
  });

  test('skips the base image, run by the real script in its real folder', () => {
    const { name, version } = JSON.parse(readFileSync(join(BASE_IMAGE, 'package.json'), 'utf8')) as { name: string; version: string };

    const { exitCode, stdout, stderr } = publishIn(BASE_IMAGE);

    expect(name).toBe('@open-tomato/service-base');
    expect(stderr).toBe('');
    expect(stdout).toBe(`${name}@${version}: skipped, an image package is not published to npm\n`);
    expect(exitCode).toBe(0);
    expect(existsSync(npmLog)).toBe(false);
  });

  test('packs a package under packages/ and calls npm publish once with the tarball', () => {
    const { exitCode, stderr } = publishIn('packages/fixture');

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(readFileSync(npmLog, 'utf8')).toMatch(/^publish [^\n]*\/example-package-fixture-1\.2\.3\.tgz --tag latest\n$/);
  });
});
