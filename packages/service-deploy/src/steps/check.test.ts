import type { InputSource } from '../input.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFakeRunner } from '../../tests/fake-runner.js';
import { dockerCommand, gitCommand, REMOTE_COMMANDS, sftpListCommand, sshCommand } from '../commands.js';

import { check } from './check.js';

const TAG = 'v1.4.0';
const APP_ID = 'orders';
const REPO = 'https://git.example.com/acme/orders-app.git';
const ALIAS = 'deploy-host';
const REGISTRY = 'registry.example.com:5000';
const ROOT = '/srv/apps';
const NETWORK = 'proxy-net';
const FOLDER = `${ROOT}/${APP_ID}`;
const SECRET = 'fake-token-abcd';

const SHELL_CHARACTERS = [
  ['a semicolon', ';'],
  ['a dollar sign', '$'],
  ['a space', ' '],
  ['a backtick', '`'],
  ['a newline', '\n'],
] as const;

type Answer = Partial<CommandResult>;

/** What everything a check asks answers with; a key left out keeps the answer that leaves no gap. */
interface World {
  readonly buildx?: Answer;
  readonly git?: Answer;
  readonly tag?: Answer;
  readonly anonymous?: Answer;
  readonly manifest?: Answer;
  readonly hostKeys?: Answer;
  readonly sshConfig?: Answer;
  readonly grep?: Answer;
  readonly docker?: Answer;
  readonly network?: Answer;
  readonly compose?: Answer;
  readonly account?: Answer;
  readonly daemon?: Answer;
  readonly listing?: Answer;
}

const FOUND: Answer = { stdout: `${'a'.repeat(40)}\trefs/tags/${TAG}\n` };
const NO_CONNECTION: Answer = { exitCode: 255, stderr: 'ssh: connect to host 192.0.2.10 port 22: No route to host\n' };
const NO_DOCKER_CONNECTION: Answer = {
  exitCode: 1,
  stderr: 'error during connect: command [ssh -T -- deploy-host docker system dial-stdio] has exited with exit status 255\n',
};

/** Both warnings and no gap. */
const WARNINGS: World = { grep: { stdout: 'README.md\n' }, daemon: { stdout: '{}' } };

const UNREACHABLE: World = {
  docker: NO_DOCKER_CONNECTION,
  network: NO_DOCKER_CONNECTION,
  compose: NO_CONNECTION,
  account: NO_CONNECTION,
  daemon: NO_CONNECTION,
  listing: NO_CONNECTION,
  hostKeys: NO_CONNECTION,
};

function listed(...entries: readonly (readonly [mode: string, name: string])[]): Answer {
  const lines = entries.map(([mode, name]) => `${mode}    ? 1000     1000         4096 Dec 28 03:25 ${FOLDER}/${name}`);
  return { stdout: [`sftp> ls -lan ${FOLDER}`, ...lines, ''].join('\n') };
}

const READY = listed(
  ['drwxr-xr-x', '.'],
  ['-rw-------', '.env'],
  ['-rw-r--r--', 'compose.override.yaml'],
  ['drwxr-xr-x', 'data'],
);

function fakeWorld(world: World = {}) {
  return createFakeRunner([
    { when: 'docker buildx version', answer: world.buildx },
    { when: 'git --version', answer: world.git },
    { when: 'git ls-remote', answer: world.tag ?? FOUND },
    { when: /^git -c credential\.helper= .* ls-remote /, answer: world.anonymous ?? FOUND },
    { when: 'docker --debug manifest inspect', answer: world.manifest },
    { when: /^ssh .* grep -o /, answer: world.hostKeys ?? { stdout: `"auths":\n"${REGISTRY}":\n"auth":\n` } },
    { when: /^ssh -G /, answer: world.sshConfig ?? { stdout: 'hostname host.example.com\n' } },
    { when: /^git .* grep /, answer: world.grep ?? { exitCode: 1 } },
    { when: 'docker version', answer: world.docker },
    { when: 'docker network inspect', answer: world.network ?? { stdout: `${NETWORK}\n` } },
    { when: /^ssh .* docker compose version$/, answer: world.compose },
    { when: /^ssh .* getent passwd 1000$/, answer: world.account },
    { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: world.daemon ?? { stdout: '{"builder":{"gc":{"defaultKeepStorage":"20GB"}}}' } },
    { when: 'sftp', answer: world.listing ?? READY },
  ].map(({ when, answer = {} }) => ({ when, answer })));
}

