import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { createGitRunner, git, GIT_TIMEOUT_MS, gitRunner } from '../src/git.js';
import * as entry from '../src/index.js';

/** A directory outside any git work tree, removed after the suite. */
const outside = mkdtempSync(join(tmpdir(), 'service-mcp-git-'));

afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

/** Environment reader that answers nothing; the git detector reads none. */
const noEnv = (): undefined => undefined;

describe('createGitRunner', () => {
  it('resolves the trimmed stdout of a git call that succeeds (control for the failure cases)', async () => {
    const head = await createGitRunner()(['rev-parse', 'HEAD']);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('resolves undefined when git exits non-zero, outside a work tree', async () => {
    const run = createGitRunner({ cwd: outside });
    expect(await run(['rev-parse', 'HEAD'])).toBeUndefined();
  });

  it('resolves undefined when the program is missing', async () => {
    const run = createGitRunner({ command: 'git-not-installed-service-mcp' });
    expect(await run(['rev-parse', 'HEAD'])).toBeUndefined();
  });

  it('resolves undefined when the call outlives its timeout', async () => {
    const run = createGitRunner({ command: process.execPath, timeoutMs: 100 });
    const started = Date.now();
    expect(await run(['-e', 'setTimeout(() => {}, 5000)'])).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('runs with no shell, so shell syntax reaches the program as a literal argument', async () => {
    const run = createGitRunner({ command: process.execPath });
    expect(await run(['-e', 'console.log(process.argv[1])', '$HOME; echo x'])).toBe('$HOME; echo x');
  });

  it('times out after 1500 ms by default', () => {
    expect(GIT_TIMEOUT_MS).toBe(1500);
  });
});

describe('git detector', () => {
  it('answers the checked-out commit as the revision', async () => {
    expect(await git(noEnv)).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{40}(-dirty)?$/) });
  });

  it('answers nothing when its runner fails', async () => {
    const { gitDetector } = await import('@open-tomato/service/detectors');
    expect(await gitDetector(createGitRunner({ cwd: outside }))(noEnv)).toBeUndefined();
  });

  it('is named git, the name a skipped detector is warned under', () => {
    expect(git.name).toBe('git');
  });
});

describe('package entry', () => {
  it('exports the runner and the ready detector', () => {
    expect(entry.git).toBe(git);
    expect(entry.gitRunner).toBe(gitRunner);
  });
});
