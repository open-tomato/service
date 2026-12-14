/** The git detector: the checked-out commit as the revision, marked when tracked files changed. */
import type { IdentityDetector, IdentityFields } from '../identity.js';

/**
 * Runs `git` with `args` and resolves its stdout trimmed, or `undefined` when git is missing or the
 * command fails. The caller owns the process: the core starts none.
 *
 * @param args - The arguments after `git`, such as `['rev-parse', 'HEAD']`.
 * @returns The trimmed stdout, or `undefined`.
 */
export type GitRunner = (args: readonly string[]) => Promise<string | undefined>;

/** The arguments that print the checked-out commit. */
const REV_PARSE_HEAD: readonly string[] = ['rev-parse', 'HEAD'];

/** The arguments that list changed tracked files, leaving untracked ones out. */
const STATUS_TRACKED: readonly string[] = ['status', '--porcelain', '--untracked-files=no'];

/**
 * Makes a detector that answers `git rev-parse HEAD` as `revision`, with `-dirty` appended when
 * `git status --porcelain --untracked-files=no` prints anything. It answers nothing when `run`
 * resolves `undefined` for the commit, as it does when git is missing.
 *
 * @param run - Runs git; the adapter or the service supplies it, since the core starts no process.
 * @returns The detector, named `git` in a skipped detector's `warn` line.
 *
 * @example
 * ```ts
 * import { execFile } from 'node:child_process';
 * import { promisify } from 'node:util';
 * import { gitDetector } from '@open-tomato/service/detectors';
 *
 * const exec = promisify(execFile);
 * const git = gitDetector(async (args) => {
 *   try {
 *     return (await exec('git', [...args])).stdout.trim();
 *   } catch {
 *     return undefined;
 *   }
 * });
 * ```
 */
export function gitDetector(run: GitRunner): IdentityDetector {
  async function git(): Promise<Partial<IdentityFields> | undefined> {
    const head = (await run(REV_PARSE_HEAD))?.trim();
    if (head === undefined || head === '') return undefined;
    const changed = (await run(STATUS_TRACKED))?.trim();
    return {
      revision: changed === undefined || changed === ''
        ? head
        : `${head}-dirty`,
    };
  }
  return git;
}
