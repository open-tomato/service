import type { FolderCommand, RemoteCommand } from './commands.js';
import type { Command } from './runner.js';

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  dockerCommand,
  FOLDER_COMMANDS,
  FOLDER_WORDS,
  gitCommand,
  QUICK_TIMEOUT_MS,
  REMOTE_COMMANDS,
  REMOTE_WORDS,
  sftpListCommand,
  sftpListHooksCommand,
  sftpRemoveNextCommand,
  sftpRenameCommand,
  sftpUploadCommand,
  sftpUploadLogCommand,
  sshCommand,
  sshConfigCommand,
  sshFolderCommand,
} from './commands.js';

const HOST = 'deploy-host';
const TOKEN = 'fake-token-abcd';
const FOLDER = '/srv/apps/orders';

describe('dockerCommand', () => {
  it('reaches the host through DOCKER_HOST and drops what would override it', () => {
    expect(dockerCommand(['push', 'registry.example.com/open-tomato/orders:v1.4.0'], { sshHost: HOST })).toStrictEqual({
      program: 'docker',
      args: ['push', 'registry.example.com/open-tomato/orders:v1.4.0'],
      env: {
        DOCKER_HOST: 'ssh://deploy-host',
        DOCKER_CONTEXT: undefined,
        BUILDX_BUILDER: undefined,
        GIT_AUTH_TOKEN: undefined,
      },
    });
  });

  it('leaves this machine\'s own Docker settings alone without a host', () => {
    expect(dockerCommand(['buildx', 'version'], { timeoutMs: QUICK_TIMEOUT_MS })).toStrictEqual({
      program: 'docker',
      args: ['buildx', 'version'],
      env: { GIT_AUTH_TOKEN: undefined },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
  });

  it('carries the token in the environment only', () => {
    const command = dockerCommand(['buildx', 'build'], { sshHost: HOST, gitAuthToken: TOKEN });

    expect(command.env?.['GIT_AUTH_TOKEN']).toBe(TOKEN);
    expect(JSON.stringify({ ...command, env: {} })).not.toContain(TOKEN);
  });
});

/** Each remote command as the host's shell gets it, written out rather than read from the source. */
const REMOTE_TEXTS: Readonly<Record<RemoteCommand, string>> = {
  composeVersion: 'docker compose version',
  appAccount: 'getent passwd 1000',
  daemonConfig: 'cat /etc/docker/daemon.json',
  dockerConfigKeys: 'grep -o \'"[^"\\\\]*"[[:space:]]*:\' ~/.docker/config.json',
};

describe('the words of a command', () => {
  it('make the text that the host\'s shell gets', () => {
    expect(REMOTE_COMMANDS).toStrictEqual(REMOTE_TEXTS);
    expect(Object.entries(FOLDER_COMMANDS).map(([name, text]) => [name, `cd ${FOLDER} && ${text}`])).toEqual(FOLDER_TEXTS);
  });

  it.each(Object.entries({ ...REMOTE_WORDS, ...FOLDER_WORDS }))('of %s are plain to a shell, so that it splits the text into them again', (_name, words) => {
    expect(words.filter((word) => !/^[\w./=-]+$/.test(word))).toEqual([]);
  });

  it('cannot be changed', () => {
    const lists = [REMOTE_WORDS, FOLDER_WORDS];

    expect([...lists, ...lists.flatMap((list) => Object.values<readonly string[]>(list))].filter((each) => !Object.isFrozen(each))).toEqual([]);
  });
});

describe('sshCommand', () => {
  it.each(Object.entries(REMOTE_COMMANDS))('runs the constant %s with no prompt', (name, constant) => {
    expect(sshCommand(HOST, name as RemoteCommand)).toStrictEqual({
      program: 'ssh',
      args: ['-T', '-o', 'BatchMode=yes', '--', HOST, constant],
      env: { GIT_AUTH_TOKEN: undefined },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
  });

  it('takes the name of a constant, never a command', () => {
    // @ts-expect-error -- only a name in REMOTE_COMMANDS is accepted
    const { args } = sshCommand(HOST, 'rm -rf /');

    expect(args).not.toContain('rm -rf /');
  });

  it('has constants that cannot be changed', () => {
    expect(Object.isFrozen(REMOTE_COMMANDS)).toBe(true);
  });
});

describe('the constant that reads the host\'s registry logins', () => {
  const homes: string[] = [];

  /** What the constant prints for a login shell whose home holds `config`. */
  function run(config: string): string {
    const home = mkdtempSync(join(tmpdir(), 'service-deploy-'));
    homes.push(home);
    mkdirSync(join(home, '.docker'));
    writeFileSync(join(home, '.docker', 'config.json'), config);
    return execFileSync('/bin/sh', ['-c', REMOTE_COMMANDS.dockerConfigKeys], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  }

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true });
  });

  it.each([['on one line', undefined], ['indented', 2]])('prints key names and no value, with the file %s', (_how, indent) => {
    const config = {
      auths: { 'registry.example.com:5000': { auth: TOKEN, identitytoken: `${TOKEN}":` } },
      HttpHeaders: { 'X-Note': `"${TOKEN}":"${TOKEN}"`, Empty: '' },
      credsStore: `:${TOKEN}`,
    };

    const printed = run(JSON.stringify(config, null, indent));

    expect(printed.split('\n')).toEqual(expect.arrayContaining(['"auths":', '"registry.example.com:5000":', '"credsStore":']));
    expect(printed).not.toContain(TOKEN);
  });
});

/** Each folder command as the host's shell gets it, written out rather than read from the source. */
const FOLDER_TEXTS: readonly (readonly [FolderCommand, string])[] = [
  ['composeFile', 'cd /srv/apps/orders && cat compose.yaml'],
  ['previousComposeFile', 'cd /srv/apps/orders && cat compose.previous.yaml'],
  ['preSwitchHook', 'cd /srv/apps/orders && ./hooks/pre-switch'],
  ['pull', 'cd /srv/apps/orders && env COMPOSE_PROJECT_NAME= docker compose -f compose.next.yaml -f compose.override.yaml pull'],
  ['up', 'cd /srv/apps/orders && env COMPOSE_PROJECT_NAME= docker compose -f compose.next.yaml -f compose.override.yaml up -d'],
  ['startHook', 'cd /srv/apps/orders && env COMPOSE_PROJECT_NAME= ./hooks/start compose.next.yaml'],
];

describe('sshFolderCommand', () => {
  it.each(FOLDER_TEXTS)('runs %s in the folder, with no prompt and no time limit of its own', (name, text) => {
    expect(sshFolderCommand(HOST, FOLDER, name)).toStrictEqual({
      program: 'ssh',
      args: ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '--', HOST, text],
      env: { GIT_AUTH_TOKEN: undefined },
    });
  });

  it('takes the caller\'s time limit', () => {
    expect(sshFolderCommand(HOST, FOLDER, 'up', { timeoutMs: 180_000 })).toStrictEqual({
      ...sshFolderCommand(HOST, FOLDER, 'up'),
      timeoutMs: 180_000,
    });
  });

  it('has a closed set of commands that cannot be changed', () => {
    // @ts-expect-error -- only a name in FOLDER_COMMANDS is accepted
    const { args } = sshFolderCommand(HOST, FOLDER, 'rm -rf .');

    expect(args.join(' ')).not.toContain('rm -rf');
    expect(Object.isFrozen(FOLDER_COMMANDS)).toBe(true);
    expect(Object.keys(FOLDER_COMMANDS)).toEqual(FOLDER_TEXTS.map(([name]) => name));
  });
});

