import type { Behaviour, FakeHost, FakeHostOptions, Moment } from './fake-host.js';
import type { FolderCommand } from '../src/commands.js';
import type { Slot } from '../src/host-file.js';
import type { Command } from '../src/runner.js';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FOLDER_COMMANDS, REMOTE_COMMANDS } from '../src/commands.js';
import { readHeader } from '../src/host-file.js';
import { main } from '../src/main.js';
import { deployId } from '../src/records.js';

import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots, LOG_SECRET } from './fake-host.js';
import { createFakeRunner } from './fake-runner.js';

const FIRST_TAG = 'v1.4.0';
const SECOND_TAG = 'v1.5.0';
const THIRD_TAG = 'v1.6.0';
const TEMPLATE = readFileSync(new URL('./fixtures/compose.yaml', import.meta.url), 'utf8');
const REGISTRY = 'registry.example.com:5000';
const REPO_PATH = 'acme/orders-app';
const REPO = `https://git.example.com/${REPO_PATH}.git`;
const PACKAGE_NAME = '@acme/orders';
const NETWORK = 'proxy-net';
const ACTOR = 'casey';
const TOKEN = 'fake-token-abcd';
/** The header value BuildKit logs in with, which holds the token too. */
const TOKEN_HEADER = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
/** The operator's two files, which no run may change. */
const OPERATOR_FILES = {
  '.env': `APP_ID=orders\nREGISTRY=${REGISTRY}\n# set by hand\nDATABASE_PASSWORD=fake-database-password\n`,
  'compose.override.yaml': 'services:\n  serve:\n    volumes:\n      - ./data:/app/data\n',
} as const;
const COMPOSE_FILES = ['compose.yaml', 'compose.previous.yaml', 'compose.next.yaml'] as const;
/** The time between two polls, and before the old version is stopped. */
const INTERVAL_MS = 5000;

/** What one run of the command did. */
interface Run {
  /** The ID of its deploy. */
  readonly id: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The commands of this run alone. */
  readonly calls: readonly Command[];
  /** What ran at each command the host carried out in this run. */
  readonly moments: readonly Moment[];
  /** The milliseconds this run waited, on the host's virtual clock. */
  readonly waited: number;
}

let scratch: string;
let app: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  app = mkdtempSync(join(scratch, 'app-'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, repository: REPO }));
  // Without a folder of its own a test would read the Docker login of the machine it runs on.
  writeFileSync(join(scratch, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: 'fake-login-abcd' } } }));
});

afterAll(() => rmSync(scratch, { recursive: true }));

/**
 * One host and one app, and the command run against them. Each run sees what the
 * ones before it left, starts a minute after the one before, since an ID holds
 * the second of its start, and ends its instance names in a letter of its own.
 *
 * The first run has to be a deploy that passes: from the second one on, every run
 * is held to one whole healthy slot at each command of the host.
 */