let dockerConfig: string;
let noDockerConfig: string;

beforeAll(() => {
  // Without a folder of its own a test would read the Docker login of the machine it runs on.
  dockerConfig = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  noDockerConfig = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  writeFileSync(join(dockerConfig, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: SECRET } } }));
});

afterAll(() => {
  for (const folder of [dockerConfig, noDockerConfig]) rmSync(folder, { recursive: true });
});

interface Given {
  readonly tag?: string;
  readonly name?: string;
  readonly env?: InputSource['env'];
}

function sourceOf({ tag = TAG, name = APP_ID, env = {} }: Given = {}): InputSource {
  return {
    tag,
    manifest: { name, repository: REPO },
    env: {
      DEPLOY_SSH_HOST: ALIAS,
      DEPLOY_REGISTRY: REGISTRY,
      DEPLOY_ROOT: ROOT,
      DEPLOY_PROXY_NETWORK: NETWORK,
      DOCKER_CONFIG: dockerConfig,
      ...env,
    },
  };
}

async function run(world: World = {}, given: Given = {}) {
  const fake = fakeWorld(world);
  const record = await check(fake.run, sourceOf(given));
  expect(fake.unscripted).toEqual([]);
  const troubles = record.findings.filter(({ status }) => status !== 'ok');
  return { record, calls: fake.calls, troubles };
}

describe('bad input', () => {
  it.each(SHELL_CHARACTERS)('stops a tag with %s before any command', async (_what, character) => {
    for (const tag of [`v1.4${character}0`, `${TAG}${character}`, `${TAG}${character} rm -rf /`]) {
      const { record, calls } = await run({}, { tag });

      expect(calls).toHaveLength(0);
      expect(record).toMatchObject({ step: 'check', status: 'failed', images: [] });
      expect(record.findings).toEqual([{ name: 'tag', status: 'gap', detail: expect.any(String), fix: expect.any(String) }]);
      expect(JSON.stringify(record)).not.toContain('v1.4');
    }
  });

  it.each(SHELL_CHARACTERS)('stops an APP_ID with %s before any command', async (_what, character) => {
    for (const name of [`ord${character}ers`, `${APP_ID}${character}`, `@acme/${APP_ID}${character} rm -rf /`]) {
      const { record, calls } = await run({}, { name });

      expect(calls).toHaveLength(0);
      expect(record).toMatchObject({ step: 'check', status: 'failed', images: [] });
      expect(record.findings).toEqual([{ name: 'app-id', status: 'gap', detail: expect.any(String), fix: expect.any(String) }]);
      expect(JSON.stringify(record)).not.toContain('rm -rf');
    }
  });

  it('names every value that cannot be used in one run', async () => {
    const { record, calls } = await run({}, { tag: '', name: 'Orders', env: { DEPLOY_SSH_HOST: '-oProxyCommand=id', DEPLOY_ROOT: undefined } });

    expect(calls).toHaveLength(0);
    expect(record.findings.map(({ name }) => name)).toEqual(['tag', 'app-id', 'ssh-host', 'deploy-root']);
    expect(record.summary).toBe('4 input values cannot be used, so nothing was checked');
  });
});

