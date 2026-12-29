import type { FakeHost, FakeHostOptions } from './fake-host.js';
import type { Command } from '../src/runner.js';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FOLDER_COMMANDS, REMOTE_COMMANDS } from '../src/commands.js';
import { BASE_VERSION } from '../src/input.js';
import { main } from '../src/main.js';

import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots } from './fake-host.js';
import { createFakeRunner } from './fake-runner.js';

const TAG = 'v1.4.0';
const TEMPLATE = readFileSync(new URL('./fixtures/compose.yaml', import.meta.url), 'utf8');
const NEXT_TAG = 'v1.5.0';
const REGISTRY = 'registry.example.com:5000';
const REPO = 'https://git.example.com/acme/orders-app.git';
const NETWORK = 'proxy-net';
const TOKEN = 'fake-token-abcd';
/** The header value BuildKit logs in with, which holds the token too. */
const TOKEN_HEADER = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const BASE_URL = `https://github.com/open-tomato/service.git#refs/tags/@open-tomato/service-base@${BASE_VERSION}:images/service-base`;
/** The IDs of the first two runs of a stack. */
const ID = 'orders-20261116-143552';
const SECOND_ID = 'orders-20261116-143652';
const UNKNOWN_ID = 'unknown-20261116-143552';

const SHELL_CHARACTERS: readonly (readonly [name: string, character: string])[] = [
  ['a semicolon', ';'],
  ['a dollar sign', '$'],
  ['a space', ' '],
  ['a backtick', '`'],
  ['a newline', '\n'],
];

function appImage(tag: string): string {
  return `${REGISTRY}/open-tomato/orders:${tag}`;
}

const BUILD_BASE = ['buildx', 'build', '--builder', 'default', '--tag', BASE, BASE_URL];

function buildApp(tag: string): readonly string[] {
  return [
    'buildx',
    'build',
    '--builder',
    'default',
    '--secret',
    'id=GIT_AUTH_TOKEN',
    '--build-arg',
    `BASE_IMAGE=${BASE}`,
    '--build-arg',
    `APP_VERSION=${tag}`,
    '--tag',
    appImage(tag),
    `${REPO}#refs/tags/${tag}`,
  ];
}

/** What the host's Docker, the registry and the git remote hold. The commands read it, and a build or a push changes it. */
interface State {
  readonly networks: Set<string>;
  /** The images the host's Docker holds. */
  readonly hostImages: Set<string>;
  /** The images the registry holds. */
  readonly registry: Set<string>;
  /** The tags on the app's remote. */
  readonly tags: Set<string>;
  /** What the proxy prints as it refuses a layer's upload; without it a push goes through. */
  proxyRefusal?: string;
  /** What the app's build writes as it fails; without it the build goes by the state. */
  buildFailure?: string;
}

/** What one run of the command did. */
interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The commands of this run alone. */
  readonly calls: readonly Command[];
}

let scratch: string;
let app: string;
let dockerConfig: string;

/** A folder whose `package.json` names the app `name`. */
function appFolder(name: string): string {
  const folder = mkdtempSync(join(scratch, 'app-'));
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, repository: REPO }));
  return folder;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  app = appFolder('@acme/orders');
  // Without a folder of its own a test would read the Docker login of the machine it runs on.
  dockerConfig = mkdtempSync(join(scratch, 'docker-'));
  writeFileSync(join(dockerConfig, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: 'fake-login-abcd' } } }));
});

afterAll(() => rmSync(scratch, { recursive: true }));

/** The last argument of a command: the image, the ref or the build's URL. */
function last({ args }: Command): string {
  return args.at(-1) ?? '';
}

/** The argument after `flag`. */
function after({ args }: Command, flag: string): string {
  return args[args.indexOf(flag) + 1] ?? '';
}

/** Whether the app's remote has a tag whose full ref is `ref`. A bare tag is no ref, since a branch may share its name. */
function holdsRef({ tags }: State, ref: string): boolean {
  return [...tags].some((tag) => ref === `refs/tags/${tag}`);
}

/**
 * One host, registry and git remote, ready for a first deploy, and the command
 * run against them. Each run sees what the ones before it left, and starts a
 * minute after the one before, since an ID holds the second of its start.
 */
