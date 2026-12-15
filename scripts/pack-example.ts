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
 * Run as `bun run scripts/pack-example.ts`, after `bun run build`, then
 * `bun install` inside `examples/next-hello/`.
 */

import type { LegalFiles, WorkspaceVersions } from './pack';

import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { packPackage, readLegalFiles, readWorkspaceVersions, REPO_ROOT, tarballProblems } from './pack';

/** The package folders, under `packages/`, that the example installs from tarballs. */
export const EXAMPLE_PACKAGES = ['service', 'service-logger'] as const;

/** Where the example's tarballs go, relative to the repository root. */
export const EXAMPLE_PACKS_DIR = join('examples', 'next-hello', '.packs');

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
 * Packs each package into `outDir` under its {@link stableTarballName},
 * replacing a tarball an earlier run wrote there. Every package is packed
 * and checked before any is written, so a run that fails leaves `outDir`
 * as it was.
 *
 * @param options - The root, the output folder and the packages.
 * @returns One entry per package, in the order given.
 * @throws When a tarball has a problem; the message names every one.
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
    return packed.map(({ path, manifest }) => {
      const target = join(outDir, stableTarballName(manifest.name));
      renameSync(path, target);
      return { name: manifest.name, version: manifest.version, path: target };
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    for (const pack of packExample()) {
      console.log(`${pack.name}@${pack.version}: ${pack.path}`);
    }
  } catch (error) {
    console.error(error instanceof Error
      ? error.message
      : String(error));
    process.exit(1);
  }
}
