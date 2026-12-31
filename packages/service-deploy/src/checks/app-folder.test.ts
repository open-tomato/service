import type { CommandResult } from '../runner.js';

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { listFolderCommands } from '../host-commands.js';
import { createRunner } from '../runner.js';

import { checkAppFolder, parseListing, parseLs } from './app-folder.js';
import { ask } from './reply.js';

const FOLDER = '/srv/apps/orders';
const SECRET = 'fake-token-abcd';

function line(mode: string, name: string, owner = 'deploy'): string {
  return `${mode}    ? ${owner.padEnd(8)} ${owner.padEnd(8)}     4096 Dec 28 03:25 ${FOLDER}/${name}`;
}

describe('parseListing', () => {
  it('reads the mode and owner of each entry and skips every other line', () => {
    const stdout = [
      `sftp> ls -lan ${FOLDER}`,
      line('drwxr-xr-x', '.'),
      line('drwxr-xr-x', '..', 'root'),
      line('-rw-------', '.env'),
      line('drwxr-xr-x', 'data', '1000'),
      '',
    ].join('\n');

    expect([...parseListing(`Welcome to the host\n${stdout}`, FOLDER)]).toEqual([
      ['.', { mode: 'drwxr-xr-x', owner: 'deploy' }],
      ['..', { mode: 'drwxr-xr-x', owner: 'root' }],
      ['.env', { mode: '-rw-------', owner: 'deploy' }],
      ['data', { mode: 'drwxr-xr-x', owner: '1000' }],
    ]);
  });

  it('keeps the spaces of a name, a link count, a wide owner and an older date', () => {
    const stdout = `-rw-r--r--    1 a-long-owner-name 1000 0 Apr 20  2025 ${FOLDER}/a  file \n`;

    expect([...parseListing(stdout, FOLDER)]).toEqual([['a  file ', { mode: '-rw-r--r--', owner: 'a-long-owner-name' }]]);
  });

  it('reads a relative folder, and no entry of another one', () => {
    const stdout = ['apps/orders', 'my/apps/orders'].map((folder) => `-rw-r--r--    ? 1000 1000 0 Dec 28 03:25 ${folder}/.env\n`);

    expect(parseListing(stdout[0]!, 'apps/orders').has('.env')).toBe(true);
    expect(parseListing(stdout[1]!, 'apps/orders').size).toBe(0);
  });
});

describe('parseLs', () => {
  it('reads the mode, the owner and the bare name of each entry, and skips every other line', () => {
    const stdout = [
      'total 16',
      'drwxr-xr-x 4 1000 1000 4096 Dec 31 11:12 .',
      'drwxr-xr-x 5    0    0 4096 Dec 31 11:12 ..',
      '-rw-------+ 1 1000 1000    0 Apr 20  2025 .env',
      'drwxr-xr-x. 2 1000 1000 4096 Dec  1 11:12 data',
      'crw-r--r--   1 0    0    10, 235 Nov 10 09:38 autofs',
      '',
    ].join('\n');

    expect([...parseLs(stdout)]).toEqual([
      ['.', { mode: 'drwxr-xr-x', owner: '1000' }],
      ['..', { mode: 'drwxr-xr-x', owner: '0' }],
      ['.env', { mode: '-rw-------', owner: '1000' }],
      ['data', { mode: 'drwxr-xr-x', owner: '1000' }],
      ['autofs', { mode: 'crw-r--r--', owner: '0' }],
    ]);
  });

  it.each([
    ['old .env', 'old .env'],
    [' .env', ' .env'],
    ['.env ', '.env '],
    ['.env -> kept', '.env -> kept'],
    ['Nov 16 14:35 .env', 'Nov 16 14:35 .env'],
  ])('keeps all of the name %j', (name, read) => {
    for (const date of ['Dec 31 11:12', 'Apr 20  2025']) {
      expect([...parseLs(`-rw-r--r-- 1 1000 1000 0 ${date} ${name}\n`).keys()]).toEqual([read]);
    }
  });

  it.each([
    ['data -> /mnt/data', 'data'],
    ['data -> /mnt/some where', 'data'],
    ['my data -> /mnt/.env', 'my data'],
    ['data -> a -> b', 'data'],
  ])('reads the link %j as %j, without its target', (name, read) => {
    expect([...parseLs(`lrwxrwxrwx 1 1000 1000 9 Dec 31 11:12 ${name}\n`)]).toEqual([[read, { mode: 'lrwxrwxrwx', owner: '1000' }]]);
  });

  it('leaves out an entry whose mode ls could not read', () => {
    expect(parseLs('total 0\nd????????? ? ? ? ?            ? data\n').size).toBe(0);
  });
});

