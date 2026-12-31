import type { FolderCommand, PlainRemoteCommand } from './commands.js';
import type { Command, CommandResult } from './runner.js';

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { askInOrder } from './checks/reply.js';
import {
  dockerCommand,
  QUICK_TIMEOUT_MS,
  sftpListCommand,
  sftpListHooksCommand,
  sftpRemoveNextCommand,
  sftpRenameCommand,
  sftpUploadCommand,
  sftpUploadLogCommand,
  sshCommand,
  sshFolderCommand,
} from './commands.js';
import {
  aliasOf,
  hostCommand,
  hostDockerCommand,
  hostFolderCommand,
  listFolderCommands,
  listHooksCommands,
  removeNextCommands,
  renameCommands,
  typedOnHost,
  uploadCommands,
  uploadLogCommands,
} from './host-commands.js';
import { createRunner } from './runner.js';

const HOST = 'deploy-host';
const TOKEN = 'fake-token-abcd';
const FOLDER = '/srv/apps/orders';
const LOCAL = '/tmp/service-deploy-k3f9a2/compose.yaml';
const NEXT = 'compose.next.yaml';
const LOG = 'orders-20261116-143552-orders-serve-k3f9a2.log';

const NO_TOKEN = { GIT_AUTH_TOKEN: undefined };
/** What a program that may call Docker does not get from the deploy's own environment. */
const THIS_DOCKER = { DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, BUILDX_BUILDER: undefined, ...NO_TOKEN };

/** The on-host words of each command, written out rather than read from the source. */
const HOST_WORDS: readonly (readonly [PlainRemoteCommand, string, readonly string[]])[] = [
  ['composeVersion', 'docker', ['compose', 'version']],
  ['appAccount', 'getent', ['passwd', '1000']],
  ['daemonConfig', 'cat', ['/etc/docker/daemon.json']],
];
const COMPOSE = ['COMPOSE_PROJECT_NAME=', 'docker', 'compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml'];
const FOLDER_WORDS: readonly (readonly [FolderCommand, string, readonly string[]])[] = [
  ['composeFile', 'cat', ['compose.yaml']],
  ['previousComposeFile', 'cat', ['compose.previous.yaml']],
  ['preSwitchHook', './hooks/pre-switch', []],
  ['pull', 'env', [...COMPOSE, 'pull']],
  ['up', 'env', [...COMPOSE, 'up', '-d']],
  ['startHook', 'env', ['COMPOSE_PROJECT_NAME=', './hooks/start', 'compose.next.yaml']],
];

/** A command on a file of the host, in on-host mode. */
function onFile(program: string, ...args: readonly string[]): Command {
  return { program, args, env: NO_TOKEN, timeoutMs: QUICK_TIMEOUT_MS };
}

describe('the alias', () => {
  it('is given as it is, and refused on the host', () => {
    expect(aliasOf(HOST)).toBe(HOST);
    expect(() => aliasOf(undefined)).toThrow('this machine is the host');
  });
});

describe('the text of a command in a fix', () => {
  it('goes through ssh only with an alias', () => {
    expect(typedOnHost(HOST, 'docker ps')).toBe('ssh deploy-host docker ps');
    expect(typedOnHost(undefined, 'docker ps')).toBe('docker ps');
  });
});

