import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { REPO_ROOT } from './pack';
import {
  EXAMPLE_LOCKFILE,
  EXAMPLE_PACKAGES,
  EXAMPLE_PACKS_DIR,
  exampleBuildCommand,
  exampleInstallLine,
  packExample,
  stableTarballName,
  tarballIntegrity,
  withLockIntegrity,
} from './pack-example';

const LICENSE = 'fixture license';
const NOTICE = 'fixture notice';

const INSTALL_LINE = 'cache="$(mktemp -d)" && (cd examples/next-hello && BUN_INSTALL_CACHE_DIR="$cache" bun install --frozen-lockfile --force); rm -rf "$cache"';

const OLD_SERVICE_HASH = 'sha512-oldServiceHash==';
const OLD_LOGGER_HASH = 'sha512-oldLoggerHash==';

/**
 * A bun.lock cut down to what the hash rewrite reads: a workspace line that
 * names the tarball, the two tarball entries, and one entry from npm.
 */
function lockText(serviceHash: string, loggerHash: string): string {
  return [
    '{',
    '  "lockfileVersion": 1,',
    '  "workspaces": {',
    '    "": {',
    '      "dependencies": {',
    '        "@open-tomato/service": "file:.packs/open-tomato-service.tgz",',
    '      },',
    '    },',
    '  },',
    '  "packages": {',
    `    "@open-tomato/service": ["@open-tomato/service@.packs/open-tomato-service.tgz", { "dependencies": { "zod": "^4.6.7" } }, "${serviceHash}"],`,
    '',
    `    "@open-tomato/service-logger": ["@open-tomato/service-logger@.packs/open-tomato-service-logger.tgz", { "dependencies": { "@open-tomato/service": "^2.1.0" } }, "${loggerHash}"],`,
    '',
    '    "zod": ["zod@4.6.7", "", {}, "sha512-npmHashStaysAsItIs=="],',
    '  }',
    '}',
    '',
  ].join('\n');
}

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
    expect(EXAMPLE_LOCKFILE).toBe(join('examples', 'next-hello', 'bun.lock'));
  });
});

describe('exampleInstallLine', () => {
  test('installs the example from an empty cache folder, replacing the core, and removes the folder', () => {
    expect(exampleInstallLine()).toBe(INSTALL_LINE);
  });

  test('is the line the example README gives', () => {
    const readme = readFileSync(join(REPO_ROOT, 'examples', 'next-hello', 'README.md'), 'utf8');

    expect(readme.split('\n')).toContain(INSTALL_LINE);
  });
});

describe('exampleBuildCommand', () => {
  test('builds each example package with turbo\'s cache off', () => {
    expect(exampleBuildCommand()).toEqual([
      'bun',
      'run',
      'build',
      '--force',
      '--filter=./packages/service',
      '--filter=./packages/service-logger',
    ]);
  });
});

describe('tarballIntegrity', () => {
  test('is the SHA-512 of the bytes in base64, the form bun.lock records', () => {
    // `printf '' | openssl dgst -sha512 -binary | base64` prints this hash.
    expect(tarballIntegrity(new Uint8Array())).toBe(
      'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
    );
  });
});

