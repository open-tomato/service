/** The Node side of the core's git detector: a `git` runner on `node:child_process`, and the detector built on it. */
import type { IdentityDetector } from '@open-tomato/service';
import type { GitRunner } from '@open-tomato/service/detectors';

import { execFile } from 'node:child_process';

import { gitDetector } from '@open-tomato/service/detectors';

/** How long one `git` call may run before it is killed and answers `undefined`. */
export const GIT_TIMEOUT_MS = 1500;

/** Options for {@link createGitRunner}; the defaults are what {@link gitRunner} uses. */
export interface GitRunnerOptions {
  /** The program to run. Defaults to `git`, looked up on `PATH`. */
  command?: string;
  /** The working directory. Defaults to the process's own. */
  cwd?: string;
  /** Milliseconds before the call is killed. Defaults to {@link GIT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Makes a {@link GitRunner} that runs `command` with `args` through `execFile`, with no shell, and
 * resolves its stdout trimmed. It never rejects: a missing program, a non-zero exit or a timeout
 * resolves `undefined`.
 *
 * @param options - The program, working directory and timeout; each has a default.
 * @returns The runner.
 */
export function createGitRunner(options: GitRunnerOptions = {}): GitRunner {
  const { command = 'git', cwd, timeoutMs = GIT_TIMEOUT_MS } = options;
  return (args) => new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { cwd, timeout: timeoutMs, shell: false, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        resolve(error
          ? undefined
          : stdout.trim());
      },
    );
  });
}

/** Runs `git` in the process's working directory, with a 1500 ms timeout and no shell. */
export const gitRunner: GitRunner = createGitRunner();

/**
 * The ready `git` detector: the core's `gitDetector` over {@link gitRunner}. List it in
 * `identity.detectors` to take `revision` from the checked-out commit.
 *
 * @example
 * ```ts
 * import { createService, git } from '@open-tomato/service-express';
 *
 * await createService({
 *   serviceId: 'orders',
 *   identity: { detectors: [git] },
 *   register: () => {},
 * });
 * ```
 */
export const git: IdentityDetector = gitDetector(gitRunner);