describe('with an alias', () => {
  it('is the command that goes there today', () => {
    const args = ['buildx', 'build'];

    expect(hostDockerCommand(HOST, args)).toStrictEqual(dockerCommand(args, { sshHost: HOST }));
    expect(hostDockerCommand(HOST, args, { gitAuthToken: TOKEN, timeoutMs: 5 }))
      .toStrictEqual(dockerCommand(args, { sshHost: HOST, gitAuthToken: TOKEN, timeoutMs: 5 }));
  });

  it.each(HOST_WORDS)('runs %s over ssh', (name) => {
    expect(hostCommand(HOST, name)).toStrictEqual(sshCommand(HOST, name));
  });

  it.each(FOLDER_WORDS)('runs %s in the folder over ssh', (name) => {
    expect(hostFolderCommand(HOST, FOLDER, name)).toStrictEqual(sshFolderCommand(HOST, FOLDER, name));
    expect(hostFolderCommand(HOST, FOLDER, name, { timeoutMs: 5 })).toStrictEqual(sshFolderCommand(HOST, FOLDER, name, { timeoutMs: 5 }));
  });

  it('sends each batch as a list of one', () => {
    expect(listFolderCommands(HOST, FOLDER)).toStrictEqual([sftpListCommand(HOST, FOLDER)]);
    expect(listHooksCommands(HOST, FOLDER)).toStrictEqual([sftpListHooksCommand(HOST, FOLDER)]);
    expect(uploadCommands(HOST, FOLDER, LOCAL, NEXT)).toStrictEqual([sftpUploadCommand(HOST, FOLDER, LOCAL, NEXT)]);
    expect(uploadLogCommands(HOST, FOLDER, LOCAL, LOG)).toStrictEqual([sftpUploadLogCommand(HOST, FOLDER, LOCAL, LOG)]);
    for (const keepCurrent of [true, false]) {
      expect(renameCommands(HOST, FOLDER, { keepCurrent })).toStrictEqual([sftpRenameCommand(HOST, FOLDER, { keepCurrent })]);
    }
    expect(removeNextCommands(HOST, FOLDER)).toStrictEqual([sftpRemoveNextCommand(HOST, FOLDER)]);
  });

  it.each([uploadCommands, uploadLogCommands])('refuses a local path that sftp cannot read', (upload) => {
    expect(() => upload(HOST, FOLDER, '/tmp/a\nb', NEXT)).toThrow(/^the local path holds a control character$/);
  });
});

describe('without an alias', () => {
  it('asks this machine\'s Docker, whatever the environment points to', () => {
    expect(hostDockerCommand(undefined, ['ps', '--all'], { timeoutMs: QUICK_TIMEOUT_MS }))
      .toStrictEqual({ program: 'docker', args: ['ps', '--all'], env: THIS_DOCKER, timeoutMs: QUICK_TIMEOUT_MS });
    expect(hostDockerCommand(undefined, ['push', 'registry.example.com/open-tomato/orders:v1.4.0']))
      .toStrictEqual({ program: 'docker', args: ['push', 'registry.example.com/open-tomato/orders:v1.4.0'], env: THIS_DOCKER });
  });

  it('carries the token to Docker in the environment only', () => {
    const command = hostDockerCommand(undefined, ['buildx', 'build'], { gitAuthToken: TOKEN });

    expect(command).toStrictEqual({ program: 'docker', args: ['buildx', 'build'], env: { ...THIS_DOCKER, GIT_AUTH_TOKEN: TOKEN } });
  });

  it.each(HOST_WORDS)('runs %s as a program', (name, program, args) => {
    expect(hostCommand(undefined, name)).toStrictEqual({ program, args, env: THIS_DOCKER, timeoutMs: QUICK_TIMEOUT_MS });
  });

  it('has no shape for the constant that only a shell can read', () => {
    // @ts-expect-error -- dockerConfigKeys has a pattern and a ~ that a shell reads
    expect(() => hostCommand(undefined, 'dockerConfigKeys')).toThrow();
  });

  it.each(FOLDER_WORDS)('runs %s as a program in the folder, with the caller\'s time limit or none', (name, program, args) => {
    expect(hostFolderCommand(undefined, FOLDER, name)).toStrictEqual({ program, args, cwd: FOLDER, env: THIS_DOCKER });
    expect(hostFolderCommand(undefined, FOLDER, name, { timeoutMs: 180_000 }))
      .toStrictEqual({ program, args, cwd: FOLDER, env: THIS_DOCKER, timeoutMs: 180_000 });
  });

  it('lists the folder and its hooks, in words that no locale changes', () => {
    const env = { ...NO_TOKEN, LC_ALL: 'C', TIME_STYLE: undefined, QUOTING_STYLE: undefined };

    expect(listFolderCommands(undefined, FOLDER)).toStrictEqual([{ ...onFile('ls', '-lan', '/srv/apps/orders/'), env }]);
    expect(listHooksCommands(undefined, FOLDER)).toStrictEqual([{ ...onFile('ls', '-lan', '/srv/apps/orders/hooks/'), env }]);
  });

  it('copies an upload, a log after its folder was made', () => {
    expect(uploadCommands(undefined, FOLDER, LOCAL, NEXT)).toStrictEqual([
      onFile('cp', '-T', '--', LOCAL, '/srv/apps/orders/compose.next.yaml'),
    ]);
    expect(uploadLogCommands(undefined, FOLDER, LOCAL, LOG)).toStrictEqual([
      onFile('mkdir', '-p', '--', '/srv/apps/orders/deploy-logs'),
      onFile('cp', '-T', '--', LOCAL, `/srv/apps/orders/deploy-logs/${LOG}`),
    ]);
  });

  it('keeps the running file first, when there is one', () => {
    const next = onFile('mv', '-f', '-T', '--', '/srv/apps/orders/compose.next.yaml', '/srv/apps/orders/compose.yaml');

    expect(renameCommands(undefined, FOLDER, { keepCurrent: true })).toStrictEqual([
      onFile('mv', '-f', '-T', '--', '/srv/apps/orders/compose.yaml', '/srv/apps/orders/compose.previous.yaml'),
      next,
    ]);
    expect(renameCommands(undefined, FOLDER, { keepCurrent: false })).toStrictEqual([next]);
  });

  it('removes the next file', () => {
    expect(removeNextCommands(undefined, FOLDER)).toStrictEqual([onFile('rm', '--', '/srv/apps/orders/compose.next.yaml')]);
  });
});

