import type { Command, CommandResult, Runner } from '../runner.js';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createFakeRunner } from '../../tests/fake-runner.js';
import { gitCommand, QUICK_TIMEOUT_MS, REMOTE_COMMANDS } from '../commands.js';
import { createRunner } from '../runner.js';

import { checkLocal } from './local.js';

const REPO = 'https://git.example.com/acme/orders.git';
const REGISTRY = 'registry.example.com:5000';
const IMAGE = `${REGISTRY}/open-tomato/service-base:1.0.0`;
const INPUT = { appId: 'orders', tag: 'v1.4.0', repoUrl: REPO, sshHost: 'deploy-host', registry: REGISTRY } as const;
const SECRET = 'fake-token-abcd';
/** The form a token takes in the header that logs in with it. */
const encoded = (token: string) => Buffer.from(`x-access-token:${token}`).toString('base64');
const LOOKUP = ['ls-remote', '--exit-code', '--tags', '--', REPO, 'refs/tags/v1.4.0'];
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const LOGIN = { auths: { [REGISTRY]: { auth: SECRET } } };

type Answer = Partial<CommandResult>;

/** What this machine, the remotes and the host answer; a key left out keeps the answer that leaves no gap. */
interface Machine {
  readonly buildx?: Answer;
  readonly git?: Answer;
  /** The tag's lookup with this machine's own git settings. */
  readonly tag?: Answer;
  /** The same lookup without any login. */
  readonly anonymous?: Answer;
  /** Whether the tag is in this clone. */
  readonly tagHere?: Answer;
  /** The template at the tag. */
  readonly template?: Answer;
  readonly manifest?: Answer;
  readonly hostKeys?: Answer;
  readonly sshConfig?: Answer;
  readonly grep?: Answer;
  /** This machine's Docker config: a value for JSON, a text as it is, `null` for no file. */
  readonly dockerConfig?: unknown;
  readonly token?: string;
  readonly input?: Partial<Record<keyof typeof INPUT, string>>;
}

const FOUND: Answer = { stdout: `${'a'.repeat(40)}\trefs/tags/v1.4.0\n` };
const NO_ANSWER: Answer = { exitCode: 128, stderr: 'fatal: could not read Username for \'https://git.example.com\': terminal prompts disabled\n' };
const UNKNOWN_MANIFEST: Answer = {
  exitCode: 1,
  stderr: `time="2026-12-28T03:34:22Z" level=debug msg="continuing on error (errcode.Errors) manifest unknown: manifest unknown"\nno such manifest: ${IMAGE}\n`,
};
const NO_CONNECTION: Answer = { exitCode: 255, stderr: 'ssh: connect to host 192.0.2.10 port 22: No route to host\n' };

const folders: string[] = [];