function createStack(options: FakeHostOptions = {}) {
  const host = createFakeHost({ files: OPERATOR_FILES, ...options });
  /** What the app's build writes as it fails; without it the build passes. */
  const world: { buildFailure?: string } = {};
  const fake = createFakeRunner([
    { when: /^docker buildx build .*:images\/service-base$/ },
    {
      when: 'docker buildx build',
      answer: () => world.buildFailure === undefined
        ? {}
        : { exitCode: 1, stderr: world.buildFailure },
    },
    { when: 'docker push' },
    { when: 'docker buildx version' },
    { when: 'docker version' },
    { when: 'docker network inspect', answer: { stdout: `${NETWORK}\n` } },
    { when: 'docker --debug manifest inspect', answer: ({ args }) => ({ exitCode: 1, stderr: `no such manifest: ${args.at(-1)}\n` }) },
    { when: 'git --version' },
    { when: 'git rev-parse' },
    { when: 'git show', answer: { stdout: TEMPLATE } },
    { when: /^git .*ls-remote /, answer: ({ args }) => ({ stdout: `${'a'.repeat(40)}\t${args.at(-1)}\n` }) },
    { when: /^git .* grep /, answer: { exitCode: 1 } },
    { when: /^ssh -G /, answer: { stdout: 'hostname host.example.com\n' } },
    { when: /^ssh .* grep -o /, answer: { stdout: `"auths":\n"${REGISTRY}":\n"auth":\n` } },
    { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: { stdout: '{}' } },
    { when: /^ssh .* docker compose version$/ },
    { when: /^ssh .* getent passwd 1000$/ },
    ...host.script,
  ]);
  const runs: Run[] = [];

  async function run(...argv: readonly string[]): Promise<Run> {
    const index = runs.length;
    const startedAt = new Date(Date.UTC(2026, 10, 16, 14, 35 + index, 52, 900));
    const [callsBefore, momentsBefore, clockBefore] = [fake.calls.length, host.moments.length, host.now()];
    let stdout = '';
    let stderr = '';
    const exitCode = await main(argv, {
      run: fake.run,
      cwd: app,
      env: {
        DEPLOY_SSH_HOST: FAKE_SSH_HOST,
        DEPLOY_REGISTRY: REGISTRY,
        DEPLOY_ROOT: '/srv/apps',
        DEPLOY_PROXY_NETWORK: NETWORK,
        DOCKER_CONFIG: scratch,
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
      now: () => startedAt,
      wait: host.wait,
      random: () => index,
      actor: ACTOR,
    });
    expect([...fake.unscripted, ...host.unscripted]).toEqual([]);

    const moments = host.moments.slice(momentsBefore);
    if (index > 0) {
      expect(moments).not.toHaveLength(0);
      for (const { running } of moments) expect(healthySlots(running)).not.toEqual([]);
    }
    const done: Run = {
      id: deployId('orders', startedAt),
      exitCode,
      stdout,
      stderr,
      calls: fake.calls.slice(callsBefore),
      moments,
      waited: host.now() - clockBefore,
    };
    runs.push(done);
    return done;
  }

  return { host, world, calls: fake.calls, runs, run };
}

/** A stack whose app serves `FIRST_TAG` from slot a, after a first deploy. */
async function deployedOnce(options?: FakeHostOptions) {
  const stack = createStack(options);
  const first = await stack.run('deploy', FIRST_TAG);
  expect(first.exitCode).toBe(0);
  return {
    ...stack,
    first,
    /** The IDs of the containers that serve. */
    old: stack.host.containers().map(({ id }) => id),
    compose: stack.host.files.get('compose.yaml'),
  };
}

/** The short form of the fake host's IDs, which it counts up from 1. */
function numbered(ids: readonly string[]): string {
  return ids.map((id) => Number.parseInt(id, 16))
    .sort((one, other) => one - other)
    .map((number) => `#${number}`)
    .join(' ');
}

/** The folder commands that can change the host. */
const ACTING: readonly FolderCommand[] = ['preSwitchHook', 'pull', 'up', 'startHook'];

/** What a command asks the host to change, in short. Nothing for one that only reads. */
function changesOf({ program, args, stdin = '' }: Command): readonly string[] {
  if (program === 'ssh') {
    return ACTING.filter((name) => args.at(-1) === `cd ${FAKE_FOLDER} && ${FOLDER_COMMANDS[name]}`);
  }
  if (program === 'sftp') {
    return stdin.split('\n').flatMap((line) => {
      const uploaded = /^put ".*" (\S+)$/.exec(line)?.[1];
      if (uploaded !== undefined) return [`put ${uploaded}`];
      return /^(?:rename|rm) /.test(line)
        ? [line]
        : [];
    });
  }
  if (program !== 'docker') return [];
  if (args[0] === 'rm') return [`rm ${numbered(args.slice(2))}`];
  return args[0] === 'stop'
    ? [`stop ${numbered(args.slice(1))}`]
    : [];
}

/** What a run asked the host to change, in order. */
function changes({ calls }: Run): readonly string[] {
  return calls.flatMap(changesOf);
}

/** The first moment of a run whose command asked for `change`. */
function momentOf({ moments }: Run, change: string): Moment {
  const found = moments.find(({ command }) => changesOf(command).includes(change));
  if (!found) throw new Error(`no command asked for: ${change}`);
  return found;
}

/** Each container of a role and a slot that ran, with the most restarts it was seen with. */
function restartsOf({ moments }: Run, role: string, slot: Slot): readonly (readonly [string, number])[] {
  const most = new Map<string, number>();
  for (const { running } of moments) {
    for (const each of running.filter((one) => one.role === role && one.slot === slot)) {
      most.set(each.id, Math.max(each.restarts, most.get(each.id) ?? 0));
    }
  }
  return [...most].map(([id, restarts]) => [numbered([id]), restarts] as const);
}

/** The builds and pushes among a run's commands. */
function buildsAndPushes({ calls }: Run): readonly Command[] {
  return calls.filter(({ program, args }) => program === 'docker'
    && (args[0] === 'push' || (args[0] === 'buildx' && args[1] === 'build')));
}

/** The tag and the slot of each Compose file on the host. */
function composeFiles({ files }: FakeHost): Readonly<Record<string, string>> {
  return Object.fromEntries(COMPOSE_FILES.filter((name) => files.has(name)).map((name) => {
    const header = readHeader(files.get(name) ?? '');
    return [name, `${header?.tag} ${header?.slot}`];
  }));
}

/** The containers that run, each as its number, its slot and the deploy that made it. */
function runningOn(containers: ReturnType<FakeHost['containers']>): readonly string[] {
  return containers.filter(({ state }) => state === 'running')
    .map(({ id, slot, deploy }) => `${numbered([id])} ${slot} ${deploy}`);
}

/** The lines that open a record or name the deploy, each up to its colon. */
function headings({ stdout }: Run): readonly string[] {
  return stdout.split('\n')
    .filter((line) => /^\S/.test(line))
    .map((line) => line.split(': ')[0] ?? '');
}

/** The commands among `calls` that name one of `ids`, in an argument or in a batch. */
function naming(calls: readonly Command[], ids: readonly string[]): readonly Command[] {
  return calls.filter(({ args, stdin = '' }) => ids.some((id) => [...args, stdin].join(' ').includes(id)));
}

describe('a new version that does not get healthy', () => {
  /** That the old version serves as before, and nothing of the new one is left. */
  function expectOldVersionAlone({ host, old, compose }: Awaited<ReturnType<typeof deployedOnce>>, result: Run): void {
    expect(host.containers().map(({ id }) => id)).toEqual(old);
    expect(healthySlots(host.containers())).toEqual(['a']);
    expect(composeFiles(host)).toEqual({ 'compose.yaml': `${FIRST_TAG} a` });
    expect(host.files.get('compose.yaml')).toBe(compose);
    expect(old).toHaveLength(2);
    expect(naming(result.calls, old)).toEqual([]);
    expect(result.exitCode).toBe(1);
  }

  it('since serve keeps ending is restarted, made anew once after 3 restarts, and then removed with its log kept', async () => {
    const stack = await deployedOnce({ upNeedsHealthyServe: true });
    stack.host.behave('serve', { exitsEvery: 5 });

    const result = await stack.run('deploy', SECOND_TAG);

    expect(restartsOf(result, 'serve', 'b')).toEqual([['#3', 3], ['#5', 3]]);
    expect(changes(result)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      'rm #3',
      'up',
      `put deploy-logs/${result.id}-orders-serve-bbbbbb.log`,
      `put deploy-logs/${result.id}-orders-mcp-bbbbbb.log`,
      'rm #4 #5',
      'rm compose.next.yaml',
      `put deploy-logs/${result.id}.json`,
    ]);
    // 3 polls for the first container, and 3 for the one that took its place.
    expect(result.waited).toBe(6 * INTERVAL_MS);
    expect(stack.host.files.get(`deploy-logs/${result.id}-orders-serve-bbbbbb.log`)).toContain('orders-serve-bbbbbb exited with 1');
    const failure = `switch failed: orders could not be switched to ${SECOND_TAG}: orders-serve-bbbbbb keeps ending`;
    expect(result.stdout).toContain(`\n${failure}`);
    expect(result.stderr).toContain(failure);
    expectOldVersionAlone(stack, result);
  });

  it.each<[string, Behaviour]>([
    ['unhealthy', { unhealthyAfter: 5 }],
    ['starting', { staysStarting: true }],
  ])('since serve stays up but %s through 12 polls is removed with its log kept, with no restart', async (health, behaviour) => {
    const stack = await deployedOnce({ upNeedsHealthyServe: true });
    stack.host.behave('serve', behaviour);

    const result = await stack.run('deploy', SECOND_TAG);

    expect(restartsOf(result, 'serve', 'b')).toEqual([['#3', 0]]);
    expect(changes(result)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      `put deploy-logs/${result.id}-orders-mcp-bbbbbb.log`,
      `put deploy-logs/${result.id}-orders-serve-bbbbbb.log`,
      'rm #3 #4',
      'rm compose.next.yaml',
      `put deploy-logs/${result.id}.json`,
    ]);
    expect(result.waited).toBe(12 * INTERVAL_MS);
    expect(stack.host.files.get(`deploy-logs/${result.id}-orders-serve-bbbbbb.log`)).toContain(`orders-serve-bbbbbb starts with password ${LOG_SECRET}`);
    expect(result.stdout).toContain(`orders-serve-bbbbbb did not get healthy within 12 polls (state running, health ${health}, 0 restarts)`);
    expect(result.stderr).toContain('orders-serve-bbbbbb did not get healthy within 12 polls');
    expectOldVersionAlone(stack, result);
  });
});