describe('withLockIntegrity', () => {
  test('rewrites the hash of the named package tarball entry and no other line', () => {
    // Arrange
    const before = lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH);

    // Act
    const after = withLockIntegrity(before, '@open-tomato/service', 'sha512-newServiceHash==');

    // Assert
    expect(after).toBe(lockText('sha512-newServiceHash==', OLD_LOGGER_HASH));
  });

  test('leaves an entry resolved from npm alone and names the missing tarball entry', () => {
    const fromNpm = '    "@open-tomato/service": ["@open-tomato/service@2.1.0", "", {}, "sha512-fromNpm=="],\n';

    expect(() => withLockIntegrity(fromNpm, '@open-tomato/service', 'sha512-new==')).toThrow(
      'the example\'s bun.lock has no entry for @open-tomato/service from open-tomato-service.tgz',
    );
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
    const { packs } = packExample({ root });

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
    const { packs } = packExample({ root, packages: ['service'] });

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

  test('writes each tarball hash into the example lockfile', () => {
    // Arrange
    const lockPath = join(root, EXAMPLE_LOCKFILE);
    mkdirSync(join(root, 'examples', 'next-hello'), { recursive: true });
    writeFileSync(lockPath, lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH));

    // Act
    packExample({ root });

    // Assert
    const serviceHash = tarballIntegrity(readFileSync(join(outDir, 'open-tomato-service.tgz')));
    const loggerHash = tarballIntegrity(readFileSync(join(outDir, 'open-tomato-service-logger.tgz')));
    expect(readFileSync(lockPath, 'utf8')).toBe(lockText(serviceHash, loggerHash));
  });

  test('tells a lockfile whose hashes changed from one that kept them', () => {
    // Arrange
    const lockPath = join(root, EXAMPLE_LOCKFILE);
    mkdirSync(join(root, 'examples', 'next-hello'), { recursive: true });
    writeFileSync(lockPath, lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH));

    // Act: the second run packs the same files, the third a changed core.
    const first = packExample({ root });
    const same = packExample({ root });
    writeFileSync(join(root, 'packages', 'service', 'dist', 'index.js'), 'export const changed = true;\n');
    const changed = packExample({ root });

    // Assert
    expect([first.lockfile, same.lockfile, changed.lockfile]).toEqual(['changed', 'unchanged', 'changed']);
  });

  test('refuses a lockfile with no entry for a packed package, and writes neither tarball nor lockfile', () => {
    // Arrange: the lockfile names the core's tarball only.
    const lockPath = join(root, EXAMPLE_LOCKFILE);
    mkdirSync(outDir, { recursive: true });
    const coreOnly = lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH)
      .split('\n')
      .filter((line) => !line.includes('"@open-tomato/service-logger"'))
      .join('\n');
    writeFileSync(lockPath, coreOnly);

    // Act and assert
    expect(() => packExample({ root })).toThrow(
      'the example\'s bun.lock has no entry for @open-tomato/service-logger from open-tomato-service-logger.tgz',
    );
    expect(readdirSync(outDir)).toEqual([]);
    expect(readFileSync(lockPath, 'utf8')).toBe(coreOnly);
  });

  test('writes no lockfile when the example has none, since bun install will', () => {
    const { lockfile } = packExample({ root });

    expect(lockfile).toBe('absent');
    expect(existsSync(join(root, EXAMPLE_LOCKFILE))).toBe(false);
  });

  test('packs into a caller-chosen folder when one is given', () => {
    const elsewhere = join(root, 'elsewhere');

    const { packs } = packExample({ root, outDir: elsewhere, packages: ['service'] });

    expect(packs.map((pack) => pack.path)).toEqual([join(elsewhere, 'open-tomato-service.tgz')]);
    expect(existsSync(outDir)).toBe(false);
  });

  describe('run as a script', () => {
    /**
     * Runs a copy of the script from `<root>/scripts`, so its root is the
     * fixture, with `build` as the root's build script.
     */
    function runScript(build: string): { exitCode: number | null; stdout: string; stderr: string } {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      for (const file of ['pack.ts', 'pack-example.ts']) {
        copyFileSync(join(import.meta.dir, file), join(root, 'scripts', file));
      }
      writeFileSync(join(root, 'build.ts'), build);
      writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { build: 'bun build.ts' } }));
      const proc = Bun.spawnSync(['bun', join(root, 'scripts', 'pack-example.ts')], { cwd: tmpdir(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    }

    beforeEach(() => {
      mkdirSync(join(root, 'examples', 'next-hello'), { recursive: true });
      writeFileSync(join(root, EXAMPLE_LOCKFILE), lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH));
    });

    test('packs what the build wrote, and prints the install line after a new hash only', () => {
      // Arrange
      const build = 'await Bun.write(\'packages/service/dist/index.js\', \'export const fresh = true;\\n\');\n';

      // Act
      const first = runScript(build);
      const second = runScript(build);

      // Assert
      expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
      expect(run(['tar', '-xOzf', join(outDir, 'open-tomato-service.tgz'), 'package/dist/index.js'])).toBe('export const fresh = true;\n');
      expect(first.stdout.split('\n')).toContain(INSTALL_LINE);
      expect(second.stdout).toContain('open-tomato-service.tgz');
      expect(second.stdout).not.toContain('bun install');
    });

    test('exits 1 and packs nothing when the build fails', () => {
      // Act
      const { exitCode, stdout, stderr } = runScript('process.exit(3);\n');

      // Assert
      expect(exitCode).toBe(1);
      expect(stderr).toContain('exited 3, so nothing was packed');
      expect(stdout).not.toContain('bun install');
      expect(existsSync(outDir)).toBe(false);
      expect(readFileSync(join(root, EXAMPLE_LOCKFILE), 'utf8')).toBe(lockText(OLD_SERVICE_HASH, OLD_LOGGER_HASH));
    });
  });
});