describe('the folder commands in a shell', () => {
  /** Prints its name, the folder it runs in, the project variable and each argument, one per line. */
  const REPORT = `#!/bin/sh
printf '%s\\n' "\${0##*/}" "$(pwd -P)" "project=[\${COMPOSE_PROJECT_NAME-unset}]" "$@"
`;
  const scratch: string[] = [];

  /** A scratch app folder with both hooks, and a folder with the fake `docker`. */
  function makeHost(): { readonly folder: string; readonly bin: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'service-deploy-')));
    scratch.push(root);
    const folder = join(root, 'orders');
    const bin = join(root, 'bin');
    mkdirSync(join(folder, 'hooks'), { recursive: true });
    mkdirSync(bin);
    for (const file of [join(bin, 'docker'), join(folder, 'hooks', 'pre-switch'), join(folder, 'hooks', 'start')]) {
      writeFileSync(file, REPORT, { mode: 0o755 });
    }
    return { folder, bin };
  }

  /** What the text ssh would send does in `/bin/sh`, for a login whose shell already sets a project name. */
  function run(name: FolderCommand, folder: string, bin: string) {
    const text = sshFolderCommand(HOST, folder, name).args.at(-1)!;
    const env = { ...process.env, PATH: `${bin}:${process.env['PATH']}`, COMPOSE_PROJECT_NAME: 'orders-a' };
    const { status, stdout } = spawnSync('/bin/sh', ['-c', text], { env, encoding: 'utf8' });
    return { status, lines: stdout.split('\n').slice(0, -1) };
  }

  afterEach(() => {
    for (const root of scratch.splice(0)) rmSync(root, { recursive: true });
  });

  it.each<[FolderCommand, string, string, readonly string[]]>([
    ['pull', 'docker', 'project=[]', ['compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'pull']],
    ['up', 'docker', 'project=[]', ['compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'up', '-d']],
    ['startHook', 'start', 'project=[]', ['compose.next.yaml']],
    // Runs no Compose command of ours, so it shows that the variable was set for this login.
    ['preSwitchHook', 'pre-switch', 'project=[orders-a]', []],
  ])('%s starts %s in the folder', (name, program, project, args) => {
    const { folder, bin } = makeHost();

    expect(run(name, folder, bin)).toEqual({ status: 0, lines: [program, folder, project, ...args] });
  });

  it.each(FOLDER_TEXTS)('%s runs nothing when the folder is missing', (name) => {
    const { folder, bin } = makeHost();
    const { status, lines } = run(name, `${folder}-gone`, bin);

    expect(status).not.toBe(0);
    expect(lines).toEqual([]);
  });
});

describe('sshConfigCommand', () => {
  it('asks this machine what the alias stands for, and runs nothing on the host', () => {
    expect(sshConfigCommand(HOST)).toStrictEqual({
      program: 'ssh',
      args: ['-G', '-o', 'BatchMode=yes', '--', HOST],
      env: { GIT_AUTH_TOKEN: undefined },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
  });
});

describe('sftpListCommand', () => {
  it('sends the path on stdin, never as an argument', () => {
    expect(sftpListCommand(HOST, '/srv/apps/orders')).toStrictEqual({
      program: 'sftp',
      args: ['-b', '-', '-o', 'BatchMode=yes', '--', HOST],
      stdin: 'ls -lan /srv/apps/orders\n',
      env: { GIT_AUTH_TOKEN: undefined },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
  });
});

const LOCAL = '/tmp/service-deploy-k3f9a2/compose.yaml';
const LOG = 'orders-20261116-143552-orders-serve-k3f9a2.log';

/** The one sftp command that sends `lines`. */
function batch(...lines: readonly string[]): Command {
  return {
    program: 'sftp',
    args: ['-b', '-', '-o', 'BatchMode=yes', '--', HOST],
    stdin: lines.map((line) => `${line}\n`).join(''),
    env: { GIT_AUTH_TOKEN: undefined },
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}

describe('the sftp batches of the switch', () => {
  it('list the folder\'s hooks', () => {
    expect(sftpListHooksCommand(HOST, FOLDER)).toStrictEqual(batch('ls -lan /srv/apps/orders/hooks'));
  });

  it('upload a local file under a name in the folder', () => {
    expect(sftpUploadCommand(HOST, FOLDER, LOCAL, 'compose.next.yaml'))
      .toStrictEqual(batch('cd /srv/apps/orders', `put "${LOCAL}" compose.next.yaml`));
  });

  it('make deploy-logs, which may be there already, and upload into it', () => {
    expect(sftpUploadLogCommand(HOST, FOLDER, LOCAL, LOG))
      .toStrictEqual(batch('cd /srv/apps/orders', '-mkdir deploy-logs', `put "${LOCAL}" deploy-logs/${LOG}`));
  });

  it('keep the running file as the previous one, then put the next in its place', () => {
    expect(sftpRenameCommand(HOST, FOLDER, { keepCurrent: true })).toStrictEqual(batch(
      'cd /srv/apps/orders',
      'rename compose.yaml compose.previous.yaml',
      'rename compose.next.yaml compose.yaml',
    ));
  });

  it('rename only the next file when there is no running one', () => {
    expect(sftpRenameCommand(HOST, FOLDER, { keepCurrent: false }))
      .toStrictEqual(batch('cd /srv/apps/orders', 'rename compose.next.yaml compose.yaml'));
  });

  it('remove the next file', () => {
    expect(sftpRemoveNextCommand(HOST, FOLDER)).toStrictEqual(batch('cd /srv/apps/orders', 'rm compose.next.yaml'));
  });
});

describe.each([
  ['sftpUploadCommand', sftpUploadCommand],
  ['sftpUploadLogCommand', sftpUploadLogCommand],
])('the local path of %s', (_name, upload) => {
  it.each([
    ['a space', '/tmp/my files/f', '"/tmp/my files/f"'],
    ['a double quote', '/tmp/a"b/f', '"/tmp/a\\"b/f"'],
    ['a backslash', '/tmp/a\\b/f', '"/tmp/a\\\\b/f"'],
    ['a backslash before a quote', '/tmp/a\\"b/f', '"/tmp/a\\\\\\"b/f"'],
    ['what sftp would read as a pattern', '/tmp/[a]*?/f', '"/tmp/[a]*?/f"'],
  ])('is quoted with %s in it', (_what, path, quoted) => {
    expect(upload(HOST, FOLDER, path, 'f').stdin).toContain(`\nput ${quoted} `);
  });

  it.each([
    ['a newline', '\n'],
    ['a carriage return', '\r'],
    ['a tab', '\t'],
    ['a NUL', '\0'],
    ['a DEL', '\u007f'],
    ['a C1 control', '\u0085'],
  ])('is refused with %s in it, and not repeated', (_what, control) => {
    expect(() => upload(HOST, FOLDER, `/tmp/secret-name${control}!id`, 'f'))
      .toThrow(/^the local path holds a control character$/);
  });

  it('is refused when its line is longer than sftp reads at once', () => {
    const lineOf = (path: string) => upload(HOST, FOLDER, path, 'f').stdin!.split('\n').at(-2)!;
    const room = 2046 - Buffer.byteLength(lineOf('/'));

    expect(Buffer.byteLength(lineOf(`/${'a'.repeat(room)}`))).toBe(2046);
    expect(() => lineOf(`/${'a'.repeat(room + 1)}`)).toThrow(/^the local path is too long for sftp$/);
    // sftp counts bytes, and this letter has two.
    expect(() => lineOf(`/${'ü'.repeat(room)}`)).toThrow(/^the local path is too long for sftp$/);
  });
});

describe('the operator\'s token', () => {
  const commands: readonly Command[] = [
    ...FOLDER_TEXTS.map(([name]) => sshFolderCommand(HOST, FOLDER, name)),
    sftpListHooksCommand(HOST, FOLDER),
    sftpUploadCommand(HOST, FOLDER, LOCAL, 'compose.next.yaml'),
    sftpUploadLogCommand(HOST, FOLDER, LOCAL, LOG),
    sftpRenameCommand(HOST, FOLDER, { keepCurrent: true }),
    sftpRenameCommand(HOST, FOLDER, { keepCurrent: false }),
    sftpRemoveNextCommand(HOST, FOLDER),
  ];
  /** Whether the program would find `GIT_AUTH_TOKEN` in an environment that holds it, as the runner lays it out. */
  const reaches = ({ env }: Command) => ({ GIT_AUTH_TOKEN: TOKEN, ...env }).GIT_AUTH_TOKEN !== undefined;

  it('reaches no command of the switch', () => {
    expect(commands.filter(reaches)).toEqual([]);
    expect(JSON.stringify(commands)).not.toContain('GIT_AUTH_TOKEN');
    // The same reading finds it where it is given, and where it is only left alone.
    expect(reaches(dockerCommand(['buildx', 'build'], { gitAuthToken: TOKEN }))).toBe(true);
    expect(reaches({ program: 'ssh', args: [] })).toBe(true);
  });
});

describe('gitCommand', () => {
  it('turns every prompt off and carries no token without a login', () => {
    expect(gitCommand(['ls-remote', '--exit-code', '--tags', 'https://git.example.com/acme/orders.git'])).toStrictEqual({
      program: 'git',
      args: ['ls-remote', '--exit-code', '--tags', 'https://git.example.com/acme/orders.git'],
      env: { GIT_AUTH_TOKEN: undefined, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
  });

  it('runs in the folder it is given, under a time limit of its own', () => {
    const plain = gitCommand(['init']);

    expect(gitCommand(['init'], { cwd: '/tmp/fake-clone' })).toStrictEqual({ ...plain, cwd: '/tmp/fake-clone' });
    expect(gitCommand(['init'], { timeoutMs: 180_000 })).toStrictEqual({ ...plain, timeoutMs: 180_000 });
    expect(gitCommand(['init'], { cwd: undefined, timeoutMs: undefined })).toStrictEqual(plain);
  });

  const REPO = 'https://git.example.com/acme/orders.git';
  const LOOKUP = ['ls-remote', '--exit-code', '--tags', '--', REPO, 'refs/tags/v1.4.0'];
  const TOKEN_HEADER = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

  it('logs in to one repo through the environment, and leaves the arguments alone', () => {
    const command = gitCommand(LOOKUP, { login: { repoUrl: REPO, env: { GIT_AUTH_TOKEN: TOKEN } } });

    expect(command).toStrictEqual({
      ...gitCommand(LOOKUP),
      env: {
        GIT_AUTH_TOKEN: undefined,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        GIT_CONFIG_COUNT: '4',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: `http.${REPO}.extraHeader`,
        GIT_CONFIG_VALUE_1: '',
        GIT_CONFIG_KEY_2: `http.${REPO}.extraHeader`,
        GIT_CONFIG_VALUE_2: `Authorization: Basic ${TOKEN_HEADER}`,
        GIT_CONFIG_KEY_3: `http.${REPO}.followRedirects`,
        GIT_CONFIG_VALUE_3: 'false',
      },
    });
  });

  it('numbers the login after the operator\'s own settings, and repeats none of those', () => {
    const env = { GIT_AUTH_TOKEN: TOKEN, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.proxy', GIT_CONFIG_VALUE_0: 'http://proxy.example.com' };
    const command = gitCommand(LOOKUP, { login: { repoUrl: REPO, env } });

    expect(Object.entries(command.env ?? {}).filter(([name]) => name.startsWith('GIT_CONFIG_'))).toEqual([
      ['GIT_CONFIG_COUNT', '6'],
      ['GIT_CONFIG_KEY_2', 'credential.helper'],
      ['GIT_CONFIG_VALUE_2', ''],
      ['GIT_CONFIG_KEY_3', `http.${REPO}.extraHeader`],
      ['GIT_CONFIG_VALUE_3', ''],
      ['GIT_CONFIG_KEY_4', `http.${REPO}.extraHeader`],
      ['GIT_CONFIG_VALUE_4', `Authorization: Basic ${TOKEN_HEADER}`],
      ['GIT_CONFIG_KEY_5', `http.${REPO}.followRedirects`],
      ['GIT_CONFIG_VALUE_5', 'false'],
    ]);
  });

  it('refuses redirects after an operator\'s setting that follows them, since git takes the last', () => {
    const key = `http.${REPO}.followRedirects`;
    const operator = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'true' };
    const command = gitCommand(LOOKUP, { login: { repoUrl: REPO, env: { ...operator, GIT_AUTH_TOKEN: TOKEN } } });

    // What git finds: the command's environment, laid over the operator's.
    const env: Readonly<Record<string, string | undefined>> = { ...operator, ...command.env };
    const values = Array.from({ length: Number(env['GIT_CONFIG_COUNT']) }, (_, at) => at)
      .filter((at) => env[`GIT_CONFIG_KEY_${at}`] === key)
      .map((at) => env[`GIT_CONFIG_VALUE_${at}`]);
    expect(values).toEqual(['true', 'false']);
  });

  it.each(['', 'two', '-1', '1.5'])('numbers the login from 0 when the operator\'s count is "%s"', (count) => {
    const { env } = gitCommand(LOOKUP, { login: { repoUrl: REPO, env: { GIT_AUTH_TOKEN: TOKEN, GIT_CONFIG_COUNT: count } } });

    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'credential.helper' });
  });

  it.each([['empty', ''], ['unset', undefined]])('is the plain command when the token is %s', (_how, token) => {
    const env = { GIT_AUTH_TOKEN: token, GIT_CONFIG_COUNT: '2' };

    expect(gitCommand(LOOKUP, { login: { repoUrl: REPO, env } })).toStrictEqual(gitCommand(LOOKUP));
  });
});