describe('a full run', () => {
  it('is done when nothing is missing', async () => {
    const { record } = await run();

    expect(record).toMatchObject({ step: 'check', status: 'done', summary: 'no gap found for orders at v1.4.0', images: [] });
    expect(record.findings.map(({ name, status }) => `${name}: ${status}`)).toEqual([
      'buildx: ok',
      'git: ok',
      'tag-on-remote: ok',
      'repo-access: ok',
      'registry-access: ok',
      'registry-login: ok',
      'host-registry-login: ok',
      'tracked-files: ok',
      'docker: ok',
      'compose: ok',
      'proxy-network: ok',
      'app-folder: ok',
      'env-file: ok',
      'compose-override: ok',
      'unfinished-deploy: ok',
      'data-folder: ok',
      'build-cache: ok',
    ]);
  });

  it('names every gap at once, each with its fix', async () => {
    const world: World = {
      ...WARNINGS,
      buildx: { exitCode: 1 },
      git: { exitCode: 1 },
      tag: { exitCode: 2 },
      anonymous: { exitCode: 128 },
      manifest: { exitCode: 1, stderr: 'unauthorized: authentication required\n' },
      hostKeys: { exitCode: 2 },
      docker: { exitCode: 1 },
      network: { exitCode: 1, stderr: `Error response from daemon: network ${NETWORK} not found\n` },
      compose: { exitCode: 1 },
      listing: listed(['drwxr-xr-x', '.'], ['-rw-r--r--', 'compose.next.yaml']),
    };
    const { record, troubles } = await run(world, { env: { DOCKER_CONFIG: noDockerConfig } });

    expect(record.status).toBe('failed');
    expect(record.summary).toBe('14 gaps to close before orders can be deployed at v1.4.0, and 2 warnings');
    expect(troubles.map(({ name, status }) => `${name}: ${status}`)).toEqual([
      'buildx: gap',
      'git: gap',
      'tag-on-remote: gap',
      'repo-access: gap',
      'registry-access: gap',
      'registry-login: gap',
      'host-registry-login: gap',
      'tracked-files: warning',
      'docker: gap',
      'compose: gap',
      'proxy-network: gap',
      'env-file: gap',
      'compose-override: gap',
      'unfinished-deploy: gap',
      'data-folder: gap',
      'build-cache: warning',
    ]);
    for (const { fix } of troubles) expect(fix).toBeTruthy();
  });

  it('fails on a single gap', async () => {
    const { record } = await run({ compose: { exitCode: 1 } });

    expect(record).toMatchObject({ status: 'failed', summary: '1 gap to close before orders can be deployed at v1.4.0' });
  });

  it('is done with warnings alone, and keeps them with their fixes', async () => {
    const { record, troubles } = await run(WARNINGS);

    expect(record).toMatchObject({ status: 'done', summary: 'no gap found for orders at v1.4.0, but 2 warnings' });
    expect(troubles.map(({ name, status }) => `${name}: ${status}`)).toEqual(['tracked-files: warning', 'build-cache: warning']);
    for (const { fix } of troubles) expect(fix).toBeTruthy();
  });

  it('still checks this machine when the host cannot be reached', async () => {
    const { record, calls, troubles } = await run({ ...UNREACHABLE, tag: { exitCode: 2 } });

    expect(calls).toHaveLength((await run()).calls.length);
    expect(record.status).toBe('failed');
    expect(troubles.map(({ name }) => name)).toEqual([
      'tag-on-remote',
      'host-registry-login',
      'docker',
      'compose',
      'proxy-network',
      'app-folder',
      'build-cache',
    ]);
    for (const { detail } of troubles.slice(1)) expect(detail).toContain('the ssh connection to the host failed');
  });

  it('answers a runner that throws with a gap, and keeps the other findings', async () => {
    const fake = fakeWorld();
    const broken: Runner = async (command) => {
      if (command.program === 'sftp') throw new Error(`cannot run with ${SECRET}`);
      return fake.run(command);
    };
    const record = await check(broken, sourceOf());

    expect(record.status).toBe('failed');
    expect(record.findings.filter(({ status }) => status !== 'ok')).toEqual([
      { name: 'host-checks', status: 'gap', detail: expect.any(String), fix: expect.any(String) },
    ]);
    expect(record.findings.map(({ name }) => name)).toContain('registry-login');
    expect(JSON.stringify(record)).not.toContain(SECRET);
  });
});

