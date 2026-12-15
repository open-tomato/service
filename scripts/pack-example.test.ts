import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { EXAMPLE_PACKAGES, EXAMPLE_PACKS_DIR, packExample, stableTarballName } from './pack-example';

const LICENSE = 'fixture license';
const NOTICE = 'fixture notice';

function run(command: readonly string[]): string {
  const proc = Bun.spawnSync([...command], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) throw new Error(`${command.join(' ')} exited ${proc.exitCode}`);
  return proc.stdout.toString();
}

/** Writes a publishable package under `<root>/packages/<dir>`; `built: false` leaves out its `dist/`. */
function writePackage(root: string, dir: string, manifest: Record<string, unknown>, built = true): void {
  const pkg = join(root, 'packages', dir);
  rmSync(pkg, { recursive: true, force: true });
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    type: 'module',
    files: ['dist', 'NOTICE'],
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
    ...manifest,
  }));
  writeFileSync(join(pkg, 'README.md'), `# ${dir}\n`);
  writeFileSync(join(pkg, 'LICENSE'), LICENSE);
  writeFileSync(join(pkg, 'NOTICE'), NOTICE);
  if (!built) return;
  mkdirSync(join(pkg, 'dist'));
  writeFileSync(join(pkg, 'dist', 'index.js'), 'export {};\n');
  writeFileSync(join(pkg, 'dist', 'index.d.ts'), 'export {};\n');
}

describe('stableTarballName', () => {
  test('drops the scope sign and the version that bun pm pack would add', () => {
    expect(stableTarballName('@open-tomato/service')).toBe('open-tomato-service.tgz');
    expect(stableTarballName('@open-tomato/service-logger')).toBe('open-tomato-service-logger.tgz');
    expect(stableTarballName('plain')).toBe('plain.tgz');
  });
});

describe('the example defaults', () => {
  test('pack the core and the logger into the example .packs folder', () => {
    expect(EXAMPLE_PACKAGES).toEqual(['service', 'service-logger']);
    expect(EXAMPLE_PACKS_DIR).toBe(join('examples', 'next-hello', '.packs'));
  });
});

describe('packExample', () => {
  let root: string;
  let outDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pack-example-test-'));
    outDir = join(root, 'examples', 'next-hello', '.packs');
    writeFileSync(join(root, 'LICENSE'), LICENSE);
    writeFileSync(join(root, 'NOTICE'), NOTICE);
    writePackage(root, 'service', { name: '@open-tomato/service', version: '2.1.0' });
    writePackage(root, 'service-logger', {
      name: '@open-tomato/service-logger',
      version: '2.1.0',
      dependencies: { '@open-tomato/service': 'workspace:^' },
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('writes each package under its stable name, with workspace ranges filled in', () => {
    // Act
    const packs = packExample({ root });

    // Assert
    expect(packs).toEqual([
      { name: '@open-tomato/service', version: '2.1.0', path: join(outDir, 'open-tomato-service.tgz') },
      { name: '@open-tomato/service-logger', version: '2.1.0', path: join(outDir, 'open-tomato-service-logger.tgz') },
    ]);
    expect(readdirSync(outDir).sort()).toEqual(['open-tomato-service-logger.tgz', 'open-tomato-service.tgz']);
    const logger = JSON.parse(run(['tar', '-xOzf', join(outDir, 'open-tomato-service-logger.tgz'), 'package/package.json'])) as {
      dependencies: Record<string, string>;
    };
    expect(logger.dependencies).toEqual({ '@open-tomato/service': '^2.1.0' });
  });

  test('replaces an earlier run tarball at the same path, so a version bump leaves no stale file', () => {
    // Arrange
    packExample({ root });
    writePackage(root, 'service', { name: '@open-tomato/service', version: '2.2.0' });

    // Act
    const packs = packExample({ root, packages: ['service'] });

    // Assert
    expect(packs).toEqual([{ name: '@open-tomato/service', version: '2.2.0', path: join(outDir, 'open-tomato-service.tgz') }]);
    expect(readdirSync(outDir).sort()).toEqual(['open-tomato-service-logger.tgz', 'open-tomato-service.tgz']);
    const service = JSON.parse(run(['tar', '-xOzf', join(outDir, 'open-tomato-service.tgz'), 'package/package.json'])) as {
      version: string;
    };
    expect(service.version).toBe('2.2.0');
  });

  test('refuses an unbuilt package and writes neither tarball', () => {
    // Arrange: the core is packable, the logger has no dist/.
    writePackage(root, 'service-logger', { name: '@open-tomato/service-logger', version: '2.1.0' }, false);

    // Act and assert
    expect(() => packExample({ root })).toThrow(
      '@open-tomato/service-logger@2.1.0: exports dist/index.d.ts, which the tarball lacks',
    );
    expect(readdirSync(outDir)).toEqual([]);
  });

  test('packs into a caller-chosen folder when one is given', () => {
    const elsewhere = join(root, 'elsewhere');

    const packs = packExample({ root, outDir: elsewhere, packages: ['service'] });

    expect(packs.map((pack) => pack.path)).toEqual([join(elsewhere, 'open-tomato-service.tgz')]);
    expect(existsSync(outDir)).toBe(false);
  });
});