describe.each([['with an alias', HOST], ['without an alias', undefined]])('the operator\'s token %s', (_mode, sshHost) => {
  /** Whether the program would find `GIT_AUTH_TOKEN` in an environment that holds it, as the runner lays it out. */
  const reaches = ({ env }: Command) => ({ GIT_AUTH_TOKEN: TOKEN, ...env }).GIT_AUTH_TOKEN !== undefined;

  it('reaches the Docker command it is given to, and no other', () => {
    const commands: readonly Command[] = [
      hostDockerCommand(sshHost, ['ps']),
      ...HOST_WORDS.map(([name]) => hostCommand(sshHost, name)),
      ...FOLDER_WORDS.map(([name]) => hostFolderCommand(sshHost, FOLDER, name)),
      ...listFolderCommands(sshHost, FOLDER),
      ...listHooksCommands(sshHost, FOLDER),
      ...uploadCommands(sshHost, FOLDER, LOCAL, NEXT),
      ...uploadLogCommands(sshHost, FOLDER, LOCAL, LOG),
      ...renameCommands(sshHost, FOLDER, { keepCurrent: true }),
      ...removeNextCommands(sshHost, FOLDER),
    ];

    expect(commands.filter(reaches)).toEqual([]);
    expect(reaches(hostDockerCommand(sshHost, ['buildx', 'build'], { gitAuthToken: TOKEN }))).toBe(true);
  });
});