function createStack(options: FakeHostOptions = {}) {
  const host = createFakeHost(options);
  let runs = 0;
  const state: State = {
    networks: new Set([NETWORK]),
    hostImages: new Set(),
    registry: new Set(),
    tags: new Set([TAG]),
  };

  const fake = createFakeRunner([
    { when: 'docker buildx version' },
    { when: 'docker version' },
    {
      when: 'docker network inspect',
      answer: (command) => state.networks.has(last(command))
        ? { stdout: `${last(command)}\n` }
        : { exitCode: 1, stderr: `Error response from daemon: network ${last(command)} not found\n` },
    },
    {
      when: 'docker --debug manifest inspect',
      answer: (command) => state.registry.has(last(command))
        ? { stdout: '{}\n' }
        : { exitCode: 1, stderr: `no such manifest: ${last(command)}\n` },
    },
    {
      when: 'docker buildx build',
      answer: (command) => {
        const url = last(command);
        if (url !== BASE_URL) {
          if (state.buildFailure !== undefined) return { exitCode: 1, stderr: state.buildFailure };
          const base = after(command, '--build-arg').replace('BASE_IMAGE=', '');
          if (!state.hostImages.has(base) && !state.registry.has(base)) {
            return { exitCode: 1, stderr: `${base}: not found\n` };
          }
          if (!holdsRef(state, url.slice(url.indexOf('#') + 1))) {
            return { exitCode: 1, stderr: 'repository does not contain ref\n' };
          }
        }
        state.hostImages.add(after(command, '--tag'));
        return {};
      },
    },
    {
      when: 'docker push',
      answer: (command) => {
        const image = last(command);
        if (!state.hostImages.has(image)) return { exitCode: 1, stderr: `An image does not exist locally with the tag: ${image}\n` };
        if (state.proxyRefusal !== undefined) return { exitCode: 1, stderr: state.proxyRefusal };
        state.registry.add(image);
        return {};
      },
    },
    { when: 'git --version' },
    { when: 'git rev-parse' },
    { when: 'git show', answer: { stdout: TEMPLATE } },
    {
      when: /^git .*ls-remote /,
      answer: (command) => {
        const ref = last(command);
        return holdsRef(state, ref)
          ? { stdout: `${'a'.repeat(40)}\t${ref}\n` }
          : { exitCode: 2 };
      },
    },
    { when: /^git .* grep /, answer: { exitCode: 1 } },
    { when: /^ssh -G /, answer: { stdout: 'hostname host.example.com\n' } },
    { when: /^ssh .* grep -o /, answer: { stdout: `"auths":\n"${REGISTRY}":\n"auth":\n` } },
    { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: { stdout: '{"builder":{"gc":{"defaultKeepStorage":"20GB"}}}' } },
    { when: /^ssh .* docker compose version$/ },
    { when: /^ssh .* getent passwd 1000$/ },
    ...host.script,
  ]);

  async function run(argv: readonly string[], cwd = app): Promise<Run> {
    const before = fake.calls.length;
    const started = new Date(Date.UTC(2026, 10, 16, 14, 35 + runs, 52, 900));
    runs += 1;
    let stdout = '';
    let stderr = '';
    const exitCode = await main(argv, {
      run: fake.run,
      cwd,
      env: {
        DEPLOY_SSH_HOST: FAKE_SSH_HOST,
        DEPLOY_REGISTRY: REGISTRY,
        DEPLOY_ROOT: '/srv/apps',
        DEPLOY_PROXY_NETWORK: NETWORK,
        DOCKER_CONFIG: dockerConfig,
        GIT_AUTH_TOKEN: TOKEN,
      },
      stdout: {
        write: (chunk) => {
          stdout += String(chunk);
        },
      },
      stderr: {
        write: (chunk) => {
          stderr += String(chunk);
        },
      },
      now: () => started,
      wait: host.wait,
      random: () => 0,
      actor: 'casey',
    });
    expect([...fake.unscripted, ...host.unscripted]).toEqual([]);
    return { exitCode, stdout, stderr, calls: fake.calls.slice(before) };
  }

  return { state, host, calls: fake.calls, run };
}

