import type { MainDependencies } from './main.js';
import type { Command, CommandResult } from './runner.js';
import type { FakeHost } from '../tests/fake-host.js';
import type { ScriptedAnswer } from '../tests/fake-runner.js';
import type { FileHandle } from 'node:fs/promises';

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots } from '../tests/fake-host.js';
import { createFakeRunner } from '../tests/fake-runner.js';

import { sshFolderCommand } from './commands.js';
import { BASE_VERSION } from './input.js';
import { main } from './main.js';

const TAG = 'v1.4.0';
const PREVIOUS_TAG = 'v1.3.0';
const TEMPLATE = readFileSync(new URL('../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const REGISTRY = 'registry.example.com:5000';
const SECRET = 'fake-token-abcd';
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const IMAGE = `${REGISTRY}/open-tomato/orders:${TAG}`;
const ID = 'orders-20261116-143552';
const MANIFEST = JSON.stringify({ name: '@acme/orders', repository: 'https://git.example.com/acme/orders-app.git' });

type Answer = Partial<CommandResult> | (() => Partial<CommandResult>);

/** What decides how each step ends; a key left out lets its step succeed. */
interface World {
  readonly tag?: Answer;
  readonly manifest?: Answer;
  readonly baseBuild?: Answer;
  readonly appBuild?: Answer;
  readonly push?: Answer;
  readonly daemon?: Answer;
  /** The pull of the app's image on the host. */
  readonly pull?: Answer;
  /** The host the command works on. Defaults to one that never had a deploy. */
  readonly host?: FakeHost;
  /** Answers ahead of the others, for commands that no deploy over ssh sends. */
  readonly script?: readonly ScriptedAnswer[];
  /** Stands in place of what `main` is given otherwise. */
  readonly dependencies?: MainDependencies;
}

const FAILED: Answer = { exitCode: 1, stderr: 'something else\n' };
const FOUND: Answer = { stdout: `${'a'.repeat(40)}\trefs/tags/${TAG}\n` };
const UNKNOWN: Answer = { exitCode: 1, stderr: `no such manifest: ${BASE}\n` };
const HELD: Answer = { stdout: '{}\n' };

/** The line of the pull on the host. */
const PULL = sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, 'pull');

let scratch: string;
let app: string;

/** A folder whose `package.json` holds `text`. */
function folderWith(text: string): string {
  const folder = mkdtempSync(join(scratch, 'app-'));
  writeFileSync(join(folder, 'package.json'), text);
  return folder;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  app = folderWith(MANIFEST);
  // Without a folder of its own a test would read the Docker login of the machine it runs on.
  writeFileSync(join(scratch, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: SECRET } } }));
});

afterAll(() => rmSync(scratch, { recursive: true }));

function fakeWorld({ tag = FOUND, manifest = UNKNOWN, baseBuild = {}, appBuild = {}, push = {}, daemon = { stdout: '{}' }, pull = {}, script = [] }: World, host: FakeHost) {
  return createFakeRunner([
    ...script,
    { when: /^docker buildx build .*:images\/service-base$/, answer: baseBuild },
    { when: 'docker buildx build', answer: appBuild },
    { when: 'docker push', answer: push },
    { when: 'docker buildx version' },
    { when: 'docker --debug manifest inspect', answer: manifest },
    { when: 'docker network inspect', answer: { stdout: 'proxy-net\n' } },
    { when: 'docker version' },
    { when: 'git --version' },
    { when: 'git rev-parse' },
    { when: 'git show', answer: { stdout: TEMPLATE } },
    { when: /^git .*ls-remote /, answer: tag },
    { when: /^git .* grep /, answer: { exitCode: 1 } },
    { when: /^ssh -G /, answer: { stdout: 'hostname host.example.com\n' } },
    { when: /^ssh .* grep -o /, answer: { stdout: `"auths":\n"${REGISTRY}":\n"auth":\n` } },
    { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: daemon },
    { when: /^ssh .* docker compose version$/ },
    { when: /^ssh .* getent passwd 1000$/ },
    { when: [PULL.program, ...PULL.args].join(' '), answer: pull },
    ...host.script,
  ]);
}

