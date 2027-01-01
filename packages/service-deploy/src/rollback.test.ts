import type { DeployRecord, RollbackOptions, StepName } from './index.js';
import type { Command } from './runner.js';
import type { FakeHost } from '../tests/fake-host.js';

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots, LOG_SECRET } from '../tests/fake-host.js';
import { createFakeRunner } from '../tests/fake-runner.js';

import { sshFolderCommand } from './commands.js';
import { deploy, DEPLOY_STEPS } from './deploy.js';
import { readHeader } from './host-file.js';
import { rollback } from './rollback.js';

const OLD = 'v1.4.0';
const NEW = 'v1.5.0';
const PREVIOUS = 'compose.previous.yaml';
const NEXT = 'compose.next.yaml';
const SECRET = 'fake-token-abcd';
const REGISTRY = 'registry.example.com:5000';
const TEMPLATE = readFileSync(new URL('../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const START = Date.parse('2026-11-16T14:35:52.900Z');
const PHASES = ['stage', 'verify', 'cut-over', 'drain'];
const READ_PREVIOUS = sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, 'previousComposeFile', { timeoutMs: 30_000 });

const SOURCE = {
  manifest: { name: '@acme/orders', repository: 'https://git.example.com/acme/orders-app.git' },
  env: {
    DEPLOY_SSH_HOST: FAKE_SSH_HOST,
    DEPLOY_REGISTRY: REGISTRY,
    DEPLOY_ROOT: '/srv/apps',
    DEPLOY_PROXY_NETWORK: 'proxy-net',
    GIT_AUTH_TOKEN: SECRET,
  },
} as const;

/** What one run did. */
interface Run {
  readonly record: DeployRecord;
  /** The commands of this run alone. */
  readonly calls: readonly Command[];
}

/** One host, and the runs against it. Each starts a minute after the one before, since an ID holds the second of its start. */
function createApp(host: FakeHost = createFakeHost()) {
  // A build, a push or a look at the remote has no entry, so it would be listed as unscripted.
  const fake = createFakeRunner([
    { when: 'git rev-parse', answer: { stdout: `${'a'.repeat(40)}\n` } },
    { when: 'git show', answer: { stdout: TEMPLATE } },
    ...host.script,
  ]);
  let runs = 0;

  async function run(start: (options: RollbackOptions) => Promise<DeployRecord>, changes: Partial<RollbackOptions> = {}): Promise<Run> {
    const before = fake.calls.length;
    const startedAt = START + runs * 60_000;
    runs += 1;
    const record = await start({
      ...SOURCE, run: fake.run, now: () => new Date(startedAt), wait: host.wait, random: () => 0, actor: 'casey', ...changes,
    });
    expect([...fake.unscripted, ...host.unscripted]).toEqual([]);
    expect(JSON.stringify(record)).not.toMatch(new RegExp(`${SECRET}|${LOG_SECRET}|192\\.0\\.2`));
    return { record, calls: fake.calls.slice(before) };
  }

  return {
    host,
    switchTo: (tag: string) => run((options) => deploy({ ...options, tag, steps: DEPLOY_STEPS.filter(({ name }) => name === 'switch') })),
    rollBack: (changes?: Partial<RollbackOptions>) => run(rollback, changes),
  };
}

/** An app that was deployed at `OLD` and then at `NEW`, so that it serves from slot b. */
async function deployedTwice() {
  const app = createApp();
  for (const tag of [OLD, NEW]) expect((await app.switchTo(tag)).record.status).toBe('done');
  return app;
}

/** The tag and the slot in the header of a file on the host. */
function versionIn({ files }: FakeHost, name: string) {
  const { tag, slot } = readHeader(files.get(name) ?? '') ?? {};
  return `${tag} ${slot}`;
}

function running(host: FakeHost): readonly string[] {
  return host.containers().filter(({ state }) => state === 'running')
    .map(({ id }) => id);
}

describe('a rollback', () => {
  it('is a deploy of the tag before, with an ID of its own and switch as its only step', async () => {
    const { host, rollBack } = await deployedTwice();
    const { record } = await rollBack();

    expect(record).toMatchObject({ id: 'orders-20261116-143752', app: 'orders', tag: OLD, status: 'done', failedStep: null });
    expect(record.steps).toMatchObject([{
      step: 'switch',
      status: 'done',
      summary: `orders ${OLD} serves from slot a`,
      images: [`${REGISTRY}/open-tomato/orders:${OLD}`],
    }]);
    expect(host.containers().filter(({ state }) => state === 'running')
      .map(({ deploy: id, slot }) => `${id} ${slot}`)).toEqual([`${record.id} a`, `${record.id} a`]);
  });

  it('passes through the four phases, and one whole healthy slot runs at every command', async () => {
    const { host, rollBack } = await deployedTwice();
    const before = host.moments.length;
    const { record } = await rollBack();

    expect(record.steps[0]?.findings.map(({ name, status }) => `${name} ${status}`)).toEqual(PHASES.map((name) => `${name} ok`));
    expect(JSON.parse(host.files.get(`deploy-logs/${record.id}.json`) ?? 'null')).toMatchObject({ tag: OLD, actor: 'casey', slot: 'a' });
    const moments = host.moments.slice(before);
    expect(moments.length).toBeGreaterThan(PHASES.length);
    for (const moment of moments) expect(healthySlots(moment.running)).not.toEqual([]);
  });

  it('builds nothing, pushes nothing and does not ask the git remote', async () => {
    const { rollBack } = await deployedTwice();
    const { calls } = await rollBack();

    expect(calls[0]).toEqual(READ_PREVIOUS);
    const names = new Set(calls.map(({ program, args }) => program === 'ssh' || program === 'sftp'
      ? program
      : `${program} ${args[0]}`));
    expect([...names].sort()).toEqual(['docker inspect', 'docker ps', 'docker stop', 'git rev-parse', 'git show', 'sftp', 'ssh']);
  });

  it('leaves the version it replaced as the one before, so a second one goes forward again', async () => {
    const { host, rollBack } = await deployedTwice();
    expect([versionIn(host, 'compose.yaml'), versionIn(host, PREVIOUS)]).toEqual([`${NEW} b`, `${OLD} a`]);

    await rollBack();
    expect([versionIn(host, 'compose.yaml'), versionIn(host, PREVIOUS)]).toEqual([`${OLD} a`, `${NEW} b`]);

    const { record } = await rollBack();
    expect(record).toMatchObject({ id: 'orders-20261116-143852', tag: NEW, status: 'done' });
    expect([versionIn(host, 'compose.yaml'), versionIn(host, PREVIOUS)]).toEqual([`${NEW} b`, `${OLD} a`]);
    expect(healthySlots(host.containers().filter(({ state }) => state === 'running'))).toEqual(['b']);
  });

  it('tells the tag once, before it starts anything', async () => {
    const { host, rollBack } = await deployedTwice();
    const old = running(host);
    const told: unknown[] = [];
    await rollBack({ onTag: (tag) => told.push([tag, host.files.has(NEXT), running(host)]) });
    expect(told).toEqual([[OLD, false, old]]);
  });

  it('fails when the caller cannot be told the tag, and starts nothing', async () => {
    const { host, rollBack } = await deployedTwice();
    const old = running(host);
    const { record } = await rollBack({
      onTag: () => {
        throw new Error(SECRET);
      },
    });
    expect(record).toMatchObject({ tag: OLD, status: 'failed', failedStep: 'switch' });
    expect(running(host)).toEqual(old);
  });

  it('keeps the version that serves when the one before does not get healthy', async () => {
    const { host, rollBack } = await deployedTwice();
    const old = running(host);
    host.behave('serve', { staysStarting: true });
    const { record } = await rollBack();
    expect(record).toMatchObject({ tag: OLD, status: 'failed', failedStep: 'switch' });
    expect(running(host)).toEqual(old);
    expect([versionIn(host, 'compose.yaml'), versionIn(host, PREVIOUS)]).toEqual([`${NEW} b`, `${OLD} a`]);
  });
});

describe('a rollback that cannot start', () => {
  const OTHER_APP = `# service-deploy app=billing tag=${OLD} slot=a deploy=billing-20261116-143552\n`;

  it.each<[string, (host: FakeHost) => unknown, RegExp, RegExp]>([
    ['the file is missing', ({ files }) => files.delete(PREVIOUS), /could not be read/, /service-deploy switch <tag>/],
    ['the file has no header', ({ files }) => files.set(PREVIOUS, `name: orders-a # ${SECRET}\n`), /header/, /service-deploy switch <tag>/],
    ['the header holds no usable tag', ({ files }) => files.set(PREVIOUS, (files.get(PREVIOUS) ?? '').replace(`tag=${OLD}`, `tag=${OLD};${SECRET}`)), /header/, /service-deploy switch <tag>/],
    ['the header names another app', ({ files }) => files.set(PREVIOUS, OTHER_APP), /another app/, /DEPLOY_ROOT/],
    ['the host cannot be reached', (host) => host.fail({
      step: 'previousComposeFile',
      answer: { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` },
    }), /the ssh connection to the host failed/, /run "ssh deploy-host"/],
    ['the host does not answer in time', (host) => host.fail({
      step: 'previousComposeFile',
      answer: { exitCode: 124 },
    }), /did not answer in time/, /run "ssh deploy-host"/],
  ])('since %s is a failed switch with a fix, after one reading', async (_case, prepare, detail, fix) => {
    const { host, rollBack } = await deployedTwice();
    prepare(host);
    const [files, containers] = [new Map(host.files), host.containers()];
    const told: string[] = [];
    const { record, calls } = await rollBack({ onTag: (tag) => told.push(tag) });

    expect(record).toMatchObject({ id: 'orders-20261116-143752', app: 'orders', tag: '', status: 'failed', failedStep: 'switch' });
    expect(record.steps).toEqual([{
      step: 'switch',
      status: 'failed',
      summary: expect.stringMatching(/^orders could not be rolled back: .*, so nothing was started$/),
      findings: [{ name: 'previous-version', status: 'gap', detail: expect.stringMatching(detail), fix: expect.stringMatching(fix) }],
      images: [],
    }]);
    expect(calls).toEqual([READ_PREVIOUS]);
    expect(told).toEqual([]);
    expect(host.files).toEqual(files);
    expect(host.containers()).toEqual(containers);
  });

  it('after a first deploy has no version to go back to', async () => {
    const app = createApp();
    await app.switchTo(OLD);
    const { record } = await app.rollBack();
    expect(record).toMatchObject({ tag: '', status: 'failed', failedStep: 'switch' });
    expect(versionIn(app.host, 'compose.yaml')).toBe(`${OLD} a`);
  });

  it('since a compose.next.yaml is left stops in switch, before the first phase', async () => {
    const { host, rollBack } = await deployedTwice();
    host.files.set(NEXT, 'left');
    const [files, containers] = [new Map(host.files), host.containers()];
    const { record } = await rollBack();

    expect(record).toMatchObject({ tag: OLD, status: 'failed', failedStep: 'switch' });
    expect(record.steps[0]?.findings.map(({ name }) => name)).toEqual(['unfinished-deploy']);
    expect(host.files).toEqual(files);
    expect(host.containers()).toEqual(containers);
  });

  it('since the input cannot be used names every problem but the tag, and runs no command', async () => {
    const { rollBack } = createApp();
    const { record, calls } = await rollBack({ manifest: { name: 'orders; rm -rf /' }, env: {} });

    expect(record).toMatchObject({ id: 'unknown-20261116-143552', app: '', tag: '', failedStep: 'switch' });
    expect(record.steps).toMatchObject([{ step: 'switch', status: 'failed', summary: '6 input values cannot be used, so nothing was started' }]);
    expect(record.steps[0]?.findings.map(({ name }) => name)).toEqual(['app-id', 'repo-url', 'ssh-host', 'registry', 'deploy-root', 'proxy-network']);
    expect(JSON.stringify(record)).not.toContain('rm -rf');
    expect(calls).toEqual([]);
  });

  it('since it is asked for on the host, which its options leave out, runs no command', async () => {
    const { rollBack } = await deployedTwice();
    // @ts-expect-error -- a rollback runs from a clone of the app and reaches the host over ssh
    const changes: Partial<RollbackOptions> = { onHost: { folder: '/tmp/clone-of-the-tag' } };
    const { record, calls } = await rollBack(changes);

    expect(record).toMatchObject({ tag: '', status: 'failed', failedStep: 'switch' });
    expect(calls).toEqual([]);
  });

  it('since the runner throws is a failed switch without the error\'s text', async () => {
    const { rollBack } = createApp();
    const { record } = await rollBack({ run: () => Promise.reject(new Error(SECRET)) });
    const step: StepName = 'switch';
    expect(record).toMatchObject({ tag: '', status: 'failed', failedStep: step });
    expect(record.steps).toMatchObject([{ step, status: 'failed', findings: [{ status: 'gap', fix: expect.any(String) }] }]);
  });
});