/** The builds and pushes among `calls`, in order. */
function buildsAndPushes(calls: readonly Command[]): readonly Command[] {
  return calls.filter(({ program, args }) => program === 'docker'
    && (args[0] === 'push' || (args[0] === 'buildx' && args[1] === 'build')));
}

function argumentsOf(calls: readonly Command[]): readonly (readonly string[])[] {
  return calls.map(({ args }) => args);
}

/** The lines that open a record or name the deploy, each up to its colon. */
function headings(stdout: string): readonly string[] {
  return stdout.split('\n')
    .filter((line) => /^\S/.test(line))
    .map((line) => line.split(': ')[0] ?? '');
}

describe('input with a shell character in it', () => {
  it('as a tag fails the deploy in check, with no command recorded', async () => {
    const { exitCode, stdout, stderr, calls } = await createStack().run(['deploy', 'v1.4.0; rm -rf /']);
    expect(headings(stdout)).toEqual(['check failed', `deploy ${ID}`]);
    expect(stdout).toContain('\n  gap      tag: ');
    expect(`${stdout}${stderr}`).not.toContain('rm -rf');
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
  });

  it.each(SHELL_CHARACTERS)('%s in the app ID fails the deploy in check, with no command recorded', async (_name, character) => {
    const folder = appFolder(`@acme/orders${character}id`);
    const { exitCode, stdout, stderr, calls } = await createStack().run(['deploy', TAG], folder);
    expect(headings(stdout)).toEqual(['check failed', `deploy ${UNKNOWN_ID}`]);
    expect(stdout).toContain('\n  gap      app-id: ');
    expect(stderr).toMatch(/^service-deploy: check failed: /);
    expect(`${stdout}${stderr}`).not.toContain(`orders${character}id`);
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
  });
});

describe('a gap in check', () => {
  it.each<[string, (stack: { readonly state: State; readonly host: FakeHost }) => void, string]>([
    ['the app\'s folder has no .env', ({ host }) => host.files.delete('.env'), 'env-file'],
    ['the tag was never pushed', ({ state }) => state.tags.delete(TAG), 'tag-on-remote'],
    ['the host has no proxy network', ({ state }) => state.networks.clear(), 'proxy-network'],
    ['a deploy did not finish', ({ host }) => host.files.set('compose.next.yaml', TEMPLATE), 'unfinished-deploy'],
  ])('since %s starts no build, no push and no container', async (_case, spoil, finding) => {
    const stack = createStack();
    spoil(stack);
    const { exitCode, stdout, calls } = await stack.run(['deploy', TAG]);
    expect(headings(stdout)).toEqual(['check failed', `deploy ${ID}`]);
    expect(stdout).toContain(`\n  gap      ${finding}: `);
    // The host was asked, so the gap is what stopped the builds.
    expect(calls.length).toBeGreaterThan(0);
    expect(buildsAndPushes(calls)).toEqual([]);
    expect(stack.host.containers()).toEqual([]);
    expect(exitCode).toBe(1);
  });
});