describe('a switch that stops before the old version is stopped', () => {
  it('writes nothing of the new version when hooks/pre-switch fails', async () => {
    const { host, run } = await deployedOnce({ hooks: ['pre-switch'] });
    const [files, containers] = [new Map(host.files), host.containers()];
    host.fail({ step: 'preSwitchHook' });

    const result = await run('deploy', SECOND_TAG);

    // The log of the deploy is the one new file: it is about the deploy and not of the version.
    const log = `deploy-logs/${result.id}.json`;
    expect(changes(result)).toEqual(['preSwitchHook', `put ${log}`]);
    expect(new Map([...host.files].filter(([name]) => name !== log))).toEqual(files);
    expect(host.containers()).toEqual(containers);
    expect(result.stdout).toContain('stage: hooks/pre-switch failed');
    expect(result.exitCode).toBe(1);
  });

  it.each<[string, Readonly<Record<string, string>>]>([
    ['compose.yaml', { 'compose.yaml': `${FIRST_TAG} a`, 'compose.next.yaml': `${SECOND_TAG} b` }],
    ['compose.next.yaml', { 'compose.previous.yaml': `${FIRST_TAG} a`, 'compose.next.yaml': `${SECOND_TAG} b` }],
  ])('stops nothing when the rename of %s fails', async (name, left) => {
    const { host, run } = await deployedOnce();
    host.fail({ step: 'rename', name });

    const result = await run('deploy', SECOND_TAG);

    expect(changes(result)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      'rename compose.yaml compose.previous.yaml',
      'rename compose.next.yaml compose.yaml',
      `put deploy-logs/${result.id}.json`,
    ]);
    expect(healthySlots(host.containers())).toEqual(['a', 'b']);
    expect(composeFiles(host)).toEqual(left);
    expect(result.stdout).toContain('gap      cut-over: the renames did not end well');
    expect(result.exitCode).toBe(1);
  });

  it('stops in check, before any build, when a compose.next.yaml is left', async () => {
    const { host, run, first } = await deployedOnce();
    host.files.set('compose.next.yaml', TEMPLATE);
    const [files, containers] = [new Map(host.files), host.containers()];

    const result = await run('deploy', SECOND_TAG);

    expect(headings(result)).toEqual(['check failed', `deploy ${result.id}`]);
    expect(result.stdout).toContain('\n  gap      unfinished-deploy: compose.next.yaml is left');
    // The first deploy did build and push, so it is check that stopped this one.
    expect(buildsAndPushes(first)).not.toHaveLength(0);
    expect(buildsAndPushes(result)).toEqual([]);
    expect(changes(result)).toEqual([]);
    expect(host.files).toEqual(files);
    expect(host.containers()).toEqual(containers);
    expect(result.exitCode).toBe(1);
  });
});

