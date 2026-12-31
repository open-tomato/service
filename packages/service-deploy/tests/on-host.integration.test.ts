/** Whole deploys on the fake host in on-host mode, from `check` to `switch`. */

import type { FakeContainer, Moment } from './fake-host.js';
import type { DeployRecord } from '../src/records.js';
import type { Command, Runner } from '../src/runner.js';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deploy } from '../src/deploy.js';
import { BASE_VERSION } from '../src/input.js';

import { createFakeHost, FAKE_FOLDER, healthySlots, LOG_SECRET } from './fake-host.js';
import { createFakeRunner } from './fake-runner.js';

const TEMPLATE = readFileSync(new URL('./fixtures/compose.yaml', import.meta.url), 'utf8');
const REGISTRY = 'registry.example.com:5000';
const REPO = 'https://git.example.com/acme/orders-app.git';
const NETWORK = 'proxy-net';
const TOKEN = 'fake-token-abcd';
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
/** The clone of the tag on the host. No command here reaches a disk, so it need not be there. */
const CLONE = '/srv/clones/orders';

/** The files that belong to the operator, with what they hold before the first deploy. */
const GUARDED: Readonly<Record<string, string>> = {
  '.env': 'APP_ID=orders\nREGISTRY=registry.example.com\nAPP_SETTING=kept\n',
  'compose.override.yaml': 'services:\n  serve:\n    scale: 1\n',
};
/** A file that a deploy which did not end has left. */
const LEFT_OVER = 'name: orders-left-over\n';

/** The IDs of the runs: an ID holds the second of its start, and each run starts a minute later. */
const FIRST_ID = 'orders-20261116-143552';
const SECOND_ID = 'orders-20261116-143652';
const UNHEALTHY_ID = 'orders-20261116-143752';
const LEFT_OVER_ID = 'orders-20261116-143852';

/** What the host holds at one time. */
interface Snapshot {
  readonly files: Readonly<Record<string, string>>;
  readonly containers: readonly FakeContainer[];
}

/** What one deploy did. */
interface Run {
  readonly record: DeployRecord;
  /** The commands of this deploy alone, and what the host had run after each it carried out. */
  readonly calls: readonly Command[];
  readonly moments: readonly Moment[];
  readonly before: Snapshot;
  readonly after: Snapshot;
}

let dockerConfig: string;

beforeAll(() => {
  // Without a folder of its own a deploy would read the Docker login of the machine it runs on.
  dockerConfig = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  writeFileSync(join(dockerConfig, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: 'fake-login-abcd' } } }));
});

afterAll(() => rmSync(dockerConfig, { recursive: true }));

/** The last argument of a command: the image, the ref or the network. */
function last({ args }: Command): string {
  return args.at(-1) ?? '';
}

/**
 * The host as the machine that runs the deploy, with its registry and the app's
 * git remote, and `deploy` run on it. Each deploy sees what the ones before it
 * left.
 */
function createStack() {
  const host = createFakeHost({ onHost: true, files: GUARDED, hooks: ['pre-switch'] });
  /** The images the registry holds. */
  const registry = new Set<string>();

  const fake = createFakeRunner([
    { when: 'docker buildx version' },
    { when: 'docker buildx build' },
    { when: 'docker version' },
    { when: 'docker compose version' },
    { when: 'docker network inspect', answer: (command) => ({ stdout: `${last(command)}\n` }) },
    {
      when: 'docker --debug manifest inspect',
      answer: (command) => registry.has(last(command))
        ? { stdout: '{}\n' }
        : { exitCode: 1, stderr: `no such manifest: ${last(command)}\n` },
    },
    {
      when: 'docker push',
      answer: (command) => {
        registry.add(last(command));
        return {};
      },
    },
    { when: 'git --version' },
    { when: 'git rev-parse' },
    { when: 'git show', answer: { stdout: TEMPLATE } },
    { when: /^git .*ls-remote /, answer: (command) => ({ stdout: `${'a'.repeat(40)}\t${last(command)}\n` }) },
    { when: 'getent passwd 1000' },
    { when: 'cat /etc/docker/daemon.json', answer: { stdout: '{"builder":{"gc":{"defaultKeepStorage":"20GB"}}}' } },
    ...host.script,
  ]);

  /** The commands after which `.env` or `compose.override.yaml` held another text than before them. */
  const writers: Command[] = [];
  const guarded = () => JSON.stringify(Object.keys(GUARDED).map((name) => host.files.get(name)));
  const run: Runner = async (command, options) => {
    const before = guarded();
    // The fake host does the work as it is called, so nothing else comes between.
    const answer = fake.run(command, options);
    if (guarded() !== before) writers.push(command);
    return answer;
  };

  const snapshot = (): Snapshot => ({ files: Object.fromEntries(host.files), containers: host.containers() });

  let runs = 0;
  async function deployTag(tag: string): Promise<Run> {
    const [calls, moments, before] = [fake.calls.length, host.moments.length, snapshot()];
    const started = new Date(Date.UTC(2026, 10, 16, 14, 35 + runs, 52, 900));
    // Each deploy gets instance names of its own: `aaaaaa`, then `bbbbbb`.
    const letter = runs;
    runs += 1;
    const record = await deploy({
      run,
      tag,
      manifest: { name: 'orders', repository: REPO },
      env: {
        // Not an alias: a deploy that read it would refuse it.
        DEPLOY_SSH_HOST: 'not an alias;',
        DEPLOY_REGISTRY: REGISTRY,
        DEPLOY_ROOT: '/srv/apps',
        DEPLOY_PROXY_NETWORK: NETWORK,
        DOCKER_CONFIG: dockerConfig,
        GIT_AUTH_TOKEN: TOKEN,
      },
      onHost: { folder: CLONE },
      now: () => started,
      wait: host.wait,
      random: () => letter,
      actor: 'casey',
    });
    expect([...fake.unscripted, ...host.unscripted]).toEqual([]);
    return { record, calls: fake.calls.slice(calls), moments: host.moments.slice(moments), before, after: snapshot() };
  }

  return { host, calls: fake.calls, writers, deploy: deployTag };
}

