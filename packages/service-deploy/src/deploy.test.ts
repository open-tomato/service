import type { CommandResult, DeployOptions, DeployStep, InputSource, RandomSource, StepContext, StepName, StepRecord, TagClone } from './index.js';
import type { FakeHost } from '../tests/fake-host.js';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFakeHost, FAKE_SSH_HOST, healthySlots } from '../tests/fake-host.js';
import { createFakeRunner } from '../tests/fake-runner.js';

import { loginName } from './deploy.js';
import { BASE_VERSION } from './input.js';

import * as entry from './index.js';

const { build, buildBase, check, deploy, DEPLOY_STEPS, publish, switchVersion } = entry;

const TAG = 'v1.4.0';
const TEMPLATE = readFileSync(new URL('../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const REGISTRY = 'registry.example.com:5000';
const SECRET = 'fake-token-abcd';
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const IMAGE = `${REGISTRY}/open-tomato/orders:${TAG}`;
const STARTED = new Date('2026-11-16T14:35:52.900Z');
const ID = 'orders-20261116-143552';
const ALL: readonly StepName[] = ['check', 'build-base', 'build', 'publish', 'switch'];

type Answer = Partial<CommandResult>;

/** What decides how each step ends; a key left out lets its step succeed. */
interface World {
  readonly tag?: Answer;
  readonly manifest?: Answer;
  readonly baseBuild?: Answer;
  readonly appBuild?: Answer;
  readonly push?: Answer;
  /** The host the deploy goes to. Defaults to one that never had a deploy. */
  readonly host?: FakeHost;
}

const FAILED: Answer = { exitCode: 1, stderr: 'something else\n' };
const FOUND: Answer = { stdout: `${'a'.repeat(40)}\trefs/tags/${TAG}\n` };
const UNKNOWN: Answer = { exitCode: 1, stderr: `no such manifest: ${BASE}\n` };
const HELD: Answer = { stdout: '{}\n' };

/** The commands that change something, by the step that runs them. */
const WRITES = {
  baseBuild: /^docker buildx build .*:images\/service-base$/,
  appBuild: /^docker buildx build .*orders-app\.git#refs\/tags\/v1\.4\.0$/,
  basePush: new RegExp(`^docker push ${BASE}$`),
  appPush: new RegExp(`^docker push ${IMAGE}$`),
  start: /^ssh .* up -d$/,
} as const;

let dockerConfig: string;

beforeAll(() => {
  // Without a folder of its own a test would read the Docker login of the machine it runs on.
  dockerConfig = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  writeFileSync(join(dockerConfig, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: SECRET } } }));
});

afterAll(() => rmSync(dockerConfig, { recursive: true }));

function sourceOf(changes: Partial<InputSource> = {}): InputSource {
  return {
    tag: TAG,
    manifest: { name: '@acme/orders', repository: 'https://git.example.com/acme/orders-app.git' },
    env: {
      DEPLOY_SSH_HOST: FAKE_SSH_HOST,
      DEPLOY_REGISTRY: REGISTRY,
      DEPLOY_ROOT: '/srv/apps',
      DEPLOY_PROXY_NETWORK: 'proxy-net',
      DOCKER_CONFIG: dockerConfig,
    },
    ...changes,
  };
}

function fakeWorld({ tag = FOUND, manifest = UNKNOWN, baseBuild = {}, appBuild = {}, push = {} }: World, host: FakeHost) {
  return createFakeRunner([
    { when: WRITES.baseBuild, answer: baseBuild },
    { when: WRITES.appBuild, answer: appBuild },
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
    { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: { stdout: '{}' } },
    { when: /^ssh .* docker compose version$/ },
    { when: /^ssh .* getent passwd 1000$/ },
    ...host.script,
  ]);
}