describe('a new version that gets healthy', () => {
  it('is, on a first deploy, started in slot a, with no file kept and nothing stopped', async () => {
    const { host, first } = await deployedOnce();

    expect(changes(first)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      'rename compose.next.yaml compose.yaml',
      `put deploy-logs/${first.id}.json`,
    ]);
    expect(composeFiles(host)).toEqual({ 'compose.yaml': `${FIRST_TAG} a` });
    expect(runningOn(host.containers())).toEqual([`#1 a ${first.id}`, `#2 a ${first.id}`]);
    expect(first.waited).toBe(INTERVAL_MS);
  });

  it('starts in the other slot while the old one runs', async () => {
    const { run, first } = await deployedOnce();

    const result = await run('deploy', SECOND_TAG);

    const started = momentOf(result, 'up');
    expect(runningOn(started.running)).toEqual([
      `#1 a ${first.id}`,
      `#2 a ${first.id}`,
      `#3 b ${result.id}`,
      `#4 b ${result.id}`,
    ]);
    expect(healthySlots(started.running)).toEqual(['a']);
    expect(result.exitCode).toBe(0);
  });

  it('gets its file renamed, and only then is the old one stopped', async () => {
    const { host, run } = await deployedOnce();

    const result = await run('deploy', SECOND_TAG);

    expect(changes(result)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      'rename compose.yaml compose.previous.yaml',
      'rename compose.next.yaml compose.yaml',
      'stop #1 #2',
      `put deploy-logs/${result.id}.json`,
    ]);
    expect(healthySlots(momentOf(result, 'rename compose.next.yaml compose.yaml').running)).toEqual(['a', 'b']);
    expect(runningOn(momentOf(result, 'stop #1 #2').running)).toEqual([`#3 b ${result.id}`, `#4 b ${result.id}`]);
    expect(composeFiles(host)).toEqual({ 'compose.yaml': `${SECOND_TAG} b`, 'compose.previous.yaml': `${FIRST_TAG} a` });
    // One poll, and the interval before the old version is stopped.
    expect(result.waited).toBe(2 * INTERVAL_MS);
    expect(result.exitCode).toBe(0);
  });

  /** A stack after three deploys, one for each tag, with what each of the three did. */
  async function deployedThrice() {
    const stack = await deployedOnce();
    const second = await stack.run('deploy', SECOND_TAG);
    const third = await stack.run('deploy', THIRD_TAG);
    expect([second.exitCode, third.exitCode]).toEqual([0, 0]);
    return { ...stack, second, third };
  }

  it('takes the slots a, b and a over three deploys', async () => {
    const { host, first, second, third } = await deployedThrice();

    for (const [result, slot] of [[first, 'a'], [second, 'b'], [third, 'a']] as const) {
      expect(result.stdout).toContain(`serves from slot ${slot}`);
    }
    expect(changes(second)).toContain('stop #1 #2');
    expect(changes(third)).toContain('stop #3 #4');
    expect(runningOn(host.containers())).toEqual([`#5 a ${third.id}`, `#6 a ${third.id}`]);
    expect(composeFiles(host)).toEqual({ 'compose.yaml': `${THIRD_TAG} a`, 'compose.previous.yaml': `${SECOND_TAG} b` });
  });

  it('can be rolled back after them, to the version before it in slot b, with no build', async () => {
    const { host, run } = await deployedThrice();

    const result = await run('deploy:rollback');

    expect(headings(result)).toEqual([`going back to ${SECOND_TAG}`, 'switch done', `deploy ${result.id}`]);
    expect(changes(result)).toEqual([
      'put compose.next.yaml',
      'pull',
      'up',
      'rename compose.yaml compose.previous.yaml',
      'rename compose.next.yaml compose.yaml',
      'stop #5 #6',
      `put deploy-logs/${result.id}.json`,
    ]);
    expect(buildsAndPushes(result)).toEqual([]);
    expect(result.calls.filter(({ program, args }) => program === 'git' && args.includes('ls-remote'))).toEqual([]);
    expect(runningOn(host.containers())).toEqual([`#7 b ${result.id}`, `#8 b ${result.id}`]);
    expect(composeFiles(host)).toEqual({ 'compose.yaml': `${SECOND_TAG} b`, 'compose.previous.yaml': `${THIRD_TAG} a` });
    expect(result.exitCode).toBe(0);
  });
});

