import type { TagClone } from './input.js';
import type { Command, Runner } from './runner.js';
import type { TagCloneOptions } from './tag-clone.js';
import type { ScriptedAnswer } from '../tests/fake-runner.js';
import type { AddressInfo } from 'node:net';

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFakeRunner } from '../tests/fake-runner.js';

import { readTemplate } from './checks/template.js';
import { gitCommand } from './commands.js';
import { createRunner } from './runner.js';
import { withTagClone } from './tag-clone.js';

const TAG = 'v1.4.0';
const REPO = 'https://git.example.com/acme/orders.git';
const SECRET = 'fake-token-abcd';
const ENCODED = Buffer.from(`x-access-token:${SECRET}`).toString('base64');
/** Stands in what the fake git prints, and in no reason. */
const MARKER = 'fake-marker-abcd';
const INIT = ['init'];
const FETCH = ['fetch', '--depth', '1', REPO, `refs/tags/${TAG}:refs/tags/${TAG}`];
const TEMPLATE = readFileSync(new URL('../tests/fixtures/compose.yaml', import.meta.url), 'utf8');

/** The folder this machine's temporary files go to in a test, and nothing else does. */
let scratch: string;
/** The folders that were reported as left behind. */
let leftovers: string[];
const { TMPDIR } = process.env;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  process.env['TMPDIR'] = scratch;
  leftovers = [];
});