/** Runs the package's own steps, and names the writing commands they ran, in order. */
async function run(world: World = {}, changes: Partial<InputSource> = {}) {
  const { host = createFakeHost() } = world;
  const fake = fakeWorld(world, host);
  const record = await deploy({
    run: fake.run,
    now: () => STARTED,
    wait: host.wait,
    random: () => 0,
    actor: 'casey',
    ...sourceOf(changes),
  });
  expect([...fake.unscripted, ...host.unscripted]).toEqual([]);

  const lines = fake.calls.map(({ program, args }) => [program, ...args].join(' '));
  const writes = lines.flatMap((line) => Object.entries(WRITES)
    .filter(([, pattern]) => pattern.test(line))
    .map(([name]) => name));
  return { record, writes, calls: fake.calls, host };
}

/** Each step of a record with its status. */
function outcomes(steps: readonly StepRecord[]): readonly string[] {
  return steps.map(({ step, status }) => `${step} ${status}`);
}

/** A step that answers with `status`, and notes that it ran. */
function stub(name: StepName, status: StepRecord['status'] = 'done') {
  return {
    name,
    run: vi.fn<DeployStep['run']>(async () => ({ step: name, status, summary: '', findings: [], images: [] })),
  };
}

/** Runs the given steps instead of the package's own. */
async function runSteps(steps: readonly DeployStep[], options: Partial<DeployOptions> = {}) {
  const { run: runner } = createFakeRunner([]);
  return deploy({ run: runner, now: () => STARTED, steps, ...sourceOf(), ...options });
}

/** The context that a deploy with these options gives its steps. */
async function contextOf(options: Partial<DeployOptions> = {}): Promise<StepContext> {
  const step = stub('switch');
  await runSteps([step], options);
  const [, , context] = step.run.mock.calls[0] ?? [];
  if (!context) throw new Error('the step got no context');
  return context;
}

/** What one deploy kept on the host. */
function logOf({ files }: FakeHost, id = ID): unknown {
  return JSON.parse(files.get(`deploy-logs/${id}.json`) ?? 'null');
}

describe('a deploy', () => {
  it('runs the five steps in order and records each', async () => {
    const { record, writes, host } = await run();
    expect(record).toMatchObject({ id: ID, app: 'orders', tag: TAG, status: 'done', failedStep: null });
    expect(outcomes(record.steps)).toEqual(['check done', 'build-base done', 'build done', 'publish done', 'switch done']);
    expect(record.steps.at(-2)?.images).toEqual([BASE, IMAGE]);
    expect(record.steps.at(-1)?.images).toEqual([IMAGE]);
    expect(writes).toEqual(['baseBuild', 'appBuild', 'basePush', 'appPush', 'start']);
    expect(healthySlots(host.containers())).toEqual(['a']);
  });

  it('goes on after a base that was skipped', async () => {
    const { record, writes } = await run({ manifest: HELD });
    expect(record).toMatchObject({ status: 'done', failedStep: null });
    expect(outcomes(record.steps)).toEqual(['check done', 'build-base skipped', 'build done', 'publish done', 'switch done']);
    expect(writes).toEqual(['appBuild', 'appPush', 'start']);
  });

  it('switches under its own ID, with the actor, the waiting and the randomness it was given', async () => {
    const { host } = await run();
    expect(new Set(host.containers().map(({ deploy: id }) => id))).toEqual(new Set([ID]));
    expect(logOf(host)).toMatchObject({
      deploy: ID,
      actor: 'casey',
      instances: ['orders-serve-aaaaaa', 'orders-mcp-aaaaaa'],
    });
    // The fake host's own clock moved, so no time was slept.
    expect(host.now()).toBeGreaterThan(0);
  });
});