describe('a clean deploy', () => {
  it('builds the base and the app on the host, pushes both and starts the app, in that order', async () => {
    const stack = createStack();
    const { exitCode, stdout, stderr, calls } = await stack.run(['deploy', TAG]);

    const ran = buildsAndPushes(calls);
    expect(argumentsOf(ran)).toEqual([BUILD_BASE, buildApp(TAG), ['push', BASE], ['push', appImage(TAG)]]);
    for (const command of ran) expect(command.env?.['DOCKER_HOST']).toBe(`ssh://${FAKE_SSH_HOST}`);
    // The start comes after the last push.
    expect(calls.findIndex((command) => last(command).endsWith(' up -d'))).toBeGreaterThan(calls.indexOf(ran.at(-1) as Command));
    expect(healthySlots(stack.host.containers())).toEqual(['a']);
    expect([...stack.state.registry]).toEqual([BASE, appImage(TAG)]);
    expect(headings(stdout)).toEqual(['check done', 'build-base done', 'build done', 'publish done', 'switch done', `deploy ${ID}`]);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it('followed by a second one neither builds nor pushes the base again, and takes the other slot', async () => {
    const stack = createStack();
    await stack.run(['deploy', TAG]);
    stack.state.tags.add(NEXT_TAG);

    const { exitCode, stdout, calls } = await stack.run(['deploy', NEXT_TAG]);
    expect(argumentsOf(buildsAndPushes(calls))).toEqual([buildApp(NEXT_TAG), ['push', appImage(NEXT_TAG)]]);
    expect(headings(stdout)).toEqual(['check done', 'build-base skipped', 'build done', 'publish done', 'switch done', `deploy ${SECOND_ID}`]);
    expect([...stack.state.registry]).toEqual([BASE, appImage(TAG), appImage(NEXT_TAG)]);
    expect(healthySlots(stack.host.containers())).toEqual(['b']);
    expect(exitCode).toBe(0);
  });
});

describe('a push that the proxy refuses', () => {
  it.each<[string, string]>([
    ['with a 413', 'failed commit on ref "layer-sha256:abc": unexpected status from PUT request: 413 Payload Too Large\n'],
    ['by resetting the upload', `Patch "https://${REGISTRY}/v2/open-tomato/service-base/blobs/uploads/abc": write: connection reset by peer\n`],
  ])('%s ends the deploy in publish and names the proxy\'s size limit', async (_case, refusal) => {
    const stack = createStack();
    stack.state.proxyRefusal = refusal;

    const { exitCode, stdout, stderr, calls } = await stack.run(['deploy', TAG]);
    expect(headings(stdout)).toEqual(['check done', 'build-base done', 'build done', 'publish failed', `deploy ${ID}`]);
    expect(stdout).toMatch(/\n {11}fix: raise the upload size limit of the proxy in front of [^\n]*client_max_body_size/);
    expect(stderr).toMatch(new RegExp(`^service-deploy: publish failed: ${BASE} could not be pushed: [^\\n]+\\n$`));
    expect(argumentsOf(buildsAndPushes(calls))).toEqual([BUILD_BASE, buildApp(TAG), ['push', BASE]]);
    expect([...stack.state.registry]).toEqual([]);
    expect(exitCode).toBe(1);
  });
});

describe('every command recorded', () => {
  /** The files that belong to the operator. */
  const GUARDED = ['.env', 'compose.override.yaml'];
  /** Each line an sftp batch may hold. The last three change the host. */
  const BATCH_LINES = [
    new RegExp(`^ls -lan ${FAKE_FOLDER}(?:/hooks)?$`),
    new RegExp(`^cd ${FAKE_FOLDER}$`),
    /^-mkdir deploy-logs$/,
    /^put "[^"]+" \S+$/,
    /^rename \S+ \S+$/,
    /^rm \S+$/,
  ];

  /** The commands and the printed text of a whole history of one stack: each way a deploy can go. */
  let recorded: readonly Command[];
  let printed: string;
  let exitCodes: readonly number[];
  let guardedBefore: readonly (string | undefined)[];
  let guardedAfter: readonly (string | undefined)[];

  beforeAll(async () => {
    const { state, host, calls, run } = createStack({ hooks: ['pre-switch'] });
    const guarded = () => GUARDED.map((name) => host.files.get(name));
    const runs: Run[] = [];
    const deploy = async (tag: string) => runs.push(await run(['deploy', tag]));
    guardedBefore = guarded();

    host.files.delete('.env');
    await deploy(TAG);
    host.files.set('.env', guardedBefore[0] ?? '');
    state.proxyRefusal = '413 Payload Too Large\n';
    await deploy(TAG);
    delete state.proxyRefusal;
    await deploy(TAG);
    state.tags.add(NEXT_TAG);
    host.hooks.add('start');
    // The new version does not get healthy, so its slot is cleared. The second try does.
    host.behave('serve', { unhealthyAfter: 5 }, { healthyAfter: 5 });
    await deploy(NEXT_TAG);
    await deploy(NEXT_TAG);
    // A build's output that quotes the token in the two forms git gives it.
    state.buildFailure = `fatal: ${REPO} refused ${TOKEN}\nAuthorization: basic ${TOKEN_HEADER}\n`;
    await deploy(NEXT_TAG);
    await deploy('v1.4.0; rm -rf /');

    recorded = calls;
    printed = runs.map(({ stdout, stderr }) => `${stdout}${stderr}`).join('');
    exitCodes = runs.map(({ exitCode }) => exitCode);
    guardedAfter = guarded();
  });

  /** The lines of every sftp batch. */
  function batchLines(): readonly string[] {
    return recorded.filter(({ program }) => program === 'sftp')
      .flatMap(({ stdin = '' }) => stdin.split('\n').slice(0, -1));
  }

  it('comes from a history that went every way', () => {
    expect(exitCodes).toEqual([1, 1, 0, 1, 0, 1, 1]);
    const programs = new Set(recorded.map(({ program }) => program));
    expect([...programs].sort()).toEqual(['docker', 'git', 'sftp', 'ssh']);
  });

  it('is, over ssh, one of the constants, one of the folder commands in the app\'s folder or the reading of the alias', () => {
    const calls = recorded.filter(({ program }) => program === 'ssh');
    const constants = Object.values(REMOTE_COMMANDS);
    const inFolder = Object.values(FOLDER_COMMANDS).map((text) => `cd ${FAKE_FOLDER} && ${text}`);
    const allowed = [
      ...constants.map((remote) => ['-T', '-o', 'BatchMode=yes', '--', FAKE_SSH_HOST, remote]),
      ...inFolder.map((remote) => ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '--', FAKE_SSH_HOST, remote]),
      // `ssh -G` prints the local config and connects to nothing.
      ['-G', '-o', 'BatchMode=yes', '--', FAKE_SSH_HOST],
    ];

    for (const { args, stdin } of calls) {
      expect(allowed).toContainEqual(args);
      expect(stdin).toBeUndefined();
    }
    // Every one of them was in play, but for the file that only a rollback reads.
    const unused = `cd ${FAKE_FOLDER} && ${FOLDER_COMMANDS.previousComposeFile}`;
    const seen = new Set(calls.map((command) => last(command)));
    expect([...seen].sort()).toEqual([...constants, ...inFolder, FAKE_SSH_HOST].filter((each) => each !== unused).sort());
  });

  it('holds the token in no argument and in no printed line', () => {
    // The token was in play: the app's build got it, and a failed one quoted it.
    expect(recorded.some(({ env }) => env?.['GIT_AUTH_TOKEN'] === TOKEN)).toBe(true);
    expect(printed).toContain('refused ***\n');
    expect(printed).toContain('basic ***\n');

    for (const form of [TOKEN, TOKEN_HEADER]) {
      for (const { program, args, stdin } of recorded) {
        expect([program, ...args, stdin ?? ''].join(' ')).not.toContain(form);
      }
      expect(printed).not.toContain(form);
    }
  });

  it('names neither .env nor compose.override.yaml in an upload, a rename or a removal', () => {
    const changed = new Set<string>();
    for (const line of batchLines()) {
      expect(BATCH_LINES.some((form) => form.test(line))).toBe(true);
      const [verb = '', ...names] = line.replace(/^put ".*" /, 'put ').split(' ');
      if (['put', 'rename', 'rm'].includes(verb)) for (const name of names) changed.add(`${verb} ${name}`);
    }
    // Each kind of change was in play, and these are all the files it named.
    expect([...changed].sort()).toEqual([
      'put compose.next.yaml',
      'put deploy-logs/orders-20261116-143752.json',
      'put deploy-logs/orders-20261116-143852-orders-mcp-aaaaaa.log',
      'put deploy-logs/orders-20261116-143852-orders-serve-aaaaaa.log',
      'put deploy-logs/orders-20261116-143852.json',
      'put deploy-logs/orders-20261116-143952.json',
      'rename compose.next.yaml',
      'rename compose.previous.yaml',
      'rename compose.yaml',
      'rm compose.next.yaml',
    ]);
    for (const name of changed) for (const guarded of GUARDED) expect(name).not.toContain(guarded);
    expect(guardedAfter).toEqual(guardedBefore);
  });

  it('is, for Docker, none that writes a file', () => {
    const dockerCalls = recorded.filter(({ program }) => program === 'docker');
    for (const { args } of dockerCalls) {
      expect(args.join(' ')).toMatch(/^(buildx build|buildx version|push|ps|version|network inspect|--debug manifest inspect|inspect|logs|rm|stop)( |$)/);
      expect(args).not.toContain('--output');
      expect(args).not.toContain('-o');
    }
  });
});
