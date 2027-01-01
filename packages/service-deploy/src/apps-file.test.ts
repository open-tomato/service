import type { FileHandle } from 'node:fs/promises';

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readAppEntry } from './apps-file.js';
import { validateInput } from './input.js';

const REPOSITORY = 'https://code.example.com/team/orders.git';
/** A text that stands in the refused files, and that no problem may repeat. */
const MARKER = 'fake-marker-abcd';

let folder: string;
let path: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'apps-file-'));
  path = join(folder, 'apps.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

/** Writes `content` at `at`, as JSON unless it is a text, with exactly `mode`. */
function write(content: unknown, mode = 0o644, at = path): void {
  writeFileSync(at, typeof content === 'string'
    ? content
    : JSON.stringify(content));
  chmodSync(at, mode);
}

/** The problem of reading `app`, after the checks that hold for each one. */
async function problemOf(app = 'orders', at = path): Promise<string> {
  const reading = await readAppEntry(at, app);
  const problem = 'problem' in reading
    ? reading.problem
    : '';
  // What is wrong, then what to do about it.
  expect(problem).toMatch(/^[^\n]*the apps file[^\n]*\n[^\n]+$/);
  expect(problem).not.toContain(MARKER);
  expect(problem).not.toContain(folder);
  expect(problem).not.toMatch(/ssh|sftp|package\.json/i);
  return problem;
}

/** The methods that every open file of this process shares. */
async function handleMethods(): Promise<FileHandle> {
  const handle = await open(folder);
  await handle.close();
  return Object.getPrototypeOf(handle) as FileHandle;
}

describe('readAppEntry', () => {
  it.each([
    ['0644', 0o644],
    ['0600', 0o600],
    ['0640', 0o640],
    ['0444', 0o444],
  ])('gives the entry of a file with mode %s as a manifest', async (_text, mode) => {
    write({ orders: { repository: REPOSITORY }, billing: { repository: 'https://code.example.com/team/billing.git' } }, mode);

    expect(await readAppEntry(path, 'orders')).toEqual({ value: { name: 'orders', repository: REPOSITORY } });
  });

  it('gives a manifest that the checked input takes as it is', async () => {
    write({ orders: { repository: 'git+https://code.example.com/team/orders' } });

    const reading = await readAppEntry(path, 'orders');

    const manifest = 'value' in reading && reading.value;
    const env = { DEPLOY_REGISTRY: 'images.example.com', DEPLOY_ROOT: '/srv/stack', DEPLOY_PROXY_NETWORK: 'proxy_net' };
    expect(validateInput({ tag: 'v1.4.0', manifest, env, onHost: { reason: 'none' } }))
      .toMatchObject({ ok: true, input: { appId: 'orders', repoUrl: REPOSITORY } });
  });

  it('takes the URL from an object with a url', async () => {
    write({ orders: { repository: { type: 'git', url: REPOSITORY } } });

    expect(await readAppEntry(path, 'orders')).toEqual({ value: { name: 'orders', repository: REPOSITORY } });
  });

  it('looks at no entry but the app\'s own', async () => {
    write({ orders: { repository: REPOSITORY }, billing: MARKER });

    expect(await readAppEntry(path, 'orders')).toHaveProperty('value');
  });

  it('follows a link to the file', async () => {
    write({ orders: { repository: REPOSITORY } });
    symlinkSync(path, join(folder, 'link.json'));

    expect(await readAppEntry(join(folder, 'link.json'), 'orders')).toHaveProperty('value');
  });

  describe('the file', () => {
    it.each([
      ['0620', 0o620],
      ['0602', 0o602],
      ['0666', 0o666],
    ])('is refused with mode %s, before its text is looked at', async (_text, mode) => {
      write(MARKER, mode);

      expect(await problemOf()).toMatch(/can be written by its group or by others[^\n]*\n.*chmod go-w/);
    });

    it('is refused for the mode of the file that a link leads to', async () => {
      write({ orders: { repository: REPOSITORY } }, 0o666);
      symlinkSync(path, join(folder, 'link.json'));

      expect(await problemOf('orders', join(folder, 'link.json'))).toContain('can be written by its group');
    });

    it('is refused when it is a folder', async () => {
      mkdirSync(path, { mode: 0o755 });

      expect(await problemOf()).toMatch(/is not a regular file\n/);
    });

    it('is refused when it is a device', async () => {
      expect(await problemOf('orders', '/dev/null')).toMatch(/is not a regular file\n/);
    });

    it('is refused when it is a pipe, without waiting for a writer', async () => {
      execFileSync('mkfifo', [path]);
      chmodSync(path, 0o644);

      expect(await problemOf()).toMatch(/is not a regular file\n/);
    }, 5000);

    it.each(['missing.json', 'missing/apps.json'])('is refused when there is none at %s', async (name) => {
      expect(await problemOf('orders', join(folder, name))).toMatch(/^there is no file where the apps file is looked for\n/);
    });

    it.skipIf(process.getuid?.() === 0)('is refused when this user cannot read it', async () => {
      write(MARKER, 0o200);

      expect(await problemOf()).toMatch(/could not be read \(EACCES\)\n/);
    });

    it('is refused when its links lead nowhere', async () => {
      symlinkSync(path, path);

      expect(await problemOf()).toMatch(/could not be read \(ELOOP\)\n/);
    });

    it('is refused when it opens and then cannot be read', async () => {
      write(MARKER);
      const failure = Object.assign(new Error(MARKER), { code: 'EIO' });
      vi.spyOn(await handleMethods(), 'readFile').mockRejectedValue(failure);

      expect(await problemOf()).toMatch(/could not be read \(EIO\)\n/);
    });

    it.each([
      ['empty', ''],
      ['no JSON', `{ "orders": ${MARKER} }`],
      ['cut off', `{ "orders": { "repository": "${MARKER}`],
      ['JSON with a comment', `{} // ${MARKER}`],
    ])('is refused when it is %s, without the parser\'s message', async (_what, text) => {
      write(text);
      let message = '';
      try {
        JSON.parse(text);
      } catch (error) {
        message = (error as Error).message;
      }

      const problem = await problemOf();

      expect(problem).toMatch(/is not valid JSON\n/);
      expect(message).not.toBe('');
      expect(problem).not.toContain(message);
    });

    it.each([
      ['null', null],
      ['a list', [{ orders: { repository: REPOSITORY } }]],
      ['a text', `"${MARKER}"`],
      ['a number', 1],
    ])('is refused when it holds %s', async (_what, content) => {
      write(content);

      expect(await problemOf()).toMatch(/does not hold a JSON object\n/);
    });
  });

  describe('the app', () => {
    it.each(['billing', 'constructor', 'toString', '__proto__', 'Orders', ''])('is refused when "%s" is no key of the file', async (app) => {
      write({ orders: { repository: `https://code.example.com/${MARKER}` } });

      expect(await problemOf(app)).toMatch(/^the apps file has no entry for this app\n/);
    });

    it('may be called constructor when the file holds that key', async () => {
      write({ constructor: { repository: REPOSITORY } });

      expect(await readAppEntry(path, 'constructor')).toEqual({ value: { name: 'constructor', repository: REPOSITORY } });
    });

    it.each([
      ['null', null],
      ['a list', [REPOSITORY, MARKER]],
      ['the URL alone', `https://code.example.com/${MARKER}`],
      ['a number', 1],
    ])('is refused when its entry is %s', async (_what, entry) => {
      write({ orders: entry });

      expect(await problemOf()).toMatch(/^the entry of this app in the apps file is not a JSON object\n/);
    });
  });

  describe('the repository', () => {
    it.each([
      ['missing', {}, 'has no "repository" URL'],
      ['empty', { repository: '' }, 'has no "repository" URL'],
      ['a number', { repository: 1 }, 'has no "repository" URL'],
      ['no https URL', { repository: `ssh://code.example.com/${MARKER}.git` }, 'is not an https URL'],
      ['a program for git to run', { repository: `ext::sh -c ${MARKER}` }, 'is not an https URL'],
      ['a URL with a user name', { repository: `https://${MARKER}@code.example.com/team/orders.git` }, 'holds a user name or a password'],
      ['a URL with a password', { repository: `https://user:${MARKER}@code.example.com/team/orders.git` }, 'holds a user name or a password'],
      ['a URL with a query', { repository: `https://code.example.com/team/orders.git?${MARKER}` }, 'holds more than a host and a plain path'],
    ])('is refused when it is %s', async (_what, entry, detail) => {
      write({ orders: entry });

      expect(await problemOf()).toContain(detail);
    });
  });

  describe('the handle', () => {
    it('gives the type, the mode and the text of one file, even when another takes its place', async () => {
      const other = join(folder, 'other.json');
      write({ orders: { repository: REPOSITORY } });
      write({ orders: { repository: `https://code.example.com/${MARKER}.git` } }, 0o666, other);
      const methods = await handleMethods();
      const { stat } = methods;
      const swapped = vi.spyOn(methods, 'stat').mockImplementation(async function swapAfter(this: FileHandle) {
        const stats = await stat.call(this);
        renameSync(other, path);
        return stats;
      });

      expect(await readAppEntry(path, 'orders')).toEqual({ value: { name: 'orders', repository: REPOSITORY } });
      expect(swapped).toHaveBeenCalledTimes(1);

      // The control: the other file is now the one at the path.
      swapped.mockRestore();
      expect(await problemOf()).toContain('can be written by its group');
    });

    it.each([
      ['gives an entry', 0o644],
      ['refuses the file', 0o666],
    ])('is closed when it %s', async (_what, mode) => {
      write({ orders: { repository: REPOSITORY } }, mode);
      const methods = await handleMethods();
      const { stat } = methods;
      const opened: FileHandle[] = [];
      vi.spyOn(methods, 'stat').mockImplementation(function keep(this: FileHandle) {
        opened.push(this);
        return stat.call(this);
      });

      await readAppEntry(path, 'orders');

      // Node gives a closed handle this number.
      expect(opened.map(({ fd }) => fd)).toEqual([-1]);
    });
  });
});