describe('a failed step', () => {
  /** A host on which nothing can be pulled. */
  function hostWithoutPull(): FakeHost {
    const host = createFakeHost();
    host.fail({ step: 'pull' });
    return host;
  }

  it.each<[StepName, World, readonly string[]]>([
    ['check', { tag: {} }, []],
    ['build-base', { baseBuild: FAILED }, ['baseBuild']],
    ['build', { appBuild: FAILED }, ['baseBuild', 'appBuild']],
    ['publish', { push: FAILED }, ['baseBuild', 'appBuild', 'basePush']],
    ['switch', { host: hostWithoutPull() }, ['baseBuild', 'appBuild', 'basePush', 'appPush']],
  ])('%s is named and no later step runs', async (name, world, expected) => {
    const { record, writes } = await run(world);
    expect(record).toMatchObject({ id: ID, status: 'failed', failedStep: name });
    expect(record.steps.map(({ step }) => step)).toEqual(ALL.slice(0, ALL.indexOf(name) + 1));
    expect(record.steps.at(-1)).toMatchObject({ step: name, status: 'failed' });
    expect(writes).toEqual(expected);
  });
});

describe('a step that throws', () => {
  function reject(): Promise<StepRecord> {
    return Promise.reject(new Error(SECRET));
  }

  function throwAtOnce(): Promise<StepRecord> {
    throw new Error(SECRET);
  }

  it.each(ALL.flatMap((name) => [
    [name, 'rejects', reject] as const,
    [name, 'throws at once', throwAtOnce] as const,
  ]))('%s fails when it %s, without the error\'s text', async (name, _how, thrower) => {
    const steps = ALL.map((each) => stub(each));
    const at = ALL.indexOf(name);
    steps[at]?.run.mockImplementation(thrower);

    const record = await runSteps(steps);
    expect(record).toMatchObject({ id: ID, status: 'failed', failedStep: name });
    expect(steps.map((step) => step.run.mock.calls.length)).toEqual(ALL.map((_, index) => Number(index <= at)));
    expect(record.steps.at(-1)).toMatchObject({
      step: name,
      status: 'failed',
      images: [],
      findings: [{ name, status: 'gap', fix: expect.any(String) }],
    });
    expect(JSON.stringify(record)).not.toContain(SECRET);
  });
});

describe('the step list', () => {
  it('holds the five steps, in order, and cannot be changed in place', () => {
    expect(DEPLOY_STEPS.map(({ name, run: step }) => [name, step])).toEqual([
      ['check', check],
      ['build-base', buildBase],
      ['build', build],
      ['publish', publish],
      ['switch', switchVersion],
    ]);
    expect(Object.isFrozen(DEPLOY_STEPS)).toBe(true);
    expect(DEPLOY_STEPS.every((step) => Object.isFrozen(step))).toBe(true);
  });

  it('can be extended by a step, which gets the runner, the source and the context and can fail the deploy', async () => {
    const host = createFakeHost();
    const fake = fakeWorld({}, host);
    const source = sourceOf();
    const context = { wait: host.wait, random: () => 0, actor: 'casey' };
    const extra = stub('switch', 'failed');
    const record = await deploy({ run: fake.run, now: () => STARTED, steps: [...DEPLOY_STEPS, extra], ...source, ...context });

    expect(extra.run.mock.calls).toEqual([[fake.run, source, { id: ID, ...context }]]);
    expect(record.steps).toHaveLength(6);
    expect(record).toMatchObject({ status: 'failed', failedStep: 'switch' });
  });
});

describe('a deploy on the host', () => {
  it.each<[string, TagClone]>([
    ['the folder of the clone', { folder: '/tmp/clone-of-the-tag' }],
    ['the reason there is none', { reason: 'the tag could not be fetched' }],
  ])('gives every step %s', async (_case, onHost) => {
    const steps = ALL.map((name) => stub(name));
    await runSteps(steps, { onHost });

    expect(steps.map((step) => step.run.mock.calls.map((call) => call[1]))).toEqual(ALL.map(() => [{ ...sourceOf(), onHost }]));
  });

  it('is not what a deploy without the option is', async () => {
    const step = stub('check');
    await runSteps([step]);

    expect(step.run.mock.calls[0]?.[1].onHost).toBeUndefined();
  });
});