describe.each(MODES)('checkAppFolder %s', (_mode, sshHost) => {
  const onHost = sshHost === undefined;
  const [command] = listFolderCommands(sshHost, FOLDER);

  function check(answer: Partial<CommandResult>) {
    const checked = checkAppFolder({ command, result: { exitCode: 0, stdout: '', stderr: '', ...answer } }, sshHost, FOLDER);
    expect(JSON.stringify(checked.finding)).not.toContain(SECRET);
    if (onHost) expect(JSON.stringify(checked.finding)).not.toMatch(/ssh|sftp/);
    return checked;
  }

  it('gives what the folder holds', () => {
    const stdout = onHost
      ? 'total 0\n-rw------- 1 1000 1000 0 Dec 28 03:25 old .env\n'
      : `sftp> ls -lan ${FOLDER}\n${line('-rw-------', 'old .env', '1000')}\n`;
    const { finding, listing } = check({ stdout });

    expect(finding).toEqual({ name: 'app-folder', status: 'ok', detail: `the app's folder ${FOLDER} exists` });
    expect([...listing ?? []]).toEqual([['old .env', { mode: '-rw-------', owner: '1000' }]]);
  });

  it('has an empty listing for a folder that does not exist', () => {
    const { finding, listing } = check(onHost
      ? { exitCode: 2, stderr: `ls: cannot access '${FOLDER}/': No such file or directory\n` }
      : { exitCode: 1, stderr: `Can't ls: "${FOLDER}" not found\n` });

    expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('does not exist'), fix: expect.stringContaining(`create ${FOLDER}`) });
    expect(listing?.size).toBe(0);
  });

  it.each([
    ['refuses to be read', onHost
      ? { exitCode: 2, stderr: `ls: cannot open directory '${FOLDER}/': Permission denied\n` }
      : { exitCode: 1, stderr: `remote readdir("${FOLDER}/"): Permission denied\n` }],
    // The folder is there: only an entry was gone before ls came to it.
    ['lost a file on the way', { exitCode: 1, stderr: `ls: cannot access '${FOLDER}/${SECRET}': No such file or directory\n` }],
    ['fails for no known reason', { exitCode: 1, stderr: `${SECRET}\n` }],
  ])('has no listing for a folder that %s', (_case, answer) => {
    const { finding, listing } = check(answer);

    expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('could not be listed') });
    expect(listing).toBeUndefined();
  });

  it('has no listing for a file', () => {
    const { finding, listing } = check(onHost
      ? { exitCode: 2, stderr: `ls: cannot access '${FOLDER}/': Not a directory\n` }
      : { stdout: `sftp> ls -lan ${FOLDER}\n-rw-r--r--    ? 1000 1000 0 Dec 28 03:25 ${FOLDER}\n` });

    expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('is not a folder') });
    expect(listing).toBeUndefined();
  });

  it.skipIf(!onHost)('calls an answer it cannot read a listing that failed, since ls refuses what is no folder', () => {
    const { finding, listing } = check({ stdout: 'total 0\n' });

    expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('could not be listed') });
    expect(listing).toBeUndefined();
  });

  it('names what to run when nothing was answered', () => {
    const { finding } = check({ exitCode: 124 });

    expect(finding.fix).toContain(onHost
      ? `run "ls -lan ${FOLDER}/" on the host`
      : 'run "ssh deploy-host" on this machine');
  });
});

describe.skipIf(process.platform !== 'linux')('checkAppFolder on what the ls of this machine prints', () => {
  let root: string;
  let folder: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'service-deploy fake-host-'));
    folder = join(root, 'orders');
  });

  afterEach(() => rmSync(root, { recursive: true }));

  /** Lists `path` with the real runner, in an environment that asks `ls` for other forms. */
  async function check(path = folder) {
    const run = createRunner();
    const operator = { TIME_STYLE: 'long-iso', QUOTING_STYLE: 'c' };
    const [command] = listFolderCommands(undefined, path);
    return checkAppFolder(await ask((each) => run({ ...each, env: { ...operator, ...each.env } }), command), undefined, path);
  }

  it('reads names with a space, links and old files', async () => {
    mkdirSync(join(folder, 'data'), { recursive: true });
    for (const name of ['.env', 'old .env', ' lead ', '.env -> kept']) writeFileSync(join(folder, name), '');
    utimesSync(join(folder, 'old .env'), 0, 0);
    symlinkSync('/mnt/some where', join(folder, 'my link'));
    symlinkSync(folder, join(root, 'a link'));

    const { finding, listing } = await check();

    expect(finding.status).toBe('ok');
    expect([...listing?.keys() ?? []].sort()).toEqual([' lead ', '.', '..', '.env', '.env -> kept', 'data', 'my link', 'old .env']);
    expect(listing?.get('my link')?.mode).toMatch(/^l/);
    expect(listing?.get('data')).toMatchObject({ mode: expect.stringMatching(/^d/), owner: String(process.getuid?.()) });
    expect((await check(join(root, 'a link'))).listing).toEqual(listing);
  });

  it('tells a missing folder from a file', async () => {
    writeFileSync(join(root, 'file'), '');

    expect((await check()).finding.detail).toContain('does not exist');
    expect((await check(join(root, 'file'))).finding.detail).toContain('is not a folder');
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['0', 0o000],
    ['only for reading', 0o444],
  ])('tells a folder with the mode %s from both', async (_case, mode) => {
    mkdirSync(join(folder, 'data'), { recursive: true });
    chmodSync(folder, mode);
    const { finding, listing } = await check();
    chmodSync(folder, 0o755);

    expect(finding.detail).toContain('could not be listed');
    expect(listing).toBeUndefined();
  });
});