/** Keeps what it is given as one text. */
function createSink() {
  let text = '';
  return {
    write(chunk: string | Uint8Array): void {
      text += typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk).toString('utf8');
    },
    read: () => text,
  };
}

/** The operator's settings; the Docker login is the one in `scratch`. */
function settings() {
  return {
    DEPLOY_SSH_HOST: FAKE_SSH_HOST,
    DEPLOY_REGISTRY: REGISTRY,
    DEPLOY_ROOT: '/srv/apps',
    DEPLOY_PROXY_NETWORK: 'proxy-net',
    DOCKER_CONFIG: scratch,
    GIT_AUTH_TOKEN: SECRET,
  };
}

/** Runs the command in `cwd`, over a fake machine, host and registry. */
async function run(argv: readonly string[], world: World = {}, cwd = app, stdout = createSink()) {
  const { host = createFakeHost() } = world;
  const fake = fakeWorld(world, host);
  const stderr = createSink();
  const exitCode = await main(argv, {
    run: fake.run,
    cwd,
    env: settings(),
    stdout,
    stderr,
    now: () => new Date('2026-11-16T14:35:52.900Z'),
    wait: host.wait,
    random: () => 0,
    actor: 'casey',
    ...world.dependencies,
  });
  expect([...fake.unscripted, ...host.unscripted]).toEqual([]);
  return { exitCode, stdout: stdout.read(), stderr: stderr.read(), calls: fake.calls, host };
}

/** A host that serves `TAG` from slot b, with the version before it in the other slot's files. */
function hostWithPrevious(): FakeHost {
  const header = (tag: string, slot: string, deploy: string) => `# service-deploy app=orders tag=${tag} slot=${slot} deploy=orders-${deploy}\n`;
  return createFakeHost({
    files: {
      'compose.yaml': header(TAG, 'b', '20261102-000000'),
      'compose.previous.yaml': header(PREVIOUS_TAG, 'a', '20261101-000000'),
    },
    containers: [{ role: 'serve', slot: 'b' }, { role: 'mcp', slot: 'b' }],
  });
}

/** The lines that open a record or name the deploy: those with no indent. */
function headings(stdout: string): readonly string[] {
  return stdout.split('\n').filter((line) => /^\S/.test(line));
}