function scratch(): string {
  const folder = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  folders.push(folder);
  return folder;
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

function envOf({ dockerConfig = LOGIN, token }: Machine): Record<string, string | undefined> {
  const folder = scratch();
  if (dockerConfig !== null) {
    const text = typeof dockerConfig === 'string'
      ? dockerConfig
      : JSON.stringify(dockerConfig);
    writeFileSync(join(folder, 'config.json'), text);
  }
  return { DOCKER_CONFIG: folder, GIT_AUTH_TOKEN: token };
}

function fakeMachine(machine: Machine = {}) {
  return createFakeRunner([
    { when: 'docker buildx version', answer: machine.buildx ?? { stdout: 'github.com/docker/buildx v0.30.1\n' } },
    { when: 'git --version', answer: machine.git ?? { stdout: 'git version 2.53.0\n' } },
    { when: 'git ls-remote', answer: machine.tag ?? FOUND },
    { when: /^git -c credential\.helper= .* ls-remote /, answer: machine.anonymous ?? FOUND },
    { when: 'git rev-parse', answer: machine.tagHere ?? { stdout: `${'a'.repeat(40)}\n` } },
    { when: 'git show', answer: machine.template ?? { stdout: TEMPLATE } },
    { when: 'docker --debug manifest inspect', answer: machine.manifest ?? { stdout: '{}\n' } },
    { when: /^ssh .* grep -o /, answer: machine.hostKeys ?? { stdout: `"auths":\n"${REGISTRY}":\n"auth":\n` } },
    { when: /^ssh -G /, answer: machine.sshConfig ?? { stdout: 'host deploy-host\nhostname host.example.com\nport 22\n' } },
    { when: /^git .* grep /, answer: machine.grep ?? { exitCode: 1 } },
  ]);
}

async function run(machine: Machine = {}) {
  const fake = fakeMachine(machine);
  const findings = await checkLocal(fake.run, { ...INPUT, ...machine.input }, envOf(machine));
  expect(fake.unscripted).toEqual([]);
  return { findings, calls: fake.calls };
}

/** The one finding called `name`. */
async function finding(name: string, machine: Machine = {}) {
  const found = (await run(machine)).findings.filter((each) => each.name === name);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** The findings that are not `ok`, as `<name>: <status>`. */
async function troubles(machine: Machine) {
  return (await run(machine)).findings.filter(({ status }) => status !== 'ok').map(({ name, status }) => `${name}: ${status}`);
}

describe('checkLocal', () => {
  it('finds no gap on a machine that is ready', async () => {
    const { findings } = await run();

    expect(findings.map(({ name, status }) => `${name}: ${status}`)).toEqual([
      'buildx: ok',
      'git: ok',
      'tag-on-remote: ok',
      'compose-template: ok',
      'repo-access: ok',
      'registry-access: ok',
      'registry-login: ok',
      'host-registry-login: ok',
      'tracked-files: ok',
    ]);
  });

  it('only asks, each time with a limit and with the token in no argument', async () => {
    const { calls } = await run({ token: SECRET });

    expect(calls.map(({ program, args }) => [program, ...args]).slice(0, -1)).toEqual([
      ['docker', 'buildx', 'version'],
      ['git', '--version'],
      ['git', ...LOOKUP],
      ['git', '-c', 'credential.helper=', '-c', `http.${REPO}.extraHeader=`, '-c', `url.${REPO}.insteadOf=${REPO}`, ...LOOKUP],
      ['git', 'rev-parse', '--verify', '--quiet', 'refs/tags/v1.4.0'],
      ['git', 'show', 'refs/tags/v1.4.0:./deploy/compose.yaml'],
      ['docker', '--debug', 'manifest', 'inspect', IMAGE],
      ['ssh', '-T', '-o', 'BatchMode=yes', '--', 'deploy-host', REMOTE_COMMANDS.dockerConfigKeys],
      ['ssh', '-G', '-o', 'BatchMode=yes', '--', 'deploy-host'],
    ]);
    expect(calls.at(-1)?.args).toContain('grep');
    expect(calls.every(({ timeoutMs }) => timeoutMs === QUICK_TIMEOUT_MS)).toBe(true);
    expect(calls.filter(({ program }) => program === 'git').every(({ env }) => env?.['GIT_TERMINAL_PROMPT'] === '0')).toBe(true);
    expect(calls.some(({ env }) => env !== undefined && 'DOCKER_HOST' in env)).toBe(false);
    const spoken = JSON.stringify(calls.map(({ args, stdin }) => [args, stdin]));
    for (const form of [SECRET, encoded(SECRET)]) expect(spoken).not.toContain(form);
    expect(calls.every(({ env }) => env !== undefined && 'GIT_AUTH_TOKEN' in env && env['GIT_AUTH_TOKEN'] === undefined)).toBe(true);
  });

  it('names every gap in one run, each with a fix', async () => {
    const machine: Machine = {
      buildx: { exitCode: 1 },
      git: { exitCode: 1 },
      tag: { exitCode: 2 },
      anonymous: NO_ANSWER,
      tagHere: { exitCode: 1 },
      template: { exitCode: 128 },
      manifest: { exitCode: 1, stderr: 'denied: requested access to the resource is denied\n' },
      dockerConfig: null,
      hostKeys: { exitCode: 2 },
      grep: { stdout: 'README.md\n' },
    };

    expect(await troubles(machine)).toEqual([
      'buildx: gap',
      'git: gap',
      'tag-on-remote: gap',
      'compose-template: gap',
      'repo-access: gap',
      'registry-access: gap',
      'registry-login: gap',
      'host-registry-login: gap',
      'tracked-files: warning',
    ]);
    for (const { status, fix } of (await run(machine)).findings) expect(Boolean(fix)).toBe(status !== 'ok');
  });
});

describe('the programs on this machine', () => {
  it('names buildx when only the plugin is missing', async () => {
    const { status, detail, fix } = await finding('buildx', { buildx: { exitCode: 1, stderr: 'docker: unknown command: docker buildx\n' } });

    expect(status).toBe('gap');
    expect(detail).toContain('buildx');
    expect(fix).toContain('buildx plugin');
  });

  it('says docker itself is missing, in every check that needs it', async () => {
    const missing: Answer = { exitCode: 127, stderr: 'docker: could not be started (ENOENT)\n' };

    for (const name of ['buildx', 'registry-access']) {
      const { status, detail } = await finding(name, { buildx: missing, manifest: missing });
      expect(status).toBe('gap');
      expect(detail).toContain('docker could not be started on this machine');
    }
  });

  it('says git is missing, in every check that needs it', async () => {
    const missing: Answer = { exitCode: 127, stderr: 'git: could not be started (ENOENT)\n' };
    const machine: Machine = { git: missing, tag: missing, anonymous: missing, tagHere: missing, template: missing, grep: missing };

    expect(await troubles(machine)).toEqual(['git: gap', 'tag-on-remote: gap', 'compose-template: gap', 'repo-access: gap', 'tracked-files: warning']);
    for (const name of ['git', 'tag-on-remote', 'compose-template', 'repo-access', 'tracked-files']) {
      expect((await finding(name, machine)).detail).toContain('git could not be started on this machine');
    }
  });
});

describe('the tag on the remote', () => {
  it.each([
    ['the remote has no such tag', { exitCode: 2 }],
    ['the answer names another ref only', { stdout: `${'a'.repeat(40)}\trefs/tags/old/refs/tags/v1.4.0\n` }],
  ])('is a gap that says to push it when %s', async (_when, tag) => {
    const { status, detail, fix } = await finding('tag-on-remote', { tag });

    expect(status).toBe('gap');
    expect(detail).toContain('v1.4.0 is not on the app\'s remote');
    expect(fix).toContain('git push origin v1.4.0');
  });

  it('is not called missing when the remote gave no answer', async () => {
    const { status, detail } = await finding('tag-on-remote', { tag: NO_ANSWER });

    expect(status).toBe('gap');
    expect(detail).toContain('could not be checked');
    expect(detail).not.toContain('is not on');
  });

  it('says so when the remote was too slow', async () => {
    const slow: Answer = { exitCode: 124, stderr: 'git: stopped after 30000 ms without an end\n' };

    expect((await finding('tag-on-remote', { tag: slow })).detail).toContain('the app\'s remote did not answer in time');
  });
});

describe('the template at the tag', () => {
  it('is a gap whose fix fetches the tags when the tag is not in this clone', async () => {
    const machine: Machine = { tagHere: { exitCode: 1 }, template: { exitCode: 128, stderr: 'fatal: invalid object name\n' } };

    expect(await troubles(machine)).toEqual(['compose-template: gap']);
    const { detail, fix } = await finding('compose-template', machine);
    expect(detail).toContain('v1.4.0 is not in this clone');
    expect(fix).toContain('git fetch --tags');
  });

  it('is a gap that names the file when the tag holds none', async () => {
    const machine: Machine = { template: { exitCode: 128, stderr: 'fatal: path does not exist\n' } };

    expect(await troubles(machine)).toEqual(['compose-template: gap']);
    const { detail, fix } = await finding('compose-template', machine);
    expect(detail).toContain('no deploy/compose.yaml in the tag v1.4.0');
    expect(fix).toContain('deploy a tag that holds it');
    expect(fix).not.toContain('git fetch');
  });

  it.each([
    ['the name is not the slot\'s', TEMPLATE.replace('name: ${APP_ID}-${APP_SLOT}', 'name: orders'), 'top-level "name"'],
    ['a blank is missing', TEMPLATE.replaceAll('${APP_REPO}', 'acme/orders'), '${APP_REPO}'],
    ['a blank has a default', TEMPLATE.replaceAll('${APP_TAG}', '${APP_TAG:-latest}'), 'APP_TAG in another form'],
    ['a label is missing', TEMPLATE.replaceAll('open-tomato.deploy:', 'deploy:'), 'open-tomato.deploy'],
    ['the file is empty', '', 'top-level "name"'],
  ])('is a gap with the reason when %s', async (_when, stdout, reason) => {
    const machine: Machine = { template: { stdout } };

    expect(await troubles(machine)).toEqual(['compose-template: gap']);
    const { detail, fix } = await finding('compose-template', machine);
    expect(detail).toContain(reason);
    expect(fix).toContain('deploy/compose.yaml');
  });

  it.each<[string, Machine, string]>([
    ['the folder is in no repo', { tagHere: { exitCode: 128 }, template: { exitCode: 128 } }, 'git could not read'],
    ['git is too slow to give the file', { template: { exitCode: 124 } }, 'did not answer in time'],
  ])('is not called missing when %s', async (_when, machine, reason) => {
    const { status, detail } = await finding('compose-template', machine);

    expect(status).toBe('gap');
    expect(detail).toContain('could not be read');
    expect(detail).toContain(reason);
  });

  it('is told apart by the real git, from the app\'s folder inside its repo', async () => {
    const repo = scratch();
    const folder = join(repo, 'app');
    mkdirSync(join(folder, 'deploy'), { recursive: true });
    const git = createRunner();
    const inRepo: Runner = (command: Command) => git({
      ...command,
      args: ['-C', folder, ...command.args],
      // Nothing of the machine that runs the test, nor of a hook's repo.
      env: {
        ...command.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
    });
    const setUp = async (...args: readonly string[]) => {
      expect(await inRepo(gitCommand(args))).toMatchObject({ exitCode: 0 });
    };
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false'];
    await setUp('init', '--quiet');
    await setUp(...identity, 'commit', '--quiet', '--allow-empty', '--message', 'empty');
    await setUp('tag', 'v1.0.0');
    writeFileSync(join(folder, 'deploy', 'compose.yaml'), TEMPLATE);
    await setUp('add', '--all');
    await setUp(...identity, 'commit', '--quiet', '--message', 'template');
    await setUp('tag', 'v1.4.0');
    // A branch of that name is no tag, and what the folder holds now does not count.
    await setUp('branch', 'v2.0.0');
    writeFileSync(join(folder, 'deploy', 'compose.yaml'), 'name: changed\n');

    const fake = fakeMachine();
    const runner: Runner = (command) => ['rev-parse', 'show'].includes(command.args[0] ?? '')
      ? inRepo(command)
      : fake.run(command);
    const at = async (tag: string) => (await checkLocal(runner, { ...INPUT, tag }, envOf({})))
      .find(({ name }) => name === 'compose-template');

    expect(await at('v1.4.0')).toMatchObject({ status: 'ok' });
    expect(await at('v1.0.0')).toMatchObject({ status: 'gap', detail: expect.stringContaining('no deploy/compose.yaml') });
    expect(await at('v2.0.0')).toMatchObject({ status: 'gap', fix: expect.stringContaining('git fetch --tags') });
  });
});

describe('the tag\'s lookup with GIT_AUTH_TOKEN', () => {
  /** The lookup with this machine's settings, and the one without a login. */
  async function lookups(env: Readonly<Record<string, string | undefined>>) {
    const fake = fakeMachine();
    await checkLocal(fake.run, INPUT, { ...envOf({}), ...env });
    const asked = fake.calls.filter(({ args }) => args.includes('ls-remote'));
    expect(asked).toHaveLength(2);
    return { tag: asked[0]!, anonymous: asked[1]!, others: fake.calls.filter((call) => !asked.includes(call)) };
  }

  it('logs in through the environment, after the operator\'s own git settings', async () => {
    const env = { GIT_AUTH_TOKEN: SECRET, GIT_CONFIG_COUNT: '1' };
    const { tag } = await lookups(env);

    expect(tag).toStrictEqual(gitCommand(LOOKUP, { login: { repoUrl: REPO, env } }));
    expect(tag.args).toEqual(LOOKUP);
    expect(tag.env).toMatchObject({
      GIT_AUTH_TOKEN: undefined,
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_3: `http.${REPO}.extraHeader`,
      GIT_CONFIG_VALUE_3: `Authorization: Basic ${encoded(SECRET)}`,
      GIT_CONFIG_KEY_4: `http.${REPO}.followRedirects`,
      GIT_CONFIG_VALUE_4: 'false',
    });
  });

  it.each([['empty', ''], ['unset', undefined]])('is the plain one when the variable is %s', async (_how, token) => {
    expect((await lookups({ GIT_AUTH_TOKEN: token })).tag).toStrictEqual(gitCommand(LOOKUP));
  });

  it('gives the header to no other command, the lookup without a login included', async () => {
    const plain = await lookups({});
    const { tag, anonymous, others } = await lookups({ GIT_AUTH_TOKEN: SECRET });

    expect(anonymous).toStrictEqual(plain.anonymous);
    // The same search finds the header in the tag's lookup, so it can find one.
    expect(JSON.stringify(tag)).toContain(encoded(SECRET));
    expect(JSON.stringify([anonymous, ...others])).not.toContain(encoded(SECRET));
  });

  it('is a gap whose fix names the variable when the remote refuses the token', async () => {
    const machine: Machine = { tag: NO_ANSWER, anonymous: NO_ANSWER, token: SECRET };
    const { findings } = await run(machine);

    expect(await troubles(machine)).toEqual(['tag-on-remote: gap']);
    const found = await finding('tag-on-remote', machine);
    expect(found.detail).toContain('could not be checked');
    expect(found.fix).toContain('GIT_AUTH_TOKEN');
    for (const form of [SECRET, encoded(SECRET)]) expect(JSON.stringify(findings)).not.toContain(form);
  });

  it('does not name the variable when it is not set', async () => {
    expect((await finding('tag-on-remote', { tag: NO_ANSWER })).fix).not.toContain('GIT_AUTH_TOKEN');
  });

  describe('sent by the real git to servers on this machine', () => {
    const servers: Server[] = [];

    afterEach(async () => {
      await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      })));
    });

    /** Starts a server that is closed after the case, and gives the URL of the app's repo on it. */
    async function serve(answer: RequestListener): Promise<string> {
      const server = createServer(answer);
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject).listen(0, 'localhost', resolve);
      });
      return `http://localhost:${(server.address() as AddressInfo).port}/acme/orders.git`;
    }

    /** The real git with nothing of the machine that runs the test: no git settings, no hook's repo, no proxy. */
    function isolatedGit(config: string, operator: Command['env'] = {}): Runner {
      const home = scratch();
      writeFileSync(join(home, 'config'), config);
      const real = createRunner();
      return (command) => real({
        ...command,
        env: {
          HOME: home,
          GIT_CONFIG_GLOBAL: join(home, 'config'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: undefined,
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_DIR: undefined,
          no_proxy: 'localhost',
          ...operator,
          ...command.env,
        },
      });
    }

    const line = (text: string) => `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;
    const advertised = (...lines: readonly string[]) => `${line('# service=git-upload-pack\n')}0000${lines.map(line).join('')}0000`;
    const ADVERTISEMENT = { 'content-type': 'application/x-git-upload-pack-advertisement' };
    const RESULT = { 'content-type': 'application/x-git-upload-pack-result' };

    it('opens a private repo with the right token only, whatever login git has stored', async () => {
      const seen: (string | undefined)[] = [];
      const repoUrl = await serve(({ headers }, response) => {
        seen.push(headers.authorization);
        if (headers.authorization === `Basic ${encoded(SECRET)}`) {
          response.writeHead(200, ADVERTISEMENT).end(advertised(`${'a'.repeat(40)} refs/tags/v1.4.0\0\n`));
        } else {
          response.writeHead(401, { 'www-authenticate': 'Basic realm="fake"' }).end();
        }
      });
      // A stored login that the server accepts, so a lookup that still used it would pass with any token.
      const git = isolatedGit(`[credential]\n\thelper = "!f() { echo username=x-access-token; echo password=${SECRET}; }; f"\n`);
      const fake = fakeMachine();
      const runner: Runner = (command) => command.args.includes('ls-remote')
        ? git(command)
        : fake.run(command);
      const tagWith = async (token: string | undefined) => {
        seen.length = 0;
        const findings = await checkLocal(runner, { ...INPUT, repoUrl }, envOf({ token }));
        for (const form of [SECRET, encoded(SECRET), 'fake-token-wrong', encoded('fake-token-wrong')]) {
          expect(JSON.stringify(findings)).not.toContain(form);
        }
        return findings.find(({ name }) => name === 'tag-on-remote');
      };

      expect(await tagWith(SECRET)).toMatchObject({ status: 'ok' });
      // One request logged in at once; the other lookup had no login to send.
      expect(seen.map(String).sort()).toEqual([`Basic ${encoded(SECRET)}`, 'undefined']);

      expect(await tagWith('fake-token-wrong')).toMatchObject({ status: 'gap', fix: expect.stringContaining('GIT_AUTH_TOKEN') });
      expect(seen).toContain(`Basic ${encoded('fake-token-wrong')}`);
      expect(seen).not.toContain(`Basic ${encoded(SECRET)}`);

      // The control: without a token, the stored login does open the repo.
      expect(await tagWith(undefined)).toMatchObject({ status: 'ok' });
    });

    /** Runs the checks with one lookup alone going to the real git, and a repo whose server redirects to a second one. */
    async function redirected(lookup: 'tag' | 'anonymous', token?: string, operatorOf?: (repoUrl: string) => Command['env']) {
      const asked = { first: [] as string[], second: [] as string[] };
      const note = ({ method, headers }: IncomingMessage) => `${method} ${headers.authorization}`;
      // Protocol v2: git asks for the refs in a POST, where v0 lists them in the first answer.
      const second = await serve((request, response) => {
        asked.second.push(note(request));
        if (request.method === 'POST') response.writeHead(200, RESULT).end(`${line(`${'a'.repeat(40)} refs/tags/v1.4.0\n`)}0000`);
        else response.writeHead(200, ADVERTISEMENT).end(advertised('version 2\n', 'agent=fake\n', 'ls-refs\n', 'object-format=sha1\n'));
      });
      const repoUrl = await serve((request, response) => {
        asked.first.push(note(request));
        response.writeHead(301, { location: new URL(request.url!, second).href }).end();
      });

      const operator = operatorOf?.(repoUrl);
      const git = isolatedGit('', operator);
      const fake = fakeMachine();
      const answers: CommandResult[] = [];
      const findings = await checkLocal(async (command) => {
        const { args } = command;
        if (!args.includes('ls-remote') || (args[0] === 'ls-remote') !== (lookup === 'tag')) return fake.run(command);
        const answer = await git(command);
        answers.push(answer);
        return answer;
      }, { ...INPUT, repoUrl }, { ...envOf({ token }), ...operator });
      expect(answers).toHaveLength(1);
      return { asked, findings, answer: answers[0]!, onRemote: findings.find(({ name }) => name === 'tag-on-remote') };
    }

    it.each<[string, (repoUrl: string) => Command['env']]>([
      ['git has no setting for it', () => ({})],
      ['the operator\'s own settings follow every one', (repoUrl) => ({
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'http.followRedirects',
        GIT_CONFIG_VALUE_0: 'true',
        GIT_CONFIG_KEY_1: `http.${repoUrl}.followRedirects`,
        GIT_CONFIG_VALUE_1: 'true',
      })],
    ])('follows no redirect with the token when %s', async (_when, operatorOf) => {
      const { asked, findings, answer, onRemote } = await redirected('tag', SECRET, operatorOf);

      expect(asked).toEqual({ first: [`GET Basic ${encoded(SECRET)}`], second: [] });
      expect(onRemote).toMatchObject({ status: 'gap', detail: expect.stringContaining('gave no answer, or refused GIT_AUTH_TOKEN') });
      expect(onRemote?.fix).toMatch(/moved or was renamed.*"repository" in package\.json/);
      const printed = answer.stderr.split('\n').filter(Boolean);
      expect(printed).not.toEqual([]);
      for (const text of [SECRET, encoded(SECRET), ...printed]) expect(JSON.stringify(findings)).not.toContain(text);
    });

    it('follows a redirect where no token is sent', async () => {
      const followed = { first: ['GET undefined'], second: ['GET undefined', 'POST undefined'] };

      expect(await redirected('tag')).toMatchObject({ asked: followed, onRemote: { status: 'ok' } });
      expect(await redirected('anonymous', SECRET)).toMatchObject({ asked: followed, answer: { exitCode: 0 } });
    });
  });
});

describe('the repo\'s access for the build', () => {
  it('needs no token when the repo answers anonymously, even without the tag', async () => {
    expect(await finding('repo-access', { anonymous: { exitCode: 2 } })).toMatchObject({ status: 'ok' });
  });

  it('names the variable when only this machine\'s git login opens the repo', async () => {
    const machine: Machine = { anonymous: NO_ANSWER };

    expect(await troubles(machine)).toEqual(['repo-access: gap']);
    expect((await finding('repo-access', machine)).fix).toContain('GIT_AUTH_TOKEN');
  });

  it('counts an empty variable as unset', async () => {
    expect(await finding('repo-access', { anonymous: NO_ANSWER, token: '' })).toMatchObject({ status: 'gap' });
  });

  it('is satisfied by a token that is set, and repeats none of it', async () => {
    const found = await finding('repo-access', { anonymous: NO_ANSWER, token: SECRET });

    expect(found.status).toBe('ok');
    expect(found.detail).toContain('GIT_AUTH_TOKEN is set');
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });
});

describe('the registry\'s answer to this machine', () => {
  it.each([
    ['the image\'s manifest', { stdout: '{}\n' }],
    ['an unknown manifest', UNKNOWN_MANIFEST],
  ])('is accepted when it is %s', async (_what, manifest) => {
    expect(await finding('registry-access', { manifest })).toMatchObject({ status: 'ok' });
  });

  it.each([
    ['a refused login', 'Get "https://registry.example.com:5000/v2/": unauthorized: authentication required\n'],
    ['a refused image', 'denied: requested access to the resource is denied\n'],
    ['a missing login', 'Get "https://registry.example.com:5000/v2/": no basic auth credentials\n'],
    [
      'a refusal that Docker reports as an unknown manifest',
      `time="2026-12-28T03:34:22Z" level=debug msg="continuing on error (errcode.Errors) unauthorized: authentication required"\nno such manifest: ${IMAGE}\n`,
    ],
  ])('is a gap that names the login for %s', async (_what, stderr) => {
    const { status, detail, fix } = await finding('registry-access', { manifest: { exitCode: 1, stderr } });

    expect(status).toBe('gap');
    expect(detail).toContain('refused');
    expect(fix).toContain(`docker login ${REGISTRY}`);
  });

  it.each([
    ['no such host', 'failed to configure transport: error pinging v2 registry: dial tcp: lookup registry.example.com: no such host\n'],
    ['a proxy\'s error', 'received unexpected HTTP status: 502 Bad Gateway\n'],
    ['a rate limit', 'toomanyrequests: slow down\n'],
  ])('is a gap when it failed: %s', async (_what, stderr) => {
    const { status, detail, fix } = await finding('registry-access', { manifest: { exitCode: 1, stderr } });

    expect(status).toBe('gap');
    expect(detail).toContain('gave no usable answer');
    expect(fix).toContain(`docker manifest inspect ${IMAGE}`);
  });

  it('is a gap for a registry without https, which Docker reports as an unknown manifest', async () => {
    const stderr = `time="2026-12-28T03:34:34Z" level=debug msg="error pinging v2 registry: http: server gave HTTP response to HTTPS client with repo endpoint"\nno such manifest: ${IMAGE}\n`;
    const { status, detail } = await finding('registry-access', { manifest: { exitCode: 1, stderr } });

    expect(status).toBe('gap');
    expect(detail).toContain('https');
  });

  it('says so when the registry was too slow', async () => {
    const manifest: Answer = { exitCode: 124, stderr: 'docker: stopped after 30000 ms without an end\n' };

    expect((await finding('registry-access', { manifest })).detail).toContain('the registry did not answer in time');
  });
});

describe('the login stored on this machine', () => {
  it.each([
    ['in the file', LOGIN],
    ['as an identity token', { auths: { [REGISTRY]: { identitytoken: SECRET } } }],
    ['under the registry\'s URL', { auths: { [`https://${REGISTRY}/v1/`]: { auth: SECRET } } }],
    ['in a credential store', { auths: { [REGISTRY]: {} }, credsStore: 'pass' }],
    ['in a helper for this registry', { credHelpers: { [REGISTRY]: 'pass' } }],
  ])('is found %s', async (_where, dockerConfig) => {
    expect(await finding('registry-login', { dockerConfig })).toMatchObject({ status: 'ok' });
  });

  it.each([
    ['there is no Docker config', null],
    ['the config holds no login', {}],
    ['the login is for another registry', { auths: { 'other.example.com': { auth: SECRET } }, credsStore: 'pass' }],
    ['the login is for another port', { auths: { 'registry.example.com': { auth: SECRET } } }],
    ['the entry is empty and no store holds it', { auths: { [REGISTRY]: {} } }],
    ['the config is not an object', 'null'],
  ])('is a gap when %s', async (_when, dockerConfig) => {
    const machine: Machine = { dockerConfig };

    expect(await troubles(machine)).toEqual(['registry-login: gap']);
    expect((await finding('registry-login', machine)).fix).toContain(`"docker login ${REGISTRY}" on this machine`);
  });

  it('is a gap when the config is not JSON, which repeats none of it', async () => {
    const found = await finding('registry-login', { dockerConfig: `{"auths": ${SECRET}` });

    expect(found.status).toBe('gap');
    expect(found.detail).toContain('could not be read');
    expect(JSON.stringify(found)).not.toContain('fake');
  });

  it('is read from the home folder without a DOCKER_CONFIG', async () => {
    const home = scratch();
    mkdirSync(join(home, '.docker'));
    writeFileSync(join(home, '.docker', 'config.json'), JSON.stringify(LOGIN));

    const findings = await checkLocal(fakeMachine().run, INPUT, { HOME: home });

    expect(findings.find(({ name }) => name === 'registry-login')).toMatchObject({ status: 'ok' });
  });

  it('is found for Docker Hub under the name Docker stores it by, on both machines', async () => {
    const machine: Machine = {
      input: { registry: 'docker.io' },
      dockerConfig: { auths: { 'https://index.docker.io/v1/': { auth: SECRET } } },
      hostKeys: { stdout: '"auths":\n"https://index.docker.io/v1/":\n"auth":\n' },
    };

    expect(await troubles(machine)).toEqual([]);
  });
});

