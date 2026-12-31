import type { StepContext } from './context.js';
import type { FakeHost, FakeHostOptions, SeedContainer } from '../../tests/fake-host.js';
import type { InputSource } from '../input.js';
import type { StepRecord } from '../records.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_SSH_HOST, healthySlots, LOG_SECRET } from '../../tests/fake-host.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { readHeader } from '../host-file.js';

import { switchVersion } from './switch.js';

const TAG = 'v1.5.0';
const DEPLOY = 'orders-20261116-143552';
const OLD_DEPLOY = 'orders-20261115-090000';
const NEXT = 'compose.next.yaml';
const LOG = `deploy-logs/${DEPLOY}.json`;
const IMAGE = `registry.example.com:5000/open-tomato/orders:${TAG}`;
const SERVE = 'orders-serve-aaaaaa';
const MCP = 'orders-mcp-aaaaaa';
const SECRET = 'fake-token-abcd';
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const CURRENT = `# service-deploy app=orders tag=v1.4.0 slot=a deploy=${OLD_DEPLOY}\nname: orders-a\n`;

const HOST_ENV = {
  DEPLOY_REGISTRY: 'registry.example.com:5000',
  DEPLOY_ROOT: '/srv/apps',
  DEPLOY_PROXY_NETWORK: 'proxy-net',
  GIT_AUTH_TOKEN: SECRET,
} as const;
const MANIFEST = { name: '@acme/orders', repository: 'https://git.example.com/acme/orders-app.git' } as const;

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` } as const;

describe.each(MODES)('the switch step %s', (_mode, sshHost) => {
  const onHost = sshHost === undefined;
  const ENV = onHost
    ? HOST_ENV
    : { ...HOST_ENV, DEPLOY_SSH_HOST: FAKE_SSH_HOST };
  /** The tag's clone, which only a deploy on the host itself comes with. */
  const CLONE = onHost
    ? { folder: '/srv/clones/orders' }
    : undefined;
  /** What a deploy is asked with. */
  const SOURCE: InputSource = {
    tag: TAG,
    manifest: MANIFEST,
    env: ENV,
    ...(CLONE && { onHost: CLONE }),
  };

  /** What a good second deploy sends, from the first reading to the log. */
  const READS = ['git rev-parse', 'git show', 'list', 'docker ps', 'composeFile'];
  const POLL = ['docker ps', 'docker inspect'];
  const STAGE = [`put ${NEXT}`, 'pull', 'up'];
  /** One batch over ssh, and two commands on the host itself. */
  const RENAMES = onHost
    ? ['rename compose.yaml compose.previous.yaml', `rename ${NEXT} compose.yaml`]
    : [`rename compose.yaml compose.previous.yaml, rename ${NEXT} compose.yaml`];
  /** The commands that save a log. On the host itself, one of its own makes the folder. */
  const saving = (log: string) => [
    ...(onHost
      ? ['mkdir deploy-logs']
      : []),
    `put ${log}`,
  ];

  /** What a test can change of a call; the rest is a good deploy of `v1.5.0`. */
  interface Case {
    readonly source?: Partial<InputSource>;
    readonly context?: Partial<StepContext>;
    readonly tagHere?: Partial<CommandResult>;
    readonly template?: Partial<CommandResult>;
    /** Runs before each command. */
    readonly onSend?: (command: Command) => unknown;
    /** May change what a command answered, once it has done its work. */
    readonly onDone?: (command: Command) => Partial<CommandResult> | undefined;
  }

  /** The folder this machine's temporary files go to in a test, and nothing else does. */
  let scratch: string;
  const { TMPDIR } = process.env;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
    process.env['TMPDIR'] = scratch;
  });

  afterEach(() => {
    if (TMPDIR === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = TMPDIR;
    rmSync(scratch, { recursive: true });
  });

  const OLD_SLOT: readonly SeedContainer[] = ['serve', 'mcp'].map((role) => ({ role, slot: 'a', deploy: OLD_DEPLOY }));

  /** A host with the old version running in slot a. */
  function runningHost(options: FakeHostOptions = {}): FakeHost {
    return createFakeHost({ onHost, files: { 'compose.yaml': CURRENT }, containers: OLD_SLOT, ...options });
  }

  /** Names a command by what it does. */
  function nameOf(command: Command): string {
    const { program, args } = command;
    return program === 'git'
      ? `git ${args[0]}`
      : workOf(command).replace(/^ls .*/, 'list');
  }

  /** Runs the step, and checks what holds however it ends. */
  async function runSwitch(host: FakeHost, { source, context, tagHere, template, onSend, onDone }: Case = {}) {
    const old = host.containers();
    const guarded = ['.env', 'compose.override.yaml'].map((name) => host.files.get(name));
    const fake = createFakeRunner([
      { when: 'git rev-parse', answer: tagHere ?? { stdout: `${'a'.repeat(40)}\n` } },
      { when: 'git show', answer: template ?? { stdout: TEMPLATE } },
      ...host.script,
    ]);
    const run: Runner = async (command, options) => {
      onSend?.(command);
      return { ...await fake.run(command, options), ...onDone?.(command) };
    };

    const record = await switchVersion(
      run,
      { ...SOURCE, ...source },
      { id: DEPLOY, actor: 'casey', wait: host.wait, random: () => 0, ...context },
    );

    expect([...fake.unscripted, ...host.unscripted]).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
    expect(['.env', 'compose.override.yaml'].map((name) => host.files.get(name))).toEqual(guarded);

    // Until the files are renamed no command holds the ID of an old container, and one whole healthy slot always runs.
    const names = fake.calls.map(nameOf);
    const renamed = names.indexOf(RENAMES.at(-1) ?? '');
    const before = JSON.stringify(fake.calls.slice(0, renamed === -1
      ? undefined
      : renamed + 1));
    for (const { id } of old) expect(before).not.toContain(id);
    if (healthySlots(old).length > 0) for (const { running } of host.moments) expect(healthySlots(running)).not.toEqual([]);

    expect(record.step).toBe('switch');
    expect(record.status === 'failed').toBe(record.findings.some(({ status }) => status === 'gap'));
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
    for (const secret of [SECRET, LOG_SECRET, '192.0.2.10', 'exited with 1', 'made to fail', scratch]) {
      expect(JSON.stringify(record)).not.toContain(secret);
      expect(host.files.get(LOG) ?? '').not.toContain(secret);
    }
    if (onHost) expect(`${JSON.stringify(record)}${host.files.get(LOG)}`).not.toMatch(/ssh|sftp|package\.json/i);
    return { record, names, calls: fake.calls };
  }

  function logOf(host: FakeHost): Record<string, unknown> {
    return JSON.parse(host.files.get(LOG) ?? 'null') as Record<string, unknown>;
  }

  /** The findings as `<name> <status>`. */
  function namesIn({ findings }: Pick<StepRecord, 'findings'>): readonly string[] {
    return findings.map(({ name, status }) => `${name} ${status}`);
  }

  function freshOf(host: FakeHost) {
    return host.containers().filter(({ deploy }) => deploy === DEPLOY);
  }

  describe('switchVersion, when everything answers', () => {
    it('runs the four phases in order and answers with a finding for each', async () => {
      const host = runningHost();

      const { record, names } = await runSwitch(host);

      expect(record).toMatchObject({ status: 'done', summary: `orders ${TAG} serves from slot b`, images: [IMAGE] });
      expect(namesIn(record)).toEqual(['stage ok', 'verify ok', 'cut-over ok', 'drain ok']);
      expect([...names.slice(0, READS.length)].sort()).toEqual([...READS].sort());
      expect(names.slice(READS.length)).toEqual([...STAGE, ...POLL, ...RENAMES, 'docker stop', ...saving(LOG)]);
      expect(healthySlots(host.containers())).toEqual(['b']);
      expect(readHeader(host.files.get('compose.yaml') ?? '')).toEqual({ app: 'orders', tag: TAG, slot: 'b', deploy: DEPLOY });
      expect(host.files.get('compose.previous.yaml')).toBe(CURRENT);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('writes the log of the deploy, with the four phases as they are in the record', async () => {
      const host = runningHost();

      const { record } = await runSwitch(host);

      expect(logOf(host)).toEqual({
        deploy: DEPLOY,
        app: 'orders',
        tag: TAG,
        slot: 'b',
        actor: 'casey',
        instances: [SERVE, MCP],
        phases: record.findings,
      });
    });

    it('logs who the context says deploys, whatever this machine calls its user', async () => {
      const host = runningHost();
      await runSwitch(host, { context: { actor: 'release of "casey"' } });
      expect(logOf(host)['actor']).toBe('release of "casey"');
    });

    it('starts slot a on a first deploy, and stops nothing', async () => {
      const host = createFakeHost({ onHost });

      const { record, names } = await runSwitch(host);

      expect(record).toMatchObject({ status: 'done', summary: `orders ${TAG} serves from slot a` });
      expect(namesIn(record)).toEqual(['stage ok', 'verify ok', 'cut-over ok', 'drain ok']);
      expect(names).not.toContain('docker stop');
      expect(logOf(host)).toMatchObject({ slot: 'a' });
      expect(healthySlots(host.containers())).toEqual(['a']);
    });

    it('runs the hooks of the host', async () => {
      const host = runningHost({ hooks: ['pre-switch', 'start'] });

      const { names } = await runSwitch(host);

      expect(names).toEqual(expect.arrayContaining(['preSwitchHook', 'startHook']));
      expect(names).not.toContain('up');
    });

    it('is done with a warning when the start command failed and the containers got healthy', async () => {
      const host = runningHost();

      // The start does its work and answers too late.
      const { record } = await runSwitch(host, {
        onDone: (command) => (nameOf(command) === 'up'
          ? { exitCode: 124 }
          : undefined),
      });

      expect(namesIn(record)).toEqual(['stage warning', 'verify ok', 'cut-over ok', 'drain ok']);
      expect(record).toMatchObject({ status: 'done', summary: `orders ${TAG} serves from slot b, but 1 warning` });
    });

    it('makes the instance names without a random source, too', async () => {
      const host = runningHost();

      await runSwitch(host, { context: { random: undefined } });

      expect(logOf(host)['instances']).toEqual([expect.stringMatching(/^orders-serve-[a-z0-9]{6}$/), expect.stringMatching(/^orders-mcp-[a-z0-9]{6}$/)]);
      expect(logOf(host)['instances']).toEqual(freshOf(host).map(({ instance }) => instance));
    });
  });

  describe('switchVersion, when it cannot start', () => {
    it.each<[string, Partial<InputSource>, string]>([
      ['the tag', { tag: 'v1; rm' }, 'tag'],
      ['the app ID', { manifest: { ...MANIFEST, name: 'Orders!' } }, 'app-id'],
      ['the repo', { manifest: { name: 'orders' } }, 'repo-url'],
      // On the host itself the alias is not read.
      ...(onHost
        ? []
        : [['the ssh alias', { env: { ...ENV, DEPLOY_SSH_HOST: '-oProxyCommand=x' } }, 'ssh-host'] as [string, Partial<InputSource>, string]]),
      ['the folder', { env: { ...ENV, DEPLOY_ROOT: '/srv/$(id)' } }, 'deploy-root'],
    ])('sends no command when %s cannot be used', async (_, source, name) => {
      const host = runningHost();

      const { record, calls } = await runSwitch(host, { source });

      expect(calls).toEqual([]);
      expect(record).toMatchObject({ status: 'failed', summary: '1 input value cannot be used, so nothing was started', images: [] });
      expect(namesIn(record)).toEqual([`${name} gap`]);
    });

    it.each([
      ['of another app', 'widgets-20261116-143552'],
      ['of an app whose name goes on', 'orders-api-20261116-143552'],
      ['with a path in it', `${DEPLOY}/../x`],
      ['with a line end', `${DEPLOY}\nrm x`],
      ['that is empty', ''],
    ])('sends no command for a deploy ID %s', async (_, id) => {
      const host = runningHost();

      const { record, calls } = await runSwitch(host, { context: { id } });

      expect(calls).toEqual([]);
      expect(record).toMatchObject({ status: 'failed', images: [] });
      expect(namesIn(record)).toEqual(['deploy-id gap']);
    });

    it('names every gap of the folder and of the template, and changes nothing', async () => {
      const host = runningHost({ files: { 'compose.yaml': CURRENT, [NEXT]: 'left over\n' }, hooks: ['pre-switch'] });
      const before = [...host.files];

      const { record, names } = await runSwitch(host, { template: { exitCode: 128 } });

      expect(record).toMatchObject({ status: 'failed', summary: `2 gaps to close before orders can be switched to ${TAG}, so nothing was started`, images: [] });
      expect(namesIn(record)).toEqual(['unfinished-deploy gap', 'compose-template gap']);
      expect([...names].sort()).toEqual([...READS, 'list'].sort());
      expect([...host.files]).toEqual(before);
      expect(healthySlots(host.containers())).toEqual(['a']);
    });

    it.each<[string, Case]>([
      ['is not in this clone', { tagHere: { exitCode: 1 } }],
      ['holds no template', { template: { exitCode: 128 } }],
      ['holds a template that cannot be filled in', { template: { stdout: TEMPLATE.replace('name: ${APP_ID}-${APP_SLOT}', 'name: orders') } }],
    ])('does not run hooks/pre-switch when the tag %s', async (_, change) => {
      const host = runningHost({ hooks: ['pre-switch'] });

      const { record, names } = await runSwitch(host, change);

      expect(namesIn(record)).toEqual(['compose-template gap']);
      expect(record.findings[0]?.fix).toEqual(expect.any(String));
      expect(names).not.toContain('preSwitchHook');
      expect(host.files.has(LOG)).toBe(false);
    });

    it.each([
      ['answers with 255', NO_CONNECTION],
      ['does not answer in time', { exitCode: 124 }],
    ])('fails with the reason when the host %s', async (_, answer) => {
      const host = runningHost();
      host.fail({ step: 'list', answer });
      host.fail({ step: 'ps', answer });

      const { record } = await runSwitch(host);

      expect(record.status).toBe('failed');
      expect(namesIn(record)).toEqual(['app-folder gap', 'containers gap']);
      expect(host.files.has(LOG)).toBe(false);
    });
  });

  describe('switchVersion, reading the template', () => {
    const readsOf = (calls: readonly Command[]) => calls.filter(({ program }) => program === 'git');

    it('runs both git commands in the clone it was given, and in no folder of their own over ssh', async () => {
      const { calls } = await runSwitch(runningHost());

      expect(readsOf(calls).map(({ args, cwd }) => [cwd, ...args])).toEqual([
        [CLONE?.folder, 'rev-parse', '--verify', '--quiet', `refs/tags/${TAG}`],
        [CLONE?.folder, 'show', `refs/tags/${TAG}:./deploy/compose.yaml`],
      ]);
    });

    if (onHost) {
      it('runs no git without a clone, and names the reason there is none', async () => {
        const host = runningHost({ hooks: ['pre-switch'] });
        const reason = 'the tag could not be fetched';

        const { record, names, calls } = await runSwitch(host, { source: { onHost: { reason } } });

        expect(readsOf(calls)).toEqual([]);
        expect(namesIn(record)).toEqual(['compose-template gap']);
        expect(record.findings[0]?.detail).toContain(reason);
        expect(names).not.toContain('preSwitchHook');
        expect(host.files.has(LOG)).toBe(false);
      });
    }
  });

  describe('switchVersion, when a phase fails', () => {
    it('stops at a failed stage phase and logs it', async () => {
      const host = runningHost({ hooks: ['pre-switch'] });
      host.fail({ step: 'preSwitchHook', answer: FAILS });

      const { record, names } = await runSwitch(host);

      expect(record).toMatchObject({ status: 'failed', images: [IMAGE] });
      expect(record.summary).toContain(`orders could not be switched to ${TAG}: hooks/pre-switch failed`);
      expect(namesIn(record)).toEqual(['stage gap']);
      expect(names.slice(names.indexOf('preSwitchHook'))).toEqual(['preSwitchHook', ...saving(LOG)]);
      expect(logOf(host)).toEqual({ deploy: DEPLOY, app: 'orders', tag: TAG, slot: 'b', actor: 'casey', instances: [SERVE, MCP], phases: record.findings });
    });

    it('clears the new slot after a failed verify phase, and names the instance that failed', async () => {
      const host = runningHost();
      host.behave('serve', { unhealthyAfter: 5 });

      const { record, names } = await runSwitch(host);

      expect(record).toMatchObject({ status: 'failed', images: [IMAGE] });
      expect(record.summary).toBe(`orders could not be switched to ${TAG}: ${SERVE} did not get healthy within 12 polls`);
      expect(namesIn(record)).toEqual(['stage ok', 'verify gap', 'discard ok']);
      expect(names.slice(names.indexOf('docker logs'))).toEqual([
        'docker logs',
        ...saving(`deploy-logs/${DEPLOY}-${MCP}.log`),
        'docker logs',
        ...saving(`deploy-logs/${DEPLOY}-${SERVE}.log`),
        'docker rm',
        `rm ${NEXT}`,
        ...saving(LOG),
      ]);
      expect(names).not.toContain('docker stop');
      expect(host.files.get('compose.yaml')).toBe(CURRENT);
      expect(host.files.has(NEXT)).toBe(false);
      expect(freshOf(host)).toEqual([]);
      expect(healthySlots(host.containers())).toEqual(['a']);
    });

    it('logs the phases of a failed verify, without the clearing, which is none', async () => {
      const host = runningHost();
      host.behave('mcp', { staysStarting: true });

      const { record } = await runSwitch(host);

      expect(logOf(host)['phases']).toEqual(record.findings.slice(0, 2));
      expect(logOf(host)).toMatchObject({ phases: [{ name: 'stage' }, { name: 'verify', status: 'gap' }] });
    });

    it('names both instances when both failed', async () => {
      const host = runningHost();
      host.behave('serve', { exitsEvery: 2 });
      host.behave('mcp', { exitsEvery: 2 });

      const { record } = await runSwitch(host);

      for (const instance of [SERVE, MCP]) expect(record.summary).toContain(instance);
    });

    it('gives the reason of a verify phase that names no instance', async () => {
      const host = runningHost();
      const wait = async () => {
        throw new Error(SECRET);
      };

      const { record } = await runSwitch(host, { context: { wait } });

      expect(namesIn(record)).toEqual(['stage ok', 'verify gap', 'discard ok']);
      expect(record.summary).toContain('unexpected error');
      expect(freshOf(host)).toEqual([]);
    });

    it('says so in the summary when the new slot could not be cleared', async () => {
      const host = runningHost();
      host.behave('serve', { unhealthyAfter: 5 });
      host.fail({ step: 'rm', answer: FAILS });

      const { record } = await runSwitch(host);

      expect(namesIn(record)).toEqual(['stage ok', 'verify gap', 'discard gap']);
      expect(record.summary).toContain(SERVE);
      expect(record.summary).toContain('some of the new version may be left on the host');
      expect(host.files.has(NEXT)).toBe(true);
    });

    it('stops nothing after a failed cut-over', async () => {
      const host = runningHost();
      host.fail({ step: 'rename', answer: FAILS });

      const { record, names } = await runSwitch(host);

      expect(namesIn(record)).toEqual(['stage ok', 'verify ok', 'cut-over gap']);
      expect(record.summary).toContain('both slots still run');
      expect(names).not.toContain('docker stop');
      expect(names).not.toContain('docker rm');
      expect(logOf(host)['phases']).toEqual(record.findings);
      expect(healthySlots(host.containers())).toEqual(['a', 'b']);
    });

    it('says that the new version serves after a failed drain', async () => {
      const host = runningHost();
      host.fail({ step: 'stop', answer: FAILS });

      const { record } = await runSwitch(host);

      expect(namesIn(record)).toEqual(['stage ok', 'verify ok', 'cut-over ok', 'drain gap']);
      expect(record).toMatchObject({ status: 'failed', images: [IMAGE] });
      expect(record.summary).toMatch(/^orders was switched to v1\.5\.0, but not to the end: the new version serves from slot b/);
      expect(logOf(host)['phases']).toEqual(record.findings);
    });
  });

  describe('switchVersion, when the log cannot be written', () => {
    it('stays done, with a warning', async () => {
      const host = runningHost();
      host.fail({ step: 'upload', name: LOG, answer: FAILS });

      const { record } = await runSwitch(host);

      expect(record).toMatchObject({ status: 'done', summary: `orders ${TAG} serves from slot b, but 1 warning` });
      expect(namesIn(record)).toEqual(['stage ok', 'verify ok', 'cut-over ok', 'drain ok', 'deploy-log warning']);
    });

    it('keeps the reason of a phase that failed', async () => {
      const host = runningHost();
      host.fail({ step: 'pull', answer: FAILS });
      host.fail({ step: 'upload', name: LOG, answer: FAILS });

      const { record } = await runSwitch(host);

      expect(namesIn(record)).toEqual(['stage gap', 'deploy-log warning']);
      expect(record.summary).toContain('could not be pulled');
    });
  });

  describe('switchVersion, when something throws', () => {
    it('answers with a failed record that quotes no error, and no log, before the stage phase', async () => {
      const host = runningHost();

      const { record } = await runSwitch(host, {
        onSend: (command) => {
          if (nameOf(command) === 'docker ps') throw new Error(SECRET);
        },
      });

      expect(record).toMatchObject({ status: 'failed', summary: `orders could not be switched to ${TAG}: the step ended in an unexpected error`, images: [] });
      expect(namesIn(record)).toEqual(['switch gap']);
      // There is no check to run on the host itself: a deploy opens with one.
      expect(record.findings[0]?.fix).toContain(onHost
        ? 'start the deploy again'
        : `run "service-deploy check ${TAG}"`);
      if (onHost) expect(record.findings[0]?.fix).not.toContain('service-deploy check');
      expect(host.files.has(LOG)).toBe(false);
      expect(healthySlots(host.containers())).toEqual(['a']);
    });

    it('still writes the log once the stage phase has begun', async () => {
      const host = runningHost();
      const random = () => {
        throw new Error(SECRET);
      };

      const { record } = await runSwitch(host, { context: { random } });

      expect(record).toMatchObject({ status: 'failed', images: [IMAGE] });
      expect(namesIn(record)).toEqual(['switch gap']);
      expect(logOf(host)).toEqual({ deploy: DEPLOY, app: 'orders', tag: TAG, slot: null, actor: 'casey', instances: [], phases: [] });
    });
  });
});

describe('the context of a step', () => {
  it('needs an ID, an actor and a wait, and no random source', () => {
    const wait = async () => undefined;
    const whole: StepContext = { id: DEPLOY, actor: 'casey', wait };
    // @ts-expect-error -- who deploys has to be named, if only as unknown
    const noActor: StepContext = { id: DEPLOY, wait };
    // @ts-expect-error -- a step that waits by itself would make a test sleep
    const noWait: StepContext = { id: DEPLOY, actor: 'casey' };

    expect([whole, noActor, noWait]).toHaveLength(3);
  });
});