/** The status of each finding of a step, by its name. */
function findingsOf(record: DeployRecord, step: string): Readonly<Record<string, string>> {
  const found = record.steps.find((each) => each.step === step)?.findings ?? [];
  return Object.fromEntries(found.map(({ name, status }) => [name, status]));
}

/** The containers of a slot, as they are in a snapshot. */
function slotOf({ containers }: Snapshot, slot: 'a' | 'b'): readonly FakeContainer[] {
  return containers.filter((each) => each.slot === slot);
}

/** The path a command changes on the host, in the app's folder or outside it: none for one that only reads. */
function changedBy({ program, args }: Command): readonly string[] {
  if (program === 'mv') return args.slice(-2);
  return ['cp', 'mkdir', 'rm'].includes(program)
    ? args.slice(-1)
    : [];
}

describe('a deploy on the host', () => {
  /** One history of one host: two good deploys, then two that fail. */
  let stack: ReturnType<typeof createStack>;
  let first: Run;
  let second: Run;
  let unhealthy: Run;
  let leftOver: Run;

  beforeAll(async () => {
    stack = createStack();
    const { host } = stack;
    first = await stack.deploy('v1.4.0');
    host.hooks.add('start');
    second = await stack.deploy('v1.5.0');
    host.behave('serve', { unhealthyAfter: 5 });
    unhealthy = await stack.deploy('v1.6.0');
    host.behave('serve', { healthyAfter: 5 });
    host.files.set('compose.next.yaml', LEFT_OVER);
    leftOver = await stack.deploy('v1.6.0');
  });

  describe('of a new version that does not get healthy', () => {
    it('fails in switch, with verify as the gap and the new slot cleared', () => {
      expect(unhealthy.record).toMatchObject({ id: UNHEALTHY_ID, status: 'failed', failedStep: 'switch' });
      expect(findingsOf(unhealthy.record, 'switch')).toEqual({ stage: 'ok', verify: 'gap', discard: 'ok' });
      expect(slotOf(unhealthy.after, 'a')).toEqual([]);
      expect(unhealthy.after.files).not.toHaveProperty(['compose.next.yaml']);
    });

    it('leaves the old slot running, with its containers untouched', () => {
      const old = slotOf(unhealthy.before, 'b');
      expect(healthySlots(old)).toEqual(['b']);
      expect(slotOf(unhealthy.after, 'b')).toEqual(old);
      expect(healthySlots(unhealthy.after.containers)).toEqual(['b']);

      // At no time on the way was one of them down, and none was stopped, removed or read for a log.
      const ids = old.map(({ id }) => id);
      expect(unhealthy.moments.length).toBeGreaterThan(0);
      for (const { running } of unhealthy.moments) {
        expect(running.map(({ id }) => id)).toEqual(expect.arrayContaining(ids));
      }
      const touching = unhealthy.calls.filter(({ program, args }) => program === 'docker'
        && ['stop', 'rm', 'logs'].includes(args[0] ?? '')
        && args.some((arg) => ids.includes(arg)));
      expect(touching).toEqual([]);

      for (const name of ['compose.yaml', 'compose.previous.yaml']) {
        expect(unhealthy.after.files[name]).toBe(unhealthy.before.files[name]);
      }
    });

    it('keeps the failed logs and the deploy\'s log in deploy-logs', () => {
      const added = Object.keys(unhealthy.after.files).filter((name) => !(name in unhealthy.before.files));
      const logs = ['serve', 'mcp'].map((role) => `deploy-logs/${UNHEALTHY_ID}-orders-${role}-cccccc.log`);
      expect(added.sort()).toEqual([...logs, `deploy-logs/${UNHEALTHY_ID}.json`].sort());
      for (const [at, role] of ['serve', 'mcp'].entries()) {
        expect(unhealthy.after.files[logs[at] ?? '']).toContain(`orders-${role}-cccccc starts with password ${LOG_SECRET}\n`);
      }
      // The log stays on the host: the record does not quote it.
      expect(JSON.stringify(unhealthy.record)).not.toContain(LOG_SECRET);
    });
  });

  describe('with a compose.next.yaml that is left over', () => {
    it('stops in check, with that file as the gap', () => {
      expect(leftOver.record).toMatchObject({ id: LEFT_OVER_ID, status: 'failed', failedStep: 'check' });
      expect(leftOver.record.steps.map(({ step }) => step)).toEqual(['check']);
      const gaps = Object.entries(findingsOf(leftOver.record, 'check')).filter(([, status]) => status === 'gap');
      expect(gaps).toEqual([['unfinished-deploy', 'gap']]);
    });

    it('builds nothing and changes nothing on the host', () => {
      // The host was asked, so the gap is what stopped the deploy.
      expect(leftOver.calls.length).toBeGreaterThan(0);
      expect(leftOver.calls.filter(({ args }) => ['build', 'push', 'up', 'pull', 'stop', 'rm'].some((word) => args.includes(word))))
        .toEqual([]);
      expect(leftOver.calls.flatMap(changedBy)).toEqual([]);
      expect(leftOver.after.files['compose.next.yaml']).toBe(LEFT_OVER);
      expect(leftOver.after).toEqual(leftOver.before);
    });
  });

  describe('for the first and the second time', () => {
    it('takes slot a and then slot b', () => {
      expect([first.record, second.record]).toMatchObject([
        { id: FIRST_ID, status: 'done', failedStep: null },
        { id: SECOND_ID, status: 'done', failedStep: null },
      ]);
      expect(healthySlots(first.after.containers)).toEqual(['a']);
      expect(healthySlots(second.after.containers)).toEqual(['b']);
      expect(slotOf(second.after, 'a').map(({ state }) => state)).toEqual(['exited', 'exited']);

      expect(first.after.files['compose.yaml']).toContain('name: ${APP_ID}-a\n');
      expect(second.after.files['compose.yaml']).toContain('name: ${APP_ID}-b\n');
      expect(second.after.files['compose.previous.yaml']).toBe(first.after.files['compose.yaml']);
    });
  });

  describe('over that whole history', () => {
    it('comes from deploys that went every way, over the clone of the tag', () => {
      const programs = new Set(stack.calls.map(({ program }) => program));
      expect([...programs].sort())
        .toEqual(['./hooks/pre-switch', 'cat', 'cp', 'docker', 'env', 'getent', 'git', 'ls', 'mkdir', 'mv', 'rm']);
      expect(stack.calls.some(({ args }) => args.includes('./hooks/start'))).toBe(true);
      const shown = stack.calls.filter(({ program, args }) => program === 'git' && args.includes('show'));
      expect(shown.length).toBeGreaterThan(0);
      for (const { cwd } of shown) expect(cwd).toBe(CLONE);
    });

    it('sends no ssh and no sftp', () => {
      expect(stack.calls.filter(({ program }) => program === 'ssh' || program === 'sftp')).toEqual([]);
    });

    it('gives no command a DOCKER_HOST, and removes the caller\'s from each that reaches the host\'s Docker', () => {
      for (const { env = {} } of stack.calls) expect(env['DOCKER_HOST']).toBeUndefined();
      // A variable that is not named is inherited from the process, so it has to be named to be removed.
      const inheriting = stack.calls.filter(({ program, cwd, env = {} }) => (program === 'docker' || cwd === FAKE_FOLDER)
        && !('DOCKER_HOST' in env));
      // These two ask Docker's client and the registry, and no daemon.
      expect([...new Set(inheriting.map(({ args }) => args.join(' ')))].sort())
        .toEqual([`--debug manifest inspect ${BASE}`, 'buildx version']);
    });

    it('changes neither .env nor compose.override.yaml', () => {
      const changed = stack.calls.flatMap(changedBy);
      expect(changed.filter((path) => !path.startsWith(`${FAKE_FOLDER}/`))).toEqual([]);
      // Each kind of change was in play, and these are all the paths one named.
      const names = [...new Set(changed.map((path) => path.slice(FAKE_FOLDER.length + 1)))];
      expect(names.filter((name) => !name.startsWith('deploy-logs/')).sort())
        .toEqual(['compose.next.yaml', 'compose.previous.yaml', 'compose.yaml', 'deploy-logs']);
      expect(names.filter((name) => Object.keys(GUARDED).some((guarded) => name.includes(guarded)))).toEqual([]);
      expect(stack.writers).toEqual([]);
    });

    it('leaves both files with their text', () => {
      const held = Object.fromEntries(Object.keys(GUARDED).map((name) => [name, stack.host.files.get(name)]));
      expect(held).toEqual(GUARDED);
    });
  });
});
