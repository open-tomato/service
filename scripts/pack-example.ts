/**
 * Pack for the example: packs `@open-tomato/service` and
 * `@open-tomato/service-logger` the way `scripts/pack.ts` does, staged with
 * their `workspace:` ranges filled in, and writes each into
 * `examples/next-hello/.packs/` under a name without its version, so the
 * example's `file:` dependencies keep pointing at the same path across
 * releases.
 *
 * A tarball with a problem `scripts/pack.ts` names, such as a missing
 * `dist/`, is not written: the script prints the problems and exits 1.
 *
 * When the example has a `bun.lock`, the script also writes each tarball's
 * hash into it. bun pins a `file:` tarball by its SHA-512, so a core packed
 * from changed files would otherwise fail `bun install --frozen-lockfile`
 * with an integrity error.
 *
 * Run as `bun run scripts/pack-example.ts`, after `bun run build`, then
 * `bun install` inside `examples/next-hello/`.
 */

import type { LegalFiles, WorkspaceVersions } from './pack';

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { packPackage, readLegalFiles, readWorkspaceVersions, REPO_ROOT, tarballProblems } from './pack';

/** The package folders, under `packages/`, that the example installs from tarballs. */
export const EXAMPLE_PACKAGES = ['service', 'service-logger'] as const;

/** Where the example's tarballs go, relative to the repository root. */
export const EXAMPLE_PACKS_DIR = join('examples', 'next-hello', '.packs');

/** The example's lockfile, relative to the repository root, which pins each tarball's hash. */
export const EXAMPLE_LOCKFILE = join('examples', 'next-hello', 'bun.lock');

/** One tarball the example installs: the package it holds and where it was written. */
export interface ExamplePack {
  readonly name: string;
  readonly version: string;
  readonly path: string;
}

/** What {@link packExample} packs, and where. */
export interface PackExampleOptions {
  /** The repository root, which holds `packages/`, `LICENSE` and `NOTICE`. */
  readonly root?: string;
  /** Where the tarballs are written; created when missing. */
  readonly outDir?: string;
  /** The package folders, under `packages/`, to pack. */
  readonly packages?: readonly string[];
}

/**
 * The tarball name a package is written under: its name with the scope's
 * `@` dropped and the `/` as a `-`, and no version, the way `bun pm pack`
 * names it but for the version.
 *
 * @param name - A package name, scoped or not.
 * @returns The file name, ending in `.tgz`.
 */
export function stableTarballName(name: string): string {
  return `${name.replace(/^@/, '').replace('/', '-')}.tgz`;
}

/**
 * The integrity `bun.lock` records for a tarball: `sha512-` and the SHA-512
 * of its bytes in base64.
 *
 * @param bytes - The tarball's bytes.
 * @returns The integrity string.
 */
export function tarballIntegrity(bytes: Uint8Array): string {
  const digest = new Bun.CryptoHasher('sha512').update(bytes)
    .digest('base64');
  return `sha512-${digest}`;
}

/** Escapes the characters a regular expression reads as syntax. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns `lock` with the hash of `name`'s tarball entry replaced by
 * `integrity`. Only the entry that resolves `name` from its
 * {@link stableTarballName} changes, so an entry resolved from npm and every
 * other line keep their bytes.
 *
 * @param lock - The text of a `bun.lock`.
 * @param name - The package whose tarball was packed.
 * @param integrity - The tarball's {@link tarballIntegrity}.
 * @returns The new lockfile text; `lock` itself is left as it was.
 * @throws When `lock` has no entry for `name` from its tarball.
 */
export function withLockIntegrity(lock: string, name: string, integrity: string): string {
  const pkg = escapeRegExp(name);
  const tarball = escapeRegExp(stableTarballName(name));
  const entry = new RegExp(`^(\\s*"${pkg}": \\["${pkg}@[^"]*${tarball}",.*")sha512-[A-Za-z0-9+/]+={0,2}("\\],?)$`, 'm');
  if (!entry.test(lock)) {
    throw new Error(`the example's bun.lock has no entry for ${name} from ${stableTarballName(name)}`);
  }
  return lock.replace(entry, (_match, head: string, tail: string) => `${head}${integrity}${tail}`);
}

/**
 * The example's lockfile with each tarball's hash written in, or `undefined`
 * when the example has no lockfile, since `bun install` then writes one.
 */
function relockedExample(lockPath: string, tarballs: readonly { readonly name: string; readonly path: string }[]): string | undefined {
  if (!existsSync(lockPath)) return undefined;
  return tarballs.reduce(
    (lock, { name, path }) => withLockIntegrity(lock, name, tarballIntegrity(readFileSync(path))),
    readFileSync(lockPath, 'utf8'),
  );
}

/**
 * Packs each package into `outDir` under its {@link stableTarballName},
 * replacing a tarball an earlier run wrote there, and writes each tarball's
 * hash into the example's lockfile when it has one. Every package is packed
 * and checked, and the new lockfile worked out, before anything is written,
 * so a run that fails leaves `outDir` and the lockfile as they were.
 *
 * @param options - The root, the output folder and the packages.
 * @returns One entry per package, in the order given.
 * @throws When a tarball has a problem, the message naming every one, or
 *   when the lockfile has no entry for a packed package's tarball.
 */
export function packExample(options: PackExampleOptions = {}): ExamplePack[] {
  const root = options.root ?? REPO_ROOT;
  const outDir = options.outDir ?? join(root, EXAMPLE_PACKS_DIR);
  const packages = options.packages ?? EXAMPLE_PACKAGES;
  const legal: LegalFiles = readLegalFiles(root);
  const versions: WorkspaceVersions = readWorkspaceVersions(root);
  mkdirSync(outDir, { recursive: true });
  const scratch = mkdtempSync(join(outDir, '.pack-example-'));
  try {
    const packed = packages.map((pkg) => {
      const { path, packed: tarball } = packPackage(join(root, 'packages', pkg), scratch, versions);
      const label = `${tarball.manifest.name}@${tarball.manifest.version}`;
      return { path, label, manifest: tarball.manifest, problems: tarballProblems(tarball, legal, versions) };
    });
    const problems = packed.flatMap(({ label, problems: found }) => found.map((problem) => `${label}: ${problem}`));
    if (problems.length > 0) {
      throw new Error(`refusing to write the example's tarballs:\n${problems.join('\n')}`);
    }
    const lockPath = join(root, EXAMPLE_LOCKFILE);
    const lock = relockedExample(lockPath, packed.map(({ path, manifest }) => ({ name: manifest.name, path })));
    const written = packed.map(({ path, manifest }) => {
      const target = join(outDir, stableTarballName(manifest.name));
      renameSync(path, target);
      return { name: manifest.name, version: manifest.version, path: target };
    });
    if (lock !== undefined) writeFileSync(lockPath, lock);
    return written;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    for (const pack of packExample()) {
      console.log(`${pack.name}@${pack.version}: ${pack.path}`);
    }
    if (existsSync(join(REPO_ROOT, EXAMPLE_LOCKFILE))) {
      console.log(`${EXAMPLE_LOCKFILE}: tarball hashes written`);
    }
  } catch (error) {
    console.error(error instanceof Error
      ? error.message
      : String(error));
    process.exit(1);
  }
}