describe('the context of a step', () => {
  it('is the same for every step, with the ID of the deploy\'s record', async () => {
    const steps = ALL.map((name) => stub(name));
    const wait = async () => undefined;
    const random: RandomSource = () => 0;
    const record = await runSteps(steps, { wait, random, actor: 'casey' });

    const context = { id: record.id, wait, random, actor: 'casey' };
    expect(steps.map((step) => step.run.mock.calls.map((call) => call[2]))).toEqual(ALL.map(() => [context]));
  });

  it('names the login of this machine\'s user when no actor is given', async () => {
    expect((await contextOf()).actor).toBe(userInfo().username);
  });

  it('leaves the randomness to the step when none is given', async () => {
    expect((await contextOf()).random).toBeUndefined();
  });

  it('waits by the clock of this machine when no other way is given', async () => {
    const { wait } = await contextOf();
    vi.useFakeTimers();
    try {
      let over = false;
      const waiting = wait(5000).then(() => {
        over = true;
      });
      vi.advanceTimersByTime(4999);
      await Promise.resolve();
      expect(over).toBe(false);
      vi.advanceTimersByTime(1);
      await waiting;
      expect(over).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the login name', () => {
  it('is the one this machine gives', () => {
    expect(loginName(() => ({ username: 'casey' }))).toBe('casey');
  });

  it.each<[string, () => { username: string }]>([
    ['has no name for the user', () => {
      throw new Error('uv_os_get_passwd returned ENOENT');
    }],
    ['gives an empty one', () => ({ username: '' })],
  ])('is unknown when this machine %s', (_case, read) => {
    expect(loginName(read)).toBe('unknown');
  });
});

describe('the deploy ID', () => {
  it('is <app>-<YYYYMMDD>-<HHMMSS>, from the clock read once, before the first step', async () => {
    const order: string[] = [];
    const first: DeployStep = {
      name: 'check',
      run: async () => {
        order.push('check');
        return { step: 'check', status: 'done', summary: '', findings: [], images: [] };
      },
    };
    const now = () => {
      order.push('clock');
      return STARTED;
    };
    const record = await deploy({ run: createFakeRunner([]).run, now, steps: [first], ...sourceOf() });
    expect(record.id).toBe(ID);
    expect(record.id).toMatch(/^[a-z0-9][a-z0-9-]*-\d{8}-\d{6}$/);
    expect(order).toEqual(['clock', 'check']);
  });

  it('takes this machine\'s clock when none is given', async () => {
    vi.useFakeTimers({ now: STARTED });
    try {
      const record = await deploy({ run: createFakeRunner([]).run, steps: [], ...sourceOf() });
      expect(record.id).toBe(ID);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a value that cannot be used', () => {
  const bad = '; rm -rf /';

  it('as a tag leaves the tag empty, and the app and the ID as they are', async () => {
    const { record, calls } = await run({}, { tag: `${TAG}${bad}` });
    expect(record).toMatchObject({ id: ID, app: 'orders', tag: '', status: 'failed', failedStep: 'check' });
    expect(calls).toEqual([]);
    expect(JSON.stringify(record)).not.toContain('rm -rf');
  });

  it('as an app ID leaves the app empty and the ID without it', async () => {
    const { record, calls } = await run({}, { manifest: { name: `orders${bad}` } });
    expect(record).toMatchObject({ id: 'unknown-20261116-143552', app: '', tag: TAG, status: 'failed', failedStep: 'check' });
    expect(calls).toEqual([]);
    expect(JSON.stringify(record)).not.toContain('rm -rf');
  });

  it('in the environment changes neither name', async () => {
    const { record } = await run({}, { env: {} });
    expect(record).toMatchObject({ id: ID, app: 'orders', tag: TAG, failedStep: 'check' });
  });
});

describe('the main entry', () => {
  it('exports the steps, the deploy, the rollback, the runner and the deploy ID', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'DEPLOY_STEPS',
      'build',
      'buildBase',
      'check',
      'createRunner',
      'deploy',
      'deployId',
      'publish',
      'rollback',
      'switchVersion',
    ]);
  });
});