describe('over a whole history', () => {
  let stack: ReturnType<typeof createStack>;
  let printed: string;

  /** One app that went every way a switch can go, the failed rename last since it leaves work to do by hand. */
  beforeAll(async () => {
    stack = createStack({ hooks: ['pre-switch'], upNeedsHealthyServe: true });
    const { host, world, run } = stack;
    await run('deploy', FIRST_TAG);
    for (const behaviour of [{ exitsEvery: 5 }, { unhealthyAfter: 5 }, { staysStarting: true }] as const) {
      host.behave('serve', behaviour);
      await run('deploy', SECOND_TAG);
    }
    host.behave('serve', { healthyAfter: 5 });
    host.fail({ step: 'preSwitchHook', times: 1 });
    await run('deploy', SECOND_TAG);
    // A build's output that quotes the token in the two forms git gives it.
    world.buildFailure = `fatal: ${REPO} refused ${TOKEN}\nAuthorization: basic ${TOKEN_HEADER}\n`;
    await run('deploy', SECOND_TAG);
    delete world.buildFailure;
    host.files.set('compose.next.yaml', TEMPLATE);
    await run('deploy', SECOND_TAG);
    host.files.delete('compose.next.yaml');
    host.hooks.add('start');
    await run('deploy', SECOND_TAG);
    await run('deploy', THIRD_TAG);
    await run('deploy:rollback');
    host.fail({ step: 'rename', name: 'compose.next.yaml' });
    await run('deploy', THIRD_TAG);
    printed = stack.runs.map(({ stdout, stderr }) => `${stdout}${stderr}`).join('');
  });

  it('comes from runs that went every way', () => {
    expect(stack.runs.map(({ exitCode }) => exitCode)).toEqual([0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1]);
    const asked = new Set(stack.calls.flatMap(changesOf).map((change) => change.split(' ')[0]));
    expect([...asked].sort()).toEqual(['preSwitchHook', 'pull', 'put', 'rename', 'rm', 'startHook', 'stop', 'up']);
  });

  it('sends the host\'s shell fixed text and the checked folder, and no other value from input', () => {
    const ssh = stack.calls.filter(({ program }) => program === 'ssh');
    const allowed = [
      ...Object.values(REMOTE_COMMANDS).map((remote) => ['-T', '-o', 'BatchMode=yes', '--', FAKE_SSH_HOST, remote]),
      ...Object.values(FOLDER_COMMANDS).map((text) => ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '--', FAKE_SSH_HOST, `cd ${FAKE_FOLDER} && ${text}`]),
      // `ssh -G` prints the local config and connects to nothing.
      ['-G', '-o', 'BatchMode=yes', '--', FAKE_SSH_HOST],
    ];
    for (const { args, stdin } of ssh) {
      expect(allowed).toContainEqual(args);
      expect(stdin).toBeUndefined();
    }
    // Every folder command was in play.
    const remote = new Set(ssh.map(({ args }) => args.at(-1)));
    for (const text of Object.values(FOLDER_COMMANDS)) {
      expect(remote).toContain(`cd ${FAKE_FOLDER} && ${text}`);
    }
  });

  it('names in an sftp batch the folder and files of its own choosing, and no other value from input', () => {
    const batches = stack.calls.filter(({ program }) => program === 'sftp');
    // The path of a file on this machine is no part of what the host is asked.
    const lines = batches.flatMap(({ stdin = '' }) => stdin.split('\n').slice(0, -1))
      .map((line) => line.replace(/^put ".*" /, 'put '));
    const ids = stack.runs.map(({ id }) => id).join('|');
    const own = `(?:compose(?:\\.previous|\\.next)?\\.yaml|deploy-logs/(?:${ids})(?:-orders-(?:serve|mcp)-[a-z]{6}\\.log|\\.json))`;
    const form = new RegExp(`^(?:ls -lan ${FAKE_FOLDER}(?:/hooks)?|cd ${FAKE_FOLDER}|-mkdir deploy-logs|put ${own}|rename ${own} ${own}|rm compose\\.next\\.yaml)$`);

    expect(batches).not.toHaveLength(0);
    for (const line of lines) expect(line).toMatch(form);
    const inputs = [FIRST_TAG, SECOND_TAG, THIRD_TAG, REGISTRY, REPO, REPO_PATH, PACKAGE_NAME, NETWORK, ACTOR, TOKEN, TOKEN_HEADER];
    for (const input of inputs) expect(lines.filter((line) => line.includes(input))).toEqual([]);
  });

  it('leaves .env and compose.override.yaml with their text', () => {
    for (const [name, text] of Object.entries(OPERATOR_FILES)) expect(stack.host.files.get(name)).toBe(text);
  });

  it('prints no line of a container\'s log and no token', () => {
    const logLines = [...stack.host.files]
      .filter(([name]) => name.startsWith('deploy-logs/') && name.endsWith('.log'))
      .flatMap(([, text]) => text.split('\n'))
      .filter((line) => line !== '');
    // The logs were read and saved, with both kinds of line in them.
    expect(logLines.some((line) => line.includes(LOG_SECRET))).toBe(true);
    expect(logLines.some((line) => line.includes('exited with 1'))).toBe(true);
    for (const line of logLines) expect(printed).not.toContain(line);
    // A container that was removed to be made anew has no saved log, so its words are looked for too.
    for (const words of [LOG_SECRET, 'starts with password', 'exited with 1']) expect(printed).not.toContain(words);

    // The token was in play: the build got it, and the one that failed quoted it.
    expect(stack.calls.some(({ env }) => env?.['GIT_AUTH_TOKEN'] === TOKEN)).toBe(true);
    expect(printed).toContain('refused ***\n');
    expect(printed).toContain('basic ***\n');
    for (const form of [TOKEN, TOKEN_HEADER]) expect(printed).not.toContain(form);
  });
});
