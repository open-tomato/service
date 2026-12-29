import type { RemoteCommand } from './commands.js';

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  dockerCommand,
  gitCommand,
  QUICK_TIMEOUT_MS,
  REMOTE_COMMANDS,
  sftpListCommand,
  sshCommand,
  sshConfigCommand,
} from './commands.js';

const HOST = 'deploy-host';
const TOKEN = 'fake-token-abcd';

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

describe('gitCommand', () => {
  it('turns every prompt off and carries no token without a login', () => {
    expect(gitCommand(['ls-remote', '--exit-code', '--tags', 'https://git.example.com/acme/orders.git'])).toStrictEqual({
      program: 'git',
      args: ['ls-remote', '--exit-code', '--tags', 'https://git.example.com/acme/orders.git'],
      env: { GIT_AUTH_TOKEN: undefined, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
      timeoutMs: QUICK_TIMEOUT_MS,
    });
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
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: `http.${REPO}.extraHeader`,
        GIT_CONFIG_VALUE_1: '',
        GIT_CONFIG_KEY_2: `http.${REPO}.extraHeader`,
        GIT_CONFIG_VALUE_2: `Authorization: Basic ${TOKEN_HEADER}`,
      },
    });
  });

  it('numbers the login after the operator\'s own settings, and repeats none of those', () => {
    const env = { GIT_AUTH_TOKEN: TOKEN, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.proxy', GIT_CONFIG_VALUE_0: 'http://proxy.example.com' };
    const command = gitCommand(LOOKUP, { login: { repoUrl: REPO, env } });

    expect(Object.entries(command.env ?? {}).filter(([name]) => name.startsWith('GIT_CONFIG_'))).toEqual([
      ['GIT_CONFIG_COUNT', '5'],
      ['GIT_CONFIG_KEY_2', 'credential.helper'],
      ['GIT_CONFIG_VALUE_2', ''],
      ['GIT_CONFIG_KEY_3', `http.${REPO}.extraHeader`],
      ['GIT_CONFIG_VALUE_3', ''],
      ['GIT_CONFIG_KEY_4', `http.${REPO}.extraHeader`],
      ['GIT_CONFIG_VALUE_4', `Authorization: Basic ${TOKEN_HEADER}`],
    ]);
  });

  it.each(['', 'two', '-1', '1.5'])('numbers the login from 0 when the operator\'s count is "%s"', (count) => {
    const { env } = gitCommand(LOOKUP, { login: { repoUrl: REPO, env: { GIT_AUTH_TOKEN: TOKEN, GIT_CONFIG_COUNT: count } } });

    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'credential.helper' });
  });

  it.each([['empty', ''], ['unset', undefined]])('is the plain command when the token is %s', (_how, token) => {
    const env = { GIT_AUTH_TOKEN: token, GIT_CONFIG_COUNT: '2' };

    expect(gitCommand(LOOKUP, { login: { repoUrl: REPO, env } })).toStrictEqual(gitCommand(LOOKUP));
  });
});