afterEach(() => {
  if (TMPDIR === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = TMPDIR;
  for (const folder of leftovers) chmodSync(join(folder, 'sealed'), 0o700);
  rmSync(scratch, { recursive: true });
});

function optionsWith(env: TagCloneOptions['env'] = {}): TagCloneOptions {
  return { tag: TAG, repoUrl: REPO, env, onLeftover: (folder) => leftovers.push(folder) };
}

function fakeGit({ init, fetch }: Readonly<Partial<Record<'init' | 'fetch', ScriptedAnswer['answer']>>> = {}) {
  return createFakeRunner([
    { when: 'git init', answer: init ?? {} },
    { when: 'git fetch', answer: fetch ?? {} },
  ]);
}

function folderOf(clone: TagClone): string {
  if ('reason' in clone) throw new Error(`there is no clone: ${clone.reason}`);
  return clone.folder;
}

/** Puts something into `folder` that a user other than root cannot remove. */
function seal(folder: string): void {
  mkdirSync(join(folder, 'sealed'));
  writeFileSync(join(folder, 'sealed', 'file'), '');
  chmodSync(join(folder, 'sealed'), 0o500);
}

describe('withTagClone', () => {
  it('fetches the tag alone, in a new folder that only this user can open', async () => {
    const modes: number[] = [];
    const look = ({ cwd = '' }: Command) => {
      modes.push(statSync(cwd).mode & 0o777);
      return {};
    };
    const git = fakeGit({ init: look, fetch: look });

    // A mask that takes nothing away, so the mode is the one that was asked for.
    const mask = process.umask(0);
    let folder: string;
    try {
      folder = await withTagClone(git.run, optionsWith(), async (clone) => folderOf(clone));
    } finally {
      process.umask(mask);
    }

    expect(dirname(folder)).toBe(scratch);
    expect(modes).toEqual([0o700, 0o700]);
    expect(git.calls).toStrictEqual([
      gitCommand(INIT, { cwd: folder }),
      gitCommand(FETCH, { cwd: folder, timeoutMs: 180_000 }),
    ]);
    expect(git.streamed).toEqual([]);
  });

  it('makes another folder for each run', async () => {
    const git = fakeGit();
    const run = () => withTagClone(git.run, optionsWith(), async (clone) => folderOf(clone));

    expect(await run()).not.toBe(await run());
  });

  it('gives the token to the fetch alone, and to no argument', async () => {
    const git = fakeGit();
    const env = { GIT_AUTH_TOKEN: SECRET, GIT_CONFIG_COUNT: '1' };

    const folder = await withTagClone(git.run, optionsWith(env), async (clone) => folderOf(clone));

    const [init, fetch] = git.calls;
    expect(fetch).toStrictEqual(gitCommand(FETCH, { cwd: folder, timeoutMs: 180_000, login: { repoUrl: REPO, env } }));
    expect(Object.values(fetch?.env ?? {})).toContain(`Authorization: Basic ${ENCODED}`);
    expect(init?.env).toHaveProperty('GIT_AUTH_TOKEN', undefined);
    for (const text of [SECRET, ENCODED]) {
      expect(JSON.stringify(init)).not.toContain(text);
      expect(JSON.stringify(git.calls.map(({ program, args }) => [program, ...args]))).not.toContain(text);
    }
  });

  it('keeps the folder while the function runs, and removes it before it gives the result', async () => {
    const git = fakeGit();
    let folder = '';

    const result = await withTagClone(git.run, optionsWith(), async (clone) => {
      folder = folderOf(clone);
      mkdirSync(join(folder, 'objects'));
      writeFileSync(join(folder, 'objects', 'pack'), 'read-only', { mode: 0o400 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(existsSync(folder)).toBe(true);
      return { exitCode: 1 };
    });

    expect(result).toEqual({ exitCode: 1 });
    expect(folder).not.toBe('');
    expect(readdirSync(scratch)).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  it('removes the folder after the function threw, and throws the same error', async () => {
    const error = new Error('the deploy broke');

    await expect(withTagClone(fakeGit().run, optionsWith(), async (clone) => {
      expect(existsSync(folderOf(clone))).toBe(true);
      throw error;
    })).rejects.toBe(error);

    expect(readdirSync(scratch)).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  it('removes the folder after a runner that broke its promise and threw', async () => {
    const { run } = createFakeRunner([{ when: 'git init' }]);

    await expect(withTagClone(run, optionsWith(), async () => 'unused')).rejects.toThrow('unscripted command: git fetch');

    expect(readdirSync(scratch)).toEqual([]);
  });

  const OUTPUT = { stdout: `${MARKER}\n`, stderr: `fatal: ${MARKER}\n` } as const;
  const TIMED_OUT = { ...OUTPUT, exitCode: 124 } as const;
  const NOT_STARTED = { exitCode: 127, stderr: 'git: could not be started (ENOENT)\n' } as const;

  it.each<[string, Parameters<typeof fakeGit>[0], readonly string[], string]>([
    ['git init fails', { init: { ...OUTPUT, exitCode: 128 } }, ['init'], 'git could not make a repo in the folder for the clone'],
    ['git init takes too long', { init: TIMED_OUT }, ['init'], 'git did not answer in time'],
    ['git is missing', { init: NOT_STARTED }, ['init'], 'git could not be started on this machine'],
    ['the fetch is refused', { fetch: { ...OUTPUT, exitCode: 128 } }, ['init', 'fetch'], 'the tag could not be fetched from the app\'s repo'],
    ['the fetch runs out of time', { fetch: TIMED_OUT }, ['init', 'fetch'], 'the app\'s repo did not answer in time'],
    ['the fetch is stopped', { fetch: { exitCode: 143, stderr: `${MARKER}\ngit: stopped by SIGTERM\n` } }, ['init', 'fetch'], 'git was stopped before it answered'],
  ])('gives a reason in place of a folder when %s', async (_when, answers, commands, reason) => {
    const git = fakeGit(answers);

    const seen = await withTagClone(git.run, optionsWith({ GIT_AUTH_TOKEN: SECRET }), async (clone) => ({ clone, left: readdirSync(scratch) }));

    // The folder is gone before the function runs, since nothing in it is of use.
    expect(seen).toStrictEqual({ clone: { reason }, left: [] });
    expect(git.calls.map(({ args }) => args[0])).toEqual(commands);
    expect(leftovers).toEqual([]);
  });

  it('gives a reason and runs no git when the folder cannot be made', async () => {
    const git = fakeGit();
    process.env['TMPDIR'] = join(scratch, 'no-such-folder');

    const clone = await withTagClone(git.run, optionsWith(), async (given) => given);

    expect(clone).toStrictEqual({ reason: 'this machine could not make a folder for the clone' });
    expect(git.calls).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  describe.skipIf(process.getuid?.() === 0)('with a folder that cannot be removed', () => {
    it('reports the folder once and gives the function\'s result', async () => {
      let folder = '';

      const result = await withTagClone(fakeGit().run, optionsWith(), async (clone) => {
        folder = folderOf(clone);
        seal(folder);
        return 'done';
      });

      expect(result).toBe('done');
      expect(leftovers).toEqual([folder]);
      expect(existsSync(folder)).toBe(true);
    });

    it('reports it and throws what the function threw', async () => {
      const error = new Error('the deploy broke');

      await expect(withTagClone(fakeGit().run, optionsWith(), async (clone) => {
        seal(folderOf(clone));
        throw error;
      })).rejects.toBe(error);

      expect(leftovers).toHaveLength(1);
    });

    it('reports it after a failed fetch, and still runs the function', async () => {
      const git = fakeGit({
        fetch: ({ cwd = '' }) => {
          seal(cwd);
          return { exitCode: 128 };
        },
      });

      expect(await withTagClone(git.run, optionsWith(), async (clone) => clone)).toHaveProperty('reason');
      expect(leftovers).toEqual([git.calls[1]?.cwd]);
    });
  });
});

describe('withTagClone with the real git', () => {
  /** The real git with settings of its own, under which the app's URL leads to `target`. */
  function gitTo(target: string): Runner {
    const config = join(scratch, 'gitconfig');
    writeFileSync(config, `[url "${target}"]\n\tinsteadOf = ${REPO}\n`);
    const real = createRunner();
    return (command) => real({
      ...command,
      // Nothing of the machine that runs the test, nor of a hook's repo.
      env: {
        HOME: scratch,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        no_proxy: 'localhost',
        ...command.env,
      },
    });
  }

  /** A repo with a template that differs from commit to commit, and a tag of each kind on the second of three. */
  async function appRepo(): Promise<Runner> {
    const repo = join(scratch, 'orders');
    const git = gitTo(`file://${repo}`);
    const setUp = async (...args: readonly string[]) => {
      const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false'];
      expect(await git(gitCommand([...identity, ...args], { cwd: repo }))).toMatchObject({ exitCode: 0 });
    };
    const commit = async (template: string) => {
      writeFileSync(join(repo, 'deploy', 'compose.yaml'), template);
      await setUp('add', '--all');
      await setUp('commit', '--quiet', '--message', 'template');
    };

    mkdirSync(join(repo, 'deploy'), { recursive: true });
    await setUp('init', '--quiet');
    await commit('name: before\n');
    await commit(TEMPLATE);
    await setUp('tag', '--annotate', '--message', 'annotated', 'v1.4.0');
    await setUp('tag', 'v1.4.1');
    await commit('name: after\n');
    return git;
  }

  const inClones = () => readdirSync(scratch).filter((name) => name.startsWith('service-deploy-'));

  it.each([
    ['an annotated', 'v1.4.0', 'tag'],
    ['a lightweight', 'v1.4.1', 'commit'],
  ])('gives a clone that the template of %s tag is read from', async (_kind, tag, type) => {
    const git = await appRepo();

    const seen = await withTagClone(git, { ...optionsWith({ GIT_AUTH_TOKEN: SECRET }), tag }, async (clone) => {
      const cwd = folderOf(clone);
      const ask = async (...args: readonly string[]) => (await git(gitCommand(args, { cwd }))).stdout.trim();
      const files = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
      return {
        template: await readTemplate(git, { appId: 'orders', tag, repoUrl: REPO }, clone),
        type: await ask('cat-file', '-t', `refs/tags/${tag}`),
        commits: await ask('rev-list', '--count', '--all'),
        top: readdirSync(cwd),
        texts: files.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1')),
      };
    });

    expect(seen.template).toEqual({ finding: expect.objectContaining({ status: 'ok' }), text: TEMPLATE });
    expect(seen).toMatchObject({ type, commits: '1', top: ['.git'] });
    // What a crash would leave says where the tag came from, and holds no token.
    expect(seen.texts.some((text) => text.includes(`of file://${join(scratch, 'orders')}`))).toBe(true);
    for (const text of [SECRET, ENCODED]) expect(seen.texts.filter((file) => file.includes(text))).toEqual([]);
    expect(inClones()).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  it('gives a reason without git\'s words for a tag that the repo does not hold', async () => {
    const git = await appRepo();
    const printed: string[] = [];
    const run: Runner = async (command) => {
      const result = await git(command);
      if (command.args[0] === 'fetch') printed.push(result.stderr);
      return result;
    };

    const clone = await withTagClone(run, { ...optionsWith(), tag: 'v9.9.9' }, async (given) => given);

    expect(printed).toEqual([expect.stringContaining('v9.9.9')]);
    expect(clone).toStrictEqual({ reason: 'the tag could not be fetched from the app\'s repo' });
    expect(inClones()).toEqual([]);
  });

  it('gives up on a server that never answers, and leaves no folder', async () => {
    let asked = 0;
    const server = createServer(() => {
      asked += 1;
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, 'localhost', resolve);
    });
    try {
      const git = gitTo(`http://localhost:${(server.address() as AddressInfo).port}/acme/orders.git`);
      // The limit of the fetch, made shorter.
      const run: Runner = (command) => git(command.args[0] === 'fetch'
        ? { ...command, timeoutMs: 1000 }
        : command);

      const clone = await withTagClone(run, optionsWith(), async (given) => given);

      expect(asked).toBe(1);
      expect(clone).toStrictEqual({ reason: 'the app\'s repo did not answer in time' });
      expect(inClones()).toEqual([]);
      expect(leftovers).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
