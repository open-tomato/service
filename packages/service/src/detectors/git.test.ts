import type { GitRunner } from './git.js';

import { describe, expect, it } from 'vitest';

import { gitDetector } from './git.js';

/** Never read: the git detector reads no variable. */
const noEnv = (): string | undefined => undefined;

/**
 * A runner that answers like git would over a tree whose `rev-parse HEAD` prints `head` and whose
 * full `status --porcelain` prints `status`. Untracked lines (`??`) are dropped when the call asks
 * for `--untracked-files=no`, as git drops them.
 */
function stubRunner(head: string | undefined, status: string, calls: string[][] = []): GitRunner {
  return async (args) => {
    calls.push([...args]);
    if (head === undefined) return undefined;
    if (args[0] === 'rev-parse') return head;
    if (args[0] === 'status') {
      const lines = status.split('\n').filter((line) => line !== '');
      const kept = args.includes('--untracked-files=no')
        ? lines.filter((line) => !line.startsWith('??'))
        : lines;
      return kept.join('\n');
    }
    return undefined;
  };
}

describe('gitDetector', () => {
  it('answers the commit as revision for a clean tree', async () => {
    const calls: string[][] = [];
    expect(await gitDetector(stubRunner('9f1c2ab', '', calls))(noEnv)).toEqual({ revision: '9f1c2ab' });
    expect(calls).toEqual([['rev-parse', 'HEAD'], ['status', '--porcelain', '--untracked-files=no']]);
  });

  it('appends -dirty for a dirty tracked tree', async () => {
    const detector = gitDetector(stubRunner('9f1c2ab', ' M src/index.ts'));
    expect(await detector(noEnv)).toEqual({ revision: '9f1c2ab-dirty' });
  });

  it('appends no -dirty for untracked-only output', async () => {
    const detector = gitDetector(stubRunner('9f1c2ab', '?? scratch.txt'));
    expect(await detector(noEnv)).toEqual({ revision: '9f1c2ab' });
  });

  it('control: the same untracked-only tree reads as changed without --untracked-files=no', async () => {
    const run = stubRunner('9f1c2ab', '?? scratch.txt');
    expect(await run(['status', '--porcelain'])).toBe('?? scratch.txt');
  });

  it('trims a trailing newline from the commit and the status', async () => {
    const run: GitRunner = async (args) => args[0] === 'rev-parse'
      ? '9f1c2ab\n'
      : '\n';
    expect(await gitDetector(run)(noEnv)).toEqual({ revision: '9f1c2ab' });
  });

  it('answers nothing when the runner reports git missing', async () => {
    const calls: string[][] = [];
    expect(await gitDetector(stubRunner(undefined, '', calls))(noEnv)).toBeUndefined();
    expect(calls).toEqual([['rev-parse', 'HEAD']]);
  });

  it('keeps the clean commit when status cannot run', async () => {
    const run: GitRunner = async (args) => args[0] === 'rev-parse'
      ? '9f1c2ab'
      : undefined;
    expect(await gitDetector(run)(noEnv)).toEqual({ revision: '9f1c2ab' });
  });

  it('is named git, for the warn line of a skipped detector', () => {
    expect(gitDetector(stubRunner('9f1c2ab', '')).name).toBe('git');
  });
});