describe('the login stored on the host', () => {
  it.each([
    ['there is no Docker config', { exitCode: 2, stderr: 'grep: No such file or directory\n' }],
    ['the config holds no key', { exitCode: 1 }],
    ['the login is for another registry', { stdout: '"auths":\n"other.example.com":\n"auth":\n' }],
    ['the login is for another port', { stdout: '"auths":\n"registry.example.com":\n"auth":\n' }],
  ])('is a gap when %s', async (_when, hostKeys) => {
    const machine: Machine = { hostKeys };

    expect(await troubles(machine)).toEqual(['host-registry-login: gap']);
    expect((await finding('host-registry-login', machine)).fix).toContain(`"docker login ${REGISTRY}" on the host`);
  });

  it('is a gap that says so when the host cannot be reached', async () => {
    const { status, detail, fix } = await finding('host-registry-login', { hostKeys: NO_CONNECTION });

    expect(status).toBe('gap');
    expect(detail).toContain('the ssh connection to the host failed');
    expect(detail).not.toContain('192.0.2.10');
    expect(fix).toContain('ssh deploy-host');
  });
});

describe('the tracked files', () => {
  /** An address no fixture may spell out: the privacy hook refuses it. */
  const address = (...octets: readonly number[]) => octets.join('.');

  /** Runs the search `checkLocal` asks for with the real git, from a folder inside a scratch repo. */
  async function search(files: Readonly<Record<string, string>>, machine: Machine = {}): Promise<readonly string[]> {
    const repo = scratch();
    // Without this, a hook's GIT_DIR would point git at another repo.
    const options = { cwd: repo, env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' } as const;
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    mkdirSync(join(repo, 'inside'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], options);
    execFileSync('git', ['add', '--all'], options);
    writeFileSync(join(repo, 'untracked.txt'), 'registry.example.com');

    const { args } = (await run(machine)).calls.at(-1)!;
    return execFileSync('git', args, { ...options, cwd: join(repo, 'inside') }).split('\n')
      .filter(Boolean);
  }

  it('are searched whole for the registry, the host\'s name and each private range', async () => {
    expect(await search({
      'registry.md': 'image: Registry.Example.com/orders',
      'docs/host.md': 'ssh host.example.com',
      'a.txt': address(10, 0, 0, 1),
      'b.txt': `http://${address(172, 16, 0, 1)}:3000`,
      'c.txt': `v${address(192, 168, 1, 20)}.`,
      'd.txt': `${address(100, 64, 0, 1)}/10`,
      'clean.txt': `registryXexample.com 192.0.2.10 ${address(172, 32, 0, 1)} 1${address(10, 0, 0, 1)} ${address(10, 0, 0, 1)}.7 ${address(10, 0, 0, 1)}234`,
    })).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'docs/host.md', 'registry.md']);
  });

  it('are named with a control character escaped and an accent kept', async () => {
    const names = await search({ 'cafés.md': 'host.example.com', 'two\nlines.md': 'host.example.com' });

    expect(names).toEqual(['cafés.md', '"two\\nlines.md"']);
  });

  it('are each named in one warning', async () => {
    const { status, detail, fix } = await finding('tracked-files', { grep: { stdout: 'README.md\ndocs/a file.md\n' } });

    expect(status).toBe('warning');
    expect(detail).toContain('README.md, docs/a file.md');
    expect(fix).toBeTruthy();
  });

  /** The texts the search looks for besides the addresses. */
  async function searchedNames(machine: Machine) {
    const { args } = (await run(machine)).calls.at(-1)!;
    return args.filter((_arg, at) => args[at - 1] === '-e').slice(0, -1);
  }

  it.each([
    ['the alias stands for a name without a dot', { sshConfig: { stdout: 'hostname deploy-host\n' } }, ['registry\\.example\\.com']],
    ['the registry\'s host has no dot', { input: { registry: 'registry:5000' } }, ['registry:5000', 'host\\.example\\.com']],
    ['the registry is localhost', { input: { registry: 'localhost' } }, ['host\\.example\\.com']],
  ])('are not searched for a common word when %s', async (_when, machine, names) => {
    expect(await searchedNames(machine)).toEqual(names);
  });

  it('are still searched, with a warning, when the alias cannot be looked up', async () => {
    const machine: Machine = { sshConfig: { exitCode: 255, stderr: 'bad configuration option\n' } };

    expect(await searchedNames(machine)).toEqual(['registry\\.example\\.com']);
    expect(await finding('tracked-files', machine)).toMatchObject({ status: 'warning', detail: expect.stringContaining('ssh -G') });
    expect((await finding('tracked-files', { ...machine, grep: { stdout: 'README.md\n' } })).detail).toMatch(/README\.md.*ssh -G/);
  });

  it('are a warning when they cannot be searched', async () => {
    const { status, detail } = await finding('tracked-files', { grep: { exitCode: 128, stderr: 'fatal: not a git repository\n' } });

    expect(status).toBe('warning');
    expect(detail).toContain('could not be searched');
  });
});

