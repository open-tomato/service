import type { DeployInput, InputSource, TagClone } from './input.js';
import type { Command, Runner } from './runner.js';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ask, cutShort } from './checks/reply.js';
import { gitCommand } from './commands.js';

/** The time limit of the fetch: 3 minutes. */
export const FETCH_TIMEOUT_MS = 180_000;

/** What {@link withTagClone} fetches, and who hears of a folder that stays. The tag and the URL are not checked again. */
export interface TagCloneOptions extends Pick<DeployInput, 'tag' | 'repoUrl'> {
  /** The operator's environment, which the fetch takes `GIT_AUTH_TOKEN` from. */
  readonly env: InputSource['env'];
  /** Gets the path of the clone's folder when it could not be removed. */
  readonly onLeftover: (folder: string) => void;
}

/** Fetches the tag into `folder`, or gives the reason why it is not there. The reason quotes no output. */
async function fetchTag(run: Runner, folder: string, { tag, repoUrl, env }: TagCloneOptions): Promise<string | undefined> {
  const failure = async (command: Command, asked: string, otherwise: string) => {
    const reply = await ask(run, command);
    return reply.result.exitCode === 0
      ? undefined
      : cutShort(reply, asked) ?? otherwise;
  };

  const ref = `refs/tags/${tag}`;
  const init = gitCommand(['init'], { cwd: folder });
  const fetch = gitCommand(['fetch', '--depth', '1', repoUrl, `${ref}:${ref}`], {
    cwd: folder,
    timeoutMs: FETCH_TIMEOUT_MS,
    login: { repoUrl, env },
  });
  return await failure(init, 'git', 'git could not make a repo in the folder for the clone')
    ?? await failure(fetch, 'the app\'s repo', 'the tag could not be fetched from the app\'s repo');
}

/**
 * Fetches a tag into a new temporary folder, runs a function with it, and removes
 * the folder again.
 *
 * @param run - Runs `git init` and the fetch.
 * @param options - The tag, its repo, the environment and who hears of a folder
 * that could not be removed.
 * @param use - Gets the clone's folder, or the reason why there is none. It runs
 * once either way, and the folder is there until it ends.
 * @returns What `use` gives, whether or not the folder could be removed.
 * @throws What `use` throws, with the folder removed too.
 *
 * @example
 * ```ts
 * const record = await withTagClone(run, { tag, repoUrl, env, onLeftover }, (onHost) => deploy({ ...options, onHost }));
 * ```
 */
export async function withTagClone<Result>(
  run: Runner,
  options: TagCloneOptions,
  use: (clone: TagClone) => Promise<Result>,
): Promise<Result> {
  let folder: string;
  try {
    // Made with mode 700.
    folder = await mkdtemp(join(tmpdir(), 'service-deploy-'));
  } catch {
    return use({ reason: 'this machine could not make a folder for the clone' });
  }

  let reason: string | undefined;
  try {
    reason = await fetchTag(run, folder, options);
    if (reason === undefined) return await use({ folder });
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => options.onLeftover(folder));
  }
  return use({ reason });
}