/** Every command a check may run, by what it reads. Each pattern holds the whole command. */
const READS = [
  ['the version of buildx', /^docker buildx version$/],
  ['the version of git', /^git --version$/],
  ['the tag on the remote', /^git ls-remote --exit-code --tags -- \S+ \S+$/],
  ['the tag without a login', /^git -c credential\.helper= -c http\.\S+\.extraHeader= -c url\.\S+\.insteadOf=\S+ ls-remote --exit-code --tags -- \S+ \S+$/],
  ['the base image\'s manifest', /^docker --debug manifest inspect \S+$/],
  ['the key names of the host\'s Docker config', /^ssh -T -o BatchMode=yes -- \S+ grep -o '[^']+' ~\/\.docker\/config\.json$/],
  ['what the alias stands for', /^ssh -G -o BatchMode=yes -- \S+$/],
  ['the tracked files', /^git -c core\.quotePath=false grep (?:--(?:no-color|full-name|files-with-matches|ignore-case|extended-regexp) )+(?:-e \S+ )+-- :\/$/],
  ['the version of the host\'s Docker', /^docker version --format \S+$/],
  ['the proxy network', /^docker network inspect --format \S+ \S+$/],
  ['the version of the host\'s Compose', /^ssh -T -o BatchMode=yes -- \S+ docker compose version$/],
  ['the account with uid 1000', /^ssh -T -o BatchMode=yes -- \S+ getent passwd 1000$/],
  ['the settings of the host\'s Docker', /^ssh -T -o BatchMode=yes -- \S+ cat \/etc\/docker\/daemon\.json$/],
  ['the app\'s folder', /^sftp -b - -o BatchMode=yes -- \S+ < ls -lan \S+\n$/],
] as const;

function lineOf({ program, args, stdin }: Command): string {
  const line = [program, ...args].join(' ');
  return stdin === undefined
    ? line
    : `${line} < ${stdin}`;
}

/** What a command reads, or an empty list when it is none of {@link READS}. */
function readsOf(command: Command): readonly string[] {
  return READS.flatMap(([what, pattern]) => pattern.test(lineOf(command))
    ? [what]
    : []);
}

describe('the commands of a full run', () => {
  it.each(READS)('ask once for %s', async (what) => {
    const { calls } = await run({}, { env: { GIT_AUTH_TOKEN: SECRET } });

    expect(calls.filter((command) => readsOf(command).includes(what))).toHaveLength(1);
  });

  it.each([
    ['that is ready', {}],
    ['with warnings', WARNINGS],
    ['that cannot be reached', UNREACHABLE],
  ])('only read, on a host %s', async (_which, world) => {
    const { calls } = await run(world);

    expect(calls).toHaveLength(READS.length);
    expect(calls.filter((command) => readsOf(command).length !== 1).map(lineOf)).toEqual([]);
  });

  it.each([
    ['a login', dockerCommand(['login', REGISTRY])],
    ['a container', dockerCommand(['run', '--rm', 'service-base'])],
    ['a new network', dockerCommand(['network', 'create', NETWORK])],
    ['a push of a tag', gitCommand(['push', 'origin', TAG])],
    ['a lookup through another program', gitCommand(['-c', 'core.sshCommand=id', 'ls-remote', '--exit-code', '--tags', '--', REPO, TAG])],
    ['a second remote command', { ...sshCommand(ALIAS, 'composeVersion'), args: ['-T', '-o', 'BatchMode=yes', '--', ALIAS, 'docker compose version; id'] }],
    ['an upload', { ...sftpListCommand(ALIAS, FOLDER), stdin: 'put .env\n' }],
    ['an upload after the listing', { ...sftpListCommand(ALIAS, FOLDER), stdin: `ls -lan ${FOLDER}\nput .env\n` }],
  ])('would not pass with %s among them', (_what, command) => {
    expect(readsOf(command)).toEqual([]);
  });

  it('give ssh the alias as its destination and a constant, and no other value', async () => {
    const { calls } = await run({}, { env: { GIT_AUTH_TOKEN: SECRET } });
    const constants: readonly string[] = Object.values(REMOTE_COMMANDS);
    const values = [TAG, APP_ID, REPO, REGISTRY, ROOT, NETWORK, SECRET];
    const ssh = calls.filter(({ program }) => program === 'ssh');

    expect(ssh).toHaveLength(5);
    for (const command of ssh) {
      const { args } = command;
      const destination = args.indexOf('--') + 1;
      expect(args[destination]).toBe(ALIAS);
      expect(args.filter((arg) => arg.includes(ALIAS))).toHaveLength(1);
      expect(args[0] === '-G'
        ? args.length === destination + 1
        : args.length === destination + 2 && constants.includes(args[destination + 1]!)).toBe(true);
      expect(values.filter((value) => JSON.stringify(command).includes(value))).toEqual([]);
    }

    // The same search finds each value but the token in the other commands, so it can find one.
    const others = JSON.stringify(calls.filter(({ program }) => program !== 'ssh'));
    expect(values.filter((value) => !others.includes(value))).toEqual([SECRET]);
  });
});