describe('a credential in what a command printed', () => {
  const text = `${SECRET}\nAuthorization: Basic ${encoded(SECRET)}\n`;
  const planted: Answer = { stdout: text, stderr: text };

  it.each([0, 1, 2, 124, 128, 255])('reaches no finding when every command ends with %i', async (exitCode) => {
    const answer = { ...planted, exitCode };
    const { findings } = await run({
      buildx: answer, git: answer, tag: answer, anonymous: answer, tagHere: answer, template: answer, manifest: answer, hostKeys: answer, sshConfig: answer,
      // What the search prints is file names, which the warning has to repeat.
      grep: { ...answer, stdout: 'README.md\n' },
      token: SECRET,
    });

    expect(findings).toHaveLength(9);
    for (const form of [SECRET, encoded(SECRET)]) expect(JSON.stringify(findings)).not.toContain(form);
  });

  it('reaches no finding beside the text a check looks for', async () => {
    const { findings } = await run({
      tag: { stdout: `${FOUND.stdout}${SECRET}\n` },
      anonymous: { exitCode: 128, stderr: `fatal: https://deploy:${SECRET}@git.example.com\n` },
      template: { stdout: `${TEMPLATE}# ${SECRET}\nname: ${SECRET}\n` },
      manifest: { exitCode: 1, stderr: `unauthorized: ${SECRET}\n` },
      hostKeys: { stdout: `"${REGISTRY}":\n"${SECRET}":\n` },
      sshConfig: { stdout: `hostname host.example.com\nuser ${SECRET}\n` },
      dockerConfig: { auths: { 'other.example.com': { auth: SECRET } } },
    });

    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });
});