// `-T` belongs to GNU's cp and mv, which a deploy host has and macOS has not.
describe.skipIf(process.platform !== 'linux')('without an alias, on real files', () => {
  /** Prints its name, the folder it runs in, what its environment holds and each argument, one per line. */
  const REPORT = `#!/bin/sh
printf '%s\\n' "\${0##*/}" "$(pwd -P)" "project=[\${COMPOSE_PROJECT_NAME-unset}]" "docker=[\${DOCKER_HOST-unset}]" "token=[\${GIT_AUTH_TOKEN-unset}]" "$@"
`;
  let root: string;
  let folder: string;
  let local: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'service-deploy fake-host-')));
    folder = join(root, 'orders');
    local = join(root, 'local file');
    mkdirSync(join(folder, 'hooks'), { recursive: true });
    mkdirSync(join(root, 'bin'));
    for (const file of [join(root, 'bin', 'docker'), join(folder, 'hooks', 'pre-switch'), join(folder, 'hooks', 'start')]) {
      writeFileSync(file, REPORT, { mode: 0o755 });
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true });
  });

  /** Runs commands with the real runner, in an environment that already sets what they have to drop. */
  async function run(...commands: readonly [Command, ...Command[]]): Promise<CommandResult> {
    const operator = {
      PATH: `${join(root, 'bin')}:${process.env['PATH']}`,
      COMPOSE_PROJECT_NAME: 'orders-a',
      DOCKER_HOST: 'ssh://other.example.com',
      GIT_AUTH_TOKEN: TOKEN,
    };
    const runner = createRunner();
    const { result } = await askInOrder((command) => runner({ ...command, env: { ...operator, ...command.env } }), commands);
    return result;
  }

  const put = (name: string, text: string) => writeFileSync(join(folder, name), text);
  const read = (name: string) => readFileSync(join(folder, name), 'utf8');
  const modeOf = (name: string) => statSync(join(folder, name)).mode & 0o777;

  it('an environment that no command changes reaches the program', async () => {
    const { stdout } = await run({ program: 'docker', args: [] });

    expect(stdout.split('\n').slice(2, -1)).toEqual(['project=[orders-a]', 'docker=[ssh://other.example.com]', `token=[${TOKEN}]`]);
  });

  it.each<[FolderCommand, string, string, readonly string[]]>([
    ['pull', 'docker', 'project=[]', ['compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'pull']],
    ['up', 'docker', 'project=[]', ['compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'up', '-d']],
    ['startHook', 'start', 'project=[]', ['compose.next.yaml']],
    ['preSwitchHook', 'pre-switch', 'project=[orders-a]', []],
  ])('%s starts %s in the folder', async (name, program, project, args) => {
    expect(await run(hostFolderCommand(undefined, folder, name))).toEqual({
      exitCode: 0,
      stdout: [program, folder, project, 'docker=[unset]', 'token=[unset]', ...args].map((line) => `${line}\n`).join(''),
      stderr: '',
    });
  });

  it.each(FOLDER_WORDS)('%s runs nothing when the folder is missing', async (name) => {
    const { exitCode, stdout } = await run(hostFolderCommand(undefined, `${folder}-gone`, name));

    expect(exitCode).not.toBe(0);
    expect(stdout).toBe('');
  });

  // Node hands such a file to a shell, as a shell does itself. Bun refuses it, and this package runs on Node.
  it.skipIf(process.versions['bun'] !== undefined)('a hook without a #! line runs', async () => {
    writeFileSync(join(folder, 'hooks', 'pre-switch'), 'echo dumped\n', { mode: 0o755 });

    expect(await run(hostFolderCommand(undefined, folder, 'preSwitchHook'))).toEqual({ exitCode: 0, stdout: 'dumped\n', stderr: '' });
  });

  it('a hook gives its own exit code', async () => {
    writeFileSync(join(folder, 'hooks', 'pre-switch'), '#!/bin/sh\nexit 255\n', { mode: 0o755 });

    expect(await run(hostFolderCommand(undefined, folder, 'preSwitchHook'))).toEqual({ exitCode: 255, stdout: '', stderr: '' });
  });

  it('prints the running slot\'s file', async () => {
    put('compose.yaml', 'running\n');

    expect(await run(hostFolderCommand(undefined, folder, 'composeFile'))).toEqual({ exitCode: 0, stdout: 'running\n', stderr: '' });
  });

  it('lists the entries by their bare names, dot files included', async () => {
    put('.env', '');
    put('old .env', '');

    const listed = await run(...listFolderCommands(undefined, folder));
    const hooks = await run(...listHooksCommands(undefined, folder));

    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toMatch(/^total \d+\n/);
    expect(listed.stdout).toMatch(/ \.\n.* \.\.\n.* \.env\n.* hooks\n.* old \.env\n$/);
    expect(hooks.stdout).toMatch(/^total .*\n.* \.\n.* \.\.\n.* pre-switch\n.* start\n$/);
  });

  it('lists what a link to the folder holds, and fails for a file or nothing', async () => {
    put('file', '');
    symlinkSync(folder, join(root, 'link'));

    expect((await run(...listFolderCommands(undefined, join(root, 'link')))).stdout).toMatch(/ hooks\n/);
    expect((await run(...listFolderCommands(undefined, join(folder, 'file')))).exitCode).not.toBe(0);
    expect((await run(...listFolderCommands(undefined, join(root, 'gone')))).exitCode).not.toBe(0);
  });

  it.each([0o600, 0o644])('an upload keeps the mode %o', async (mode) => {
    writeFileSync(local, 'text\n', { mode });

    expect((await run(...uploadCommands(undefined, folder, local, NEXT))).exitCode).toBe(0);
    expect((await run(...uploadLogCommands(undefined, folder, local, LOG))).exitCode).toBe(0);

    expect([read(NEXT), modeOf(NEXT)]).toEqual(['text\n', mode]);
    expect([read(`deploy-logs/${LOG}`), modeOf(`deploy-logs/${LOG}`)]).toEqual(['text\n', mode]);
  });

  it('an upload replaces the file that has the name, in a deploy-logs that is there', async () => {
    mkdirSync(join(folder, 'deploy-logs'));
    put(`deploy-logs/${LOG}`, 'a longer text than the new one\n');
    writeFileSync(local, 'new\n');

    expect((await run(...uploadLogCommands(undefined, folder, local, LOG))).exitCode).toBe(0);

    expect(read(`deploy-logs/${LOG}`)).toBe('new\n');
  });

  it('an upload does not go into a folder that has the name', async () => {
    mkdirSync(join(folder, NEXT));
    writeFileSync(local, 'new\n');

    expect((await run(...uploadCommands(undefined, folder, local, NEXT))).exitCode).not.toBe(0);

    expect(existsSync(join(folder, NEXT, 'local file'))).toBe(false);
  });

  it('a rename replaces the file that has the name', async () => {
    put('compose.previous.yaml', 'oldest\n');
    put('compose.yaml', 'old\n');
    put(NEXT, 'new\n');

    expect((await run(...renameCommands(undefined, folder, { keepCurrent: true }))).exitCode).toBe(0);

    expect([read('compose.previous.yaml'), read('compose.yaml')]).toEqual(['old\n', 'new\n']);
    expect(existsSync(join(folder, NEXT))).toBe(false);
  });

  it('a rename without a running file leaves the previous one alone', async () => {
    put('compose.previous.yaml', 'oldest\n');
    put(NEXT, 'new\n');

    expect((await run(...renameCommands(undefined, folder, { keepCurrent: false }))).exitCode).toBe(0);

    expect([read('compose.previous.yaml'), read('compose.yaml')]).toEqual(['oldest\n', 'new\n']);
  });

  it('a failed first rename leaves both files as they were', async () => {
    // A folder in the place of a file refuses the rename, and `-T` keeps the file from going into it.
    mkdirSync(join(folder, 'compose.previous.yaml'));
    put('compose.yaml', 'old\n');
    put(NEXT, 'new\n');

    expect((await run(...renameCommands(undefined, folder, { keepCurrent: true }))).exitCode).not.toBe(0);

    expect([read('compose.yaml'), read(NEXT)]).toEqual(['old\n', 'new\n']);
  });

  it('removes the next file, and fails when there is none', async () => {
    put(NEXT, 'new\n');

    const removed = await run(...removeNextCommands(undefined, folder));
    const again = await run(...removeNextCommands(undefined, folder));

    expect(existsSync(join(folder, NEXT))).toBe(false);
    expect([removed.exitCode, again.exitCode]).toEqual([0, 1]);
  });
});