describe('a command that ends well', () => {
  it.each<[string, readonly string[], readonly string[]]>([
    ['check', [TAG], [`check done: no gap found for orders at ${TAG}, but 1 warning`]],
    ['build-base', [], [`build-base done: built service-base ${BASE_VERSION} on the host, since the registry does not hold it yet`]],
    ['build', [TAG], [`build done: built orders at ${TAG} on the host`]],
    ['publish', [TAG], [`publish done: pushed service-base ${BASE_VERSION} and orders ${TAG}`]],
    ['switch', [TAG], [`switch done: orders ${TAG} serves from slot a`]],
  ])('%s prints its one record and exits 0', async (command, rest, expected) => {
    const { exitCode, stdout, stderr } = await run([command, ...rest]);
    expect(headings(stdout)).toEqual(expected);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it('deploy prints the five records and then its ID, and exits 0', async () => {
    const { exitCode, stdout, stderr } = await run(['deploy', TAG]);
    expect(headings(stdout).map((line) => line.split(': ')[0])).toEqual([
      'check done',
      'build-base done',
      'build done',
      'publish done',
      'switch done',
      `deploy ${ID}`,
    ]);
    expect(stdout.endsWith(`\ndeploy ${ID}: done\n`)).toBe(true);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it.each(['switch', 'deploy'])('%s starts the containers, and passes on the actor, the waiting and the randomness', async (command) => {
    const { host, stdout } = await run([command, TAG]);
    expect(healthySlots(host.containers())).toEqual(['a']);
    expect(JSON.parse(host.files.get(`deploy-logs/${ID}.json`) ?? 'null')).toMatchObject({
      deploy: ID,
      actor: 'casey',
      instances: ['orders-serve-aaaaaa', 'orders-mcp-aaaaaa'],
    });
    // The fake host's own clock moved, so no time was slept.
    expect(host.now()).toBeGreaterThan(0);
    expect(stdout).toMatch(/\n {2}ok {7}stage: [^\n]+\n {2}ok {7}verify: [^\n]+\n {2}ok {7}cut-over: [^\n]+\n {2}ok {7}drain: [^\n]+\n {2}image /);
  });

  it('switch alone builds and pushes nothing, and prints no deploy ID', async () => {
    const { calls, stdout } = await run(['switch', TAG]);
    const lines = calls.map(({ program, args }) => [program, ...args].join(' '));
    expect(lines.filter((line) => /^docker (?:buildx|push)|ls-remote/.test(line))).toEqual([]);
    expect(stdout).not.toContain(ID);
  });

  it('check finds the build cache size in the daemon config of the host', async () => {
    const daemon = { stdout: '{"builder":{"gc":{"defaultKeepStorage":"20GB"}}}' };
    const { exitCode, stdout } = await run(['check', TAG], { daemon });
    expect(stdout).toContain('\n  ok       build-cache: ');
    expect(exitCode).toBe(0);
  });

  it('a base that is skipped exits 0', async () => {
    const { exitCode, stdout, stderr } = await run(['build-base'], { manifest: HELD });
    expect(stdout).toBe([
      `build-base skipped: the registry already holds service-base ${BASE_VERSION}, so it was not built`,
      '  ok       base-in-registry: the registry holds the base image',
      `  image    ${BASE}`,
      '',
    ].join('\n'));
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it('prints every finding, each image and the fix of a warning', async () => {
    const checked = await run(['check', TAG]);
    expect(checked.stdout).toContain('\n  ok       buildx: this machine has docker buildx\n');
    expect(checked.stdout).toMatch(/\n {2}warning {2}build-cache: [^\n]+\n {11}fix: [^\n]+\n/);

    const published = await run(['publish', TAG]);
    expect(published.stdout).toContain(`\n  image    ${BASE}\n  image    ${IMAGE}\n`);
  });
});

describe('a step that fails', () => {
  it.each<[string, readonly string[], World, string]>([
    ['check', [TAG], { tag: {} }, `1 gap to close before orders can be deployed at ${TAG}, and 1 warning`],
    ['build-base', [], { baseBuild: FAILED }, `service-base could not be built from its release tag @open-tomato/service-base@${BASE_VERSION}: the build failed`],
    ['build', [TAG], { appBuild: FAILED }, `orders could not be built at ${TAG}: the build failed`],
    ['publish', [TAG], { push: FAILED }, `${BASE} could not be pushed: the push failed`],
    ['switch', [TAG], { pull: FAILED }, `orders could not be switched to ${TAG}: the images of the new version could not be pulled: it ended with exit code 1; compose.next.yaml was removed again`],
  ])('%s prints its record, names itself on stderr and exits 1', async (command, rest, world, summary) => {
    const { exitCode, stdout, stderr } = await run([command, ...rest], world);
    expect(headings(stdout)).toEqual([`${command} failed: ${summary}`]);
    expect(stdout).toMatch(/\n {2}gap {6}[a-z-]+: [^\n]+\n(?: {13}\| [^\n]*\n)*? {11}fix: [^\n]+\n/);
    expect(stderr).toBe(`service-deploy: ${command} failed: ${summary}\n`);
    expect(exitCode).toBe(1);
  });

  it.each<[string, World, readonly string[]]>([
    ['check', { tag: {} }, ['check failed']],
    ['build-base', { baseBuild: FAILED }, ['check done', 'build-base failed']],
    ['build', { appBuild: FAILED }, ['check done', 'build-base done', 'build failed']],
    ['publish', { push: FAILED }, ['check done', 'build-base done', 'build done', 'publish failed']],
    ['switch', { pull: FAILED }, ['check done', 'build-base done', 'build done', 'publish done', 'switch failed']],
  ])('%s ends a deploy, which names it on stderr, prints its ID and exits 1', async (step, world, expected) => {
    const { exitCode, stdout, stderr } = await run(['deploy', TAG], world);
    expect(headings(stdout).map((line) => line.split(': ')[0])).toEqual([...expected, `deploy ${ID}`]);
    expect(stdout.endsWith(`\ndeploy ${ID}: failed\n`)).toBe(true);
    expect(stderr).toMatch(new RegExp(`^service-deploy: ${step} failed: [^\\n]+\\n$`));
    expect(exitCode).toBe(1);
  });

  it('for a tag that cannot be used runs no command and does not repeat it', async () => {
    const { exitCode, stdout, stderr, calls } = await run(['deploy', `${TAG}; rm -rf /`]);
    expect(headings(stdout)).toEqual([
      'check failed: 1 input value cannot be used, so nothing was checked',
      `deploy ${ID}: failed`,
    ]);
    expect(`${stdout}${stderr}`).not.toContain('rm -rf');
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
  });
});

describe('deploy:rollback', () => {
  it('prints the tag it goes back to, the record and the ID, and exits 0', async () => {
    const { exitCode, stdout, stderr, calls, host } = await run(['deploy:rollback'], { host: hostWithPrevious() });
    expect(headings(stdout)).toEqual([
      `going back to ${PREVIOUS_TAG}`,
      `switch done: orders ${PREVIOUS_TAG} serves from slot a`,
      `deploy ${ID}: done`,
    ]);
    expect(stdout).toMatch(/\n {2}ok {7}stage: [^\n]+\n {2}ok {7}verify: [^\n]+\n {2}ok {7}cut-over: [^\n]+\n {2}ok {7}drain: [^\n]+\n {2}image /);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);

    const lines = calls.map(({ program, args }) => [program, ...args].join(' '));
    expect(lines.filter((line) => /^docker (?:buildx|push)|ls-remote/.test(line))).toEqual([]);
    expect(JSON.parse(host.files.get(`deploy-logs/${ID}.json`) ?? 'null')).toMatchObject({ actor: 'casey', instances: ['orders-serve-aaaaaa', 'orders-mcp-aaaaaa'] });
  });

  it('has printed the tag before the pull', async () => {
    const stdout = createSink();
    const seen: string[] = [];
    const pull = () => {
      seen.push(stdout.read());
      return {};
    };
    await run(['deploy:rollback'], { host: hostWithPrevious(), pull }, app, stdout);
    expect(seen).toEqual([`going back to ${PREVIOUS_TAG}\n`]);
  });

  it('with no version before prints the failed record and the ID, names the step on stderr and exits 1', async () => {
    const { exitCode, stdout, stderr } = await run(['deploy:rollback']);
    expect(headings(stdout)).toEqual([expect.stringMatching(/^switch failed: orders could not be rolled back: /), `deploy ${ID}: failed`]);
    expect(stdout).toMatch(/\n {2}gap {6}previous-version: [^\n]+\n {11}fix: [^\n]+\n/);
    expect(stderr).toMatch(/^service-deploy: switch failed: [^\n]+\n$/);
    expect(exitCode).toBe(1);
  });

  it('that fails in a phase names the tag as well, and exits 1', async () => {
    const { exitCode, stdout } = await run(['deploy:rollback'], { host: hostWithPrevious(), pull: FAILED });
    expect(headings(stdout)).toEqual([
      `going back to ${PREVIOUS_TAG}`,
      expect.stringMatching(/^switch failed: orders could not be switched to v1\.3\.0: /),
      `deploy ${ID}: failed`,
    ]);
    expect(exitCode).toBe(1);
  });
});

describe('a deploy in progress', () => {
  it('has printed the record of each step before the next one starts', async () => {
    const stdout = createSink();
    const seen: (readonly string[])[] = [];
    const look = () => {
      seen.push(headings(stdout.read()).map((line) => line.split(': ')[0] ?? ''));
      return {};
    };
    await run(['deploy', TAG], { baseBuild: look, appBuild: look, push: look, pull: look }, app, stdout);
    expect(seen).toEqual([
      ['check done'],
      ['check done', 'build-base done'],
      ['check done', 'build-base done', 'build done'],
      ['check done', 'build-base done', 'build done'],
      ['check done', 'build-base done', 'build done', 'publish done'],
    ]);
  });
});

describe('a deploy on the host', () => {
  const REPO = 'https://git.example.com/acme/orders.git';
  /** Stands in refused values and refused files, and in no output. */
  const MARKER = 'fake-marker-abcd';

  /** The folder this machine's temporary files go to in a case. */
  let temporary: string;
  /** A folder without a `package.json`. */
  let elsewhere: string;
  let appsFile: string;
  const { TMPDIR } = process.env;

  beforeEach(() => {
    const folder = mkdtempSync(join(scratch, 'on-host-'));
    [temporary, elsewhere] = [join(folder, 'tmp'), join(folder, 'elsewhere')];
    mkdirSync(temporary);
    mkdirSync(elsewhere);
    appsFile = join(folder, 'apps.json');
    writeFileSync(appsFile, JSON.stringify({ orders: { repository: REPO } }), { mode: 0o644 });
    process.env['TMPDIR'] = temporary;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (TMPDIR === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = TMPDIR;
  });

  const line = (flags = [`--apps-file=${appsFile}`, '--actor=octo']) => ['deploy', 'orders', TAG, ...flags];
  const words = ({ program, args }: Command) => [program, ...args].join(' ');

  /** Runs the command on a host that is this machine, from a folder without a `package.json`. */
  async function runOnHost(argv: readonly string[], { script = [], ...world }: World = {}) {
    return await run(argv, {
      host: createFakeHost({ onHost: true }),
      script: [
        ...script,
        { when: 'git init' },
        { when: 'git fetch' },
        { when: 'docker compose version' },
        { when: 'getent passwd 1000' },
        { when: 'cat /etc/docker/daemon.json', answer: { stdout: '{}' } },
      ],
      ...world,
    }, elsewhere);
  }

  /** Counts the files that are opened and looked at, as the apps file is. */
  async function watchOpenings() {
    const handle = await open(elsewhere);
    await handle.close();
    return vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'stat');
  }

  it('runs the five steps from a folder without a package.json, and exits 0', async () => {
    const openings = await watchOpenings();
    const { exitCode, stdout, stderr, calls, host } = await runOnHost(line());

    expect(headings(stdout).map((text) => text.split(': ')[0])).toEqual([
      'check done',
      'build-base done',
      'build done',
      'publish done',
      'switch done',
      `deploy ${ID}`,
    ]);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(healthySlots(host.containers())).toEqual(['a']);
    expect(calls.filter(({ program }) => program === 'ssh' || program === 'sftp')).toEqual([]);
    // The control of the cases that expect no opening.
    expect(openings).toHaveBeenCalledTimes(1);
  });

  it('takes the repo from the apps file and the app from the line, with a package.json in the folder too', async () => {
    writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'billing', repository: `https://git.example.com/${MARKER}/billing.git` }));
    const { exitCode, stdout, calls } = await runOnHost(line());

    expect(exitCode).toBe(0);
    expect(stdout).toContain(`orders at ${TAG}`);
    const lines = calls.map(words);
    expect(lines.filter((text) => text.startsWith('git fetch '))).toEqual([`git fetch --depth 1 ${REPO} refs/tags/${TAG}:refs/tags/${TAG}`]);
    expect(lines.find((text) => text.includes('ls-remote'))).toContain(REPO);
    expect(lines.join('\n')).not.toContain(MARKER);
  });

  it('starts with the fetch, and keeps the clone until the last step has ended', async () => {
    const present: boolean[] = [];
    let clone = '';
    const { calls } = await runOnHost(line(), {
      script: [{
        when: 'git fetch',
        answer: ({ cwd = '' }) => {
          clone = cwd;
          return {};
        },
      }],
      push: () => {
        present.push(existsSync(clone));
        return {};
      },
    });

    expect(calls.slice(0, 2).map(words)
      .map((text) => text.split(' ', 2).join(' '))).toEqual(['git init', 'git fetch']);
    const shown = calls.filter((command) => words(command).startsWith('git show'));
    expect(shown.length).toBeGreaterThan(1);
    expect(new Set(shown.map(({ cwd }) => cwd))).toEqual(new Set([clone]));
    expect(present).toEqual([true, true]);
    expect(readdirSync(temporary)).toEqual([]);
  });

  it.each([
    ['the one in MainDependencies', 'casey'],
    ['the login name', undefined],
  ])('writes --actor into the log ahead of %s', async (_case, actor) => {
    const { host } = await runOnHost(line(), { dependencies: { actor } });
    expect(JSON.parse(host.files.get(`deploy-logs/${ID}.json`) ?? 'null')).toMatchObject({ deploy: ID, actor: 'octo' });
  });

  it('whose fetch is refused fails in check with the reason, and exits 1', async () => {
    const { exitCode, stdout, stderr, calls } = await runOnHost(line(), { script: [{ when: 'git fetch', answer: { exitCode: 128, stderr: MARKER } }] });
    expect(headings(stdout)).toEqual([expect.stringMatching(/^check failed: /), `deploy ${ID}: failed`]);
    expect(stdout).toMatch(/\n {2}gap {6}compose-template: [^\n]*the tag could not be fetched/);
    expect(`${stdout}${stderr}`).not.toContain(MARKER);
    expect(calls.map(words).filter((text) => /^docker (?:buildx build|push)/.test(text))).toEqual([]);
    expect(exitCode).toBe(1);
    expect(readdirSync(temporary)).toEqual([]);
  });

  it.each(['DEPLOY_REGISTRY', 'DEPLOY_ROOT', 'DEPLOY_PROXY_NETWORK'])('without %s fails in check, fetches nothing and exits 1', async (name) => {
    const { exitCode, stdout, stderr, calls } = await runOnHost(line(), { dependencies: { env: { ...settings(), [name]: undefined } } });
    expect(headings(stdout)).toEqual([
      'check failed: 1 input value cannot be used, so nothing was checked',
      `deploy ${ID}: failed`,
    ]);
    expect(stdout).toContain(`: ${name} is not set\n`);
    expect(stderr).toMatch(/^service-deploy: check failed: [^\n]+\n$/);
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
  });

  // Root can remove what this seals.
  it.skipIf(process.getuid?.() === 0).each<[string, World, number]>([
    ['done', {}, 0],
    ['failed', { push: FAILED }, 1],
  ])('that is %s keeps its exit code when the clone cannot be removed, and says so in one line', async (_case, world, expected) => {
    let sealed = '';
    const fetch = ({ cwd = '' }: Command) => {
      sealed = join(cwd, 'sealed');
      mkdirSync(sealed);
      writeFileSync(join(sealed, 'file'), '');
      chmodSync(sealed, 0o500);
      return {};
    };
    try {
      const { exitCode, stdout, stderr } = await runOnHost(line(), { ...world, script: [{ when: 'git fetch', answer: fetch }] });
      expect(stderr.split('\n').filter((text) => text.includes('could not be removed'))).toEqual([
        `service-deploy: the temporary clone could not be removed, so remove it by hand: ${join(sealed, '..')}`,
      ]);
      expect(stderr.trimEnd().split('\n')).toHaveLength(1 + expected);
      expect(stdout).not.toContain('could not be removed');
      expect(exitCode).toBe(expected);
    } finally {
      chmodSync(sealed, 0o700);
    }
  });

  describe('that is asked for wrongly', () => {
    it.each<[string, () => readonly string[], string]>([
      ['an app ID that fails its rule', () => ['deploy', `../${MARKER}`, ...line().slice(2)], 'the app ID has to be '],
      ['a tag that fails its rule', () => ['deploy', 'orders', `${TAG};${MARKER}`, ...line().slice(3)], 'the tag has to be '],
      ['an actor that fails its rule', () => line([`--apps-file=${appsFile}`, `--actor=${MARKER} x`]), '--actor has to be '],
      ['a relative path', () => line([`--apps-file=${relative(process.cwd(), appsFile)}`, '--actor=octo']), '--apps-file has to be '],
      ['--apps-file without --actor', () => line([`--apps-file=${appsFile}`]), 'come together'],
      ['--actor without --apps-file', () => line([`--actor=${MARKER}`]), 'come together'],
      ['one value', () => ['deploy', ...line().slice(2)], 'takes an app ID and a tag'],
      ['three values', () => [...line(), MARKER], 'takes an app ID and a tag'],
      ['no flags', () => ['deploy', MARKER, TAG], 'takes one tag'],
      ['a repeated flag', () => [...line(), `--actor=${MARKER}`], 'more than once'],
      ['an empty flag', () => line([`--apps-file=${appsFile}`, '--actor=']), 'needs a value'],
      ['an unknown flag', () => [...line(), `--token=${MARKER}`], 'takes no flag but'],
      ['another command', () => ['check', ...line().slice(2)], 'only deploy takes'],
    ])('with %s exits 2, runs no command, opens no apps file and repeats no value', async (_case, argv, message) => {
      const openings = await watchOpenings();
      const { exitCode, stdout, stderr, calls } = await runOnHost(argv());
      expect(stderr.split('\n')[0]).toContain(message);
      expect(stderr).toMatch(/\nusage: service-deploy [^\n]+\n/);
      expect(stderr).not.toContain(MARKER);
      expect(stderr).not.toContain(temporary);
      expect(stdout).toBe('');
      expect(calls).toEqual([]);
      expect(openings).not.toHaveBeenCalled();
      expect(exitCode).toBe(2);
    });
  });

  it.each<[string, () => void, string]>([
    ['is missing', () => rmSync(appsFile), 'there is no file where the apps file is looked for'],
    ['can be written by others', () => chmodSync(appsFile, 0o666), 'the apps file can be written by its group or by others'],
    ['is not JSON', () => writeFileSync(appsFile, `{ ${MARKER} }`), 'the apps file is not valid JSON'],
    ['lacks the app', () => writeFileSync(appsFile, JSON.stringify({ [MARKER]: { repository: REPO } })), 'the apps file has no entry for this app'],
    ['holds a URL that cannot be used', () => writeFileSync(appsFile, JSON.stringify({ orders: { repository: `http://git.example.com/${MARKER}.git` } })), 'the "repository" in the apps file is not an https URL'],
  ])('whose apps file %s exits 2 and runs no command', async (_case, spoil, message) => {
    spoil();
    const { exitCode, stdout, stderr, calls } = await runOnHost(line());
    expect(stderr.startsWith(`service-deploy: ${message}`)).toBe(true);
    expect(stderr.trimEnd().split('\n')).toHaveLength(2);
    expect(stderr).not.toContain(MARKER);
    expect(stdout).toBe('');
    expect(calls).toEqual([]);
    expect(readdirSync(temporary)).toEqual([]);
    expect(exitCode).toBe(2);
  });
});

describe('wrong usage', () => {
  it.each<[string, readonly string[], string]>([
    ['no command', [], 'no command was given'],
    ['an unknown command', ['ship', TAG], 'unknown command "ship"'],
    ['the name of an object\'s own field', ['constructor', TAG], 'unknown command "constructor"'],
    ['an unknown option', ['--force'], 'unknown command "--force"'],
    ['check without a tag', ['check'], 'check needs a tag'],
    ['build without a tag', ['build'], 'build needs a tag'],
    ['publish without a tag', ['publish'], 'publish needs a tag'],
    ['switch without a tag', ['switch'], 'switch needs a tag'],
    ['deploy without a tag', ['deploy'], 'deploy needs a tag'],
    ['an argument after the tag', ['deploy', TAG, 'v1.5.0'], 'deploy takes one tag and nothing else'],
    ['a tag for build-base', ['build-base', TAG], 'build-base takes no argument'],
    ['a tag for deploy:rollback', ['deploy:rollback', TAG], 'deploy:rollback takes no argument'],
  ])('%s is refused on stderr with exit code 2', async (_case, argv, message) => {
    const { exitCode, stdout, stderr, calls } = await run(argv);
    expect(stderr.split('\n')[0]).toBe(`service-deploy: ${message}`);
    expect(stderr).toMatch(/\nusage: service-deploy [^\n]+\n/);
    expect(stdout).toBe('');
    expect(calls).toEqual([]);
    expect(exitCode).toBe(2);
  });

  it('shows how the command it was given is used', async () => {
    expect((await run(['build', TAG, 'x'])).stderr).toContain('\nusage: service-deploy build <tag>\n');
    expect((await run(['build-base', TAG])).stderr).toContain('\nusage: service-deploy build-base\n');
  });
});

describe('the help', () => {
  it.each([
    [['--help']],
    [['-h']],
    [['deploy', '--help']],
    [['deploy', TAG, '--help']],
  ])('%j prints every command and exits 0, with no package.json and no command run', async (argv) => {
    const { exitCode, stdout, stderr, calls } = await run(argv, {}, join(scratch, 'missing'));
    expect(stdout).toMatch(/^usage: service-deploy <command>/);
    expect(stdout.match(/^ {2}[a-z][a-z:-]*(?: <tag>)?(?= {2})/gm)).toEqual([
      '  check <tag>',
      '  build-base',
      '  build <tag>',
      '  publish <tag>',
      '  switch <tag>',
      '  deploy <tag>',
      '  deploy:rollback',
    ]);
    expect(stderr).toBe('');
    expect(calls).toEqual([]);
    expect(exitCode).toBe(0);
  });

  it('shows both forms of deploy', async () => {
    const { stdout } = await run(['deploy', 'orders', TAG, '--actor=octo', '--help']);
    expect(stdout).toMatch(/\n {2}deploy <tag> {5}[^\n]+\n {2}deploy <app> <tag> --apps-file=<path> --actor=<name>\n/);
  });

  it('names the five steps, and no longer says that none starts a container', async () => {
    const { stdout } = await run(['--help']);
    expect(stdout).toContain('\n  deploy <tag>     run the five above in order, up to the first that fails\n');
    expect(stdout).toMatch(/\n {2}switch <tag> {5}start the new version[^\n]+\n/);
    expect(stdout).toMatch(/\n {2}deploy:rollback {2}go back to the version[^\n]+\n/);
    expect(stdout).not.toContain('No command starts a container');
    expect(stdout.endsWith('2 when no step could start.\n')).toBe(true);
  });
});

describe('a package.json that cannot be read', () => {
  it.each<[string, () => string, string]>([
    ['is missing', () => mkdtempSync(join(scratch, 'empty-')), 'there is no package.json in this folder'],
    ['is not JSON', () => folderWith(`{ "token": ${SECRET} }`), 'the package.json in this folder is not valid JSON'],
    ['is empty', () => folderWith(''), 'the package.json in this folder is not valid JSON'],
    ['is a list', () => folderWith(`["${SECRET}"]`), 'the package.json in this folder does not hold a JSON object'],
    ['is null', () => folderWith('null'), 'the package.json in this folder does not hold a JSON object'],
    ['is a folder', () => {
      const folder = mkdtempSync(join(scratch, 'odd-'));
      mkdirSync(join(folder, 'package.json'));
      return folder;
    }, 'the package.json in this folder could not be read (EISDIR)'],
  ])('since it %s ends the command with exit code 2 and none of its text', async (_case, makeFolder, message) => {
    for (const argv of [['deploy', TAG], ['build-base']]) {
      const { exitCode, stdout, stderr, calls } = await run(argv, {}, makeFolder());
      expect(stderr.split('\n')[0]).toBe(`service-deploy: ${message}`);
      expect(`${stdout}${stderr}`).not.toContain(SECRET);
      expect(stdout).toBe('');
      expect(calls).toEqual([]);
      expect(exitCode).toBe(2);
    }
  });

  it('is told from one that lacks a field, which the step reports', async () => {
    const { exitCode, stdout } = await run(['check', TAG], {}, folderWith('{}'));
    expect(stdout).toContain('\n  gap      app-id: package.json has no "name"\n');
    expect(exitCode).toBe(1);
  });
});

describe('a control character', () => {
  const ESCAPE = '\u001b';

  it('in a quoted output prints escaped, and each line of the output on its own', async () => {
    const output = `${ESCAPE}[2Jcleared\r\ncheck done: forged\nbell\u0007 c1\u009b del\u007f bidi\u202e tab\tend\rover\n`;
    const { exitCode, stdout, stderr } = await run(['build', TAG], { appBuild: { exitCode: 1, stderr: output } });
    expect(stdout).toContain([
      'and its output ended in:',
      '             | \\x1b[2Jcleared',
      '             | check done: forged',
      '             | bell\\x07 c1\\x9b del\\x7f bidi\\u202e tab\\tend\\rover',
      '           fix: ',
    ].join('\n'));
    expect(headings(stdout)).toHaveLength(1);
    expect(`${stdout}${stderr}`.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(exitCode).toBe(1);
  });

  it('in an unknown command prints escaped, a newline included', async () => {
    const { exitCode, stderr } = await run([`${ESCAPE}[31mship\nnow`]);
    expect(stderr.split('\n')[0]).toBe('service-deploy: unknown command "\\x1b[31mship\\nnow"');
    expect(exitCode).toBe(2);
  });
});
