import type { FakeHost, FakeHostOptions, SeedContainer } from '../../tests/fake-host.js';
import type { Slot } from '../host-file.js';
import type { Command, CommandResult, Runner } from '../runner.js';
import type { Hook } from './folder.js';

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, healthySlots } from '../../tests/fake-host.js';
import { fillTemplate, readHeader } from '../host-file.js';

import { stage, START_TIMEOUT_MS, startSlot } from './stage.js';

const NEXT = 'compose.next.yaml';
const DEPLOY = 'orders-20261116-143552';
const OLD_DEPLOY = 'orders-20261115-090000';
const SECRET = 'fake-token-abcd';
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');
const CURRENT = `# service-deploy app=orders tag=v1.4.0 slot=a deploy=${OLD_DEPLOY}\nname: orders-a\n`;

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` } as const;
const TIMED_OUT = { exitCode: 124, stderr: `${SECRET}\nssh: stopped after 180000 ms without an end\n` } as const;

/** What a test can change of a call; the rest is a second deploy, from slot a into slot b. */
interface Case {
  readonly slot?: Slot;
  readonly hooks?: readonly Hook[];
  readonly template?: string;
  /** Stands between the phase and the host. */
  readonly run?: (host: FakeHost) => Runner;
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

function pair(slot: Slot): readonly SeedContainer[] {
  return ['serve', 'mcp'].map((role) => ({ role, slot, deploy: OLD_DEPLOY }));
}

describe.each(MODES)('the stage phase %s', (_mode, sshHost) => {
  const INPUT = {
    tag: 'v1.5.0',
    appId: 'orders',
    repoUrl: 'https://git.example.com/acme/orders-app.git',
    sshHost,
    registry: 'registry.example.com:5000',
    root: '/srv/apps',
    proxyNetwork: 'proxy-net',
  } as const;
  const onHost = sshHost === undefined;
  const makeHost = (options: FakeHostOptions = {}) => createFakeHost({ ...options, onHost });

  /** A host with the old version running in slot a. */
  function runningHost(options: FakeHostOptions = {}): FakeHost {
    return makeHost({ files: { 'compose.yaml': CURRENT }, containers: pair('a'), ...options });
  }

  const namesOf = (commands: readonly Command[]) => commands.map(workOf);

  function freshOf(host: FakeHost) {
    return host.containers().filter(({ deploy }) => deploy === DEPLOY);
  }

  /** Runs the phase, and checks what holds however it ends. */
  async function runStage(host: FakeHost, { slot = 'a', hooks = [], template = TEMPLATE, run }: Case = {}) {
    const old = host.containers();
    const kept = [...host.files].filter(([name]) => name !== NEXT);
    const first = !host.files.has('compose.yaml');

    const result = await stage(run?.(host) ?? host.run, {
      input: INPUT,
      template,
      deploy: DEPLOY,
      folder: {
        slot: first
          ? undefined
          : slot,
        hooks,
      },
      random: () => 0,
    });

    expect(host.unscripted).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
    expect([...host.files].filter(([name]) => name !== NEXT)).toEqual(kept);

    // The old containers run on at every command, and none names one of them.
    for (const { running } of host.moments) expect(running).toEqual(expect.arrayContaining([...old]));
    expect(host.containers()).toEqual(expect.arrayContaining([...old]));
    const sent = JSON.stringify(host.calls);
    for (const { id } of old) expect(sent).not.toContain(id);

    expect(result.finding.name).toBe('stage');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp|package\.json/i);
    return result;
  }

  /** Runs what `at` names on the host, and then answers with `answer`, as a command does that is cut off late. */
  function answeringLate(at: string, answer: Partial<CommandResult>) {
    return (host: FakeHost): Runner => async (command, options) => {
      const result = await host.run(command, options);
      return workOf(command) === at
        ? { ...result, ...answer }
        : result;
    };
  }

  describe('stage, when everything answers', () => {
    it('uploads the file, pulls and starts the slot, in this order', async () => {
      const host = runningHost();

      const result = await runStage(host);

      expect(result).toEqual({ ok: true, slot: 'b', suffix: 'aaaaaa', finding: { name: 'stage', status: 'ok', detail: expect.any(String) } });
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, 'pull', 'up']);
      expect(freshOf(host).map(({ role, slot, instance, state }) => ({ role, slot, instance, state }))).toEqual([
        { role: 'serve', slot: 'b', instance: 'orders-serve-aaaaaa', state: 'running' },
        { role: 'mcp', slot: 'b', instance: 'orders-mcp-aaaaaa', state: 'running' },
      ]);
    });

    it('runs both hooks when the folder has them, and up in place of neither', async () => {
      const host = runningHost({ hooks: ['pre-switch', 'start'] });

      expect(await runStage(host, { hooks: ['pre-switch', 'start'] })).toMatchObject({ ok: true, finding: { status: 'ok' } });
      expect(namesOf(host.calls)).toEqual(['preSwitchHook', `put ${NEXT}`, 'pull', 'startHook']);
      expect(freshOf(host)).toHaveLength(2);
    });

    it('streams the hook and the pull, which have no limit, and gives the start 3 minutes', async () => {
      const host = runningHost({ hooks: ['pre-switch'] });

      await runStage(host, { hooks: ['pre-switch'] });

      expect(namesOf(host.streamed)).toEqual(['preSwitchHook', 'pull']);
      expect(host.streamed.map(({ timeoutMs }) => timeoutMs)).toEqual([undefined, undefined]);
      expect(START_TIMEOUT_MS).toBe(180_000);
      expect(host.calls.at(-1)?.timeoutMs).toBe(START_TIMEOUT_MS);
    });

    it('gives hooks/start the same 3 minutes', async () => {
      const host = runningHost({ hooks: ['start'] });
      await runStage(host, { hooks: ['start'] });
      expect(host.calls.at(-1)?.timeoutMs).toBe(START_TIMEOUT_MS);
    });

    it.each([
      ['a', 'b'],
      ['b', 'a'],
    ] as const)('fills the template for the other slot when %s runs', async (slot, other) => {
      const host = runningHost({ containers: pair(slot) });

      expect(await runStage(host, { slot })).toMatchObject({ ok: true, slot: other });

      const values = { app: 'orders', tag: 'v1.5.0', slot: other, deploy: DEPLOY };
      expect(readHeader(host.files.get(NEXT) ?? '')).toEqual(values);
      expect(fillTemplate(TEMPLATE, { ...values, suffix: 'aaaaaa', repo: 'acme/orders-app' })).toEqual({ ok: true, text: host.files.get(NEXT) });
      expect(new Set(freshOf(host).map((each) => each.slot))).toEqual(new Set([other]));
    });

    it('uses slot a on a first deploy', async () => {
      const host = makeHost();

      expect(await runStage(host)).toMatchObject({ ok: true, slot: 'a' });
      expect(freshOf(host).map(({ slot }) => slot)).toEqual(['a', 'a']);
    });

    it('makes an instance suffix of its own without a random source', async () => {
      const host = runningHost();
      const { suffix } = await stage(host.run, { input: INPUT, template: TEMPLATE, deploy: DEPLOY, folder: { slot: 'a', hooks: [] } });

      expect(suffix).toMatch(/^[a-z0-9]{6}$/);
      expect(freshOf(host).map(({ instance }) => instance)).toEqual([`orders-serve-${suffix}`, `orders-mcp-${suffix}`]);
    });

    it('uploads from a folder of its own, which only this user can open', async () => {
      const host = runningHost();
      const seen: string[][] = [];
      const run: Runner = (command, options) => {
        const folders = readdirSync(scratch);
        if (workOf(command) === `put ${NEXT}`) expect(statSync(join(scratch, folders[0] ?? '')).mode & 0o777).toBe(0o700);
        seen.push(folders);
        return host.run(command, options);
      };

      await runStage(host, { run: () => run });

      // It is there for the upload and gone at the pull and the start.
      expect(seen.map(({ length }) => length)).toEqual([1, 0, 0]);
    });

    it('leaves a whole healthy slot running at every command', async () => {
      const host = runningHost({ hooks: ['pre-switch'] });
      await runStage(host, { hooks: ['pre-switch'] });

      expect(host.moments).toHaveLength(4);
      for (const { running } of host.moments) expect(healthySlots(running)).toEqual(['a']);
    });
  });

  describe('stage, when hooks/pre-switch fails', () => {
    it.each<[string, Partial<CommandResult>, RegExp]>([
      ['ends with an error', FAILS, /exit code 1\b/],
      ['cannot be run', { exitCode: 126, stderr: `${SECRET}: Permission denied\n` }, /exit code 126\b/],
      ['gives up on a limit of its own', { exitCode: 124 }, /exit code 124\b/],
      ['ends with 255', NO_CONNECTION, onHost
        ? /failed: it ended with exit code 255;/
        : /ssh connection to the host failed/],
    ])('stops with nothing written when it %s', async (_, answer, reason) => {
      const host = runningHost({ hooks: ['pre-switch'] });
      host.fail({ step: 'preSwitchHook', answer });

      const { ok, finding } = await runStage(host, { hooks: ['pre-switch'] });

      expect(ok).toBe(false);
      expect(finding).toEqual({ name: 'stage', status: 'gap', detail: expect.stringMatching(reason), fix: expect.stringContaining('hooks/pre-switch') });
      expect(namesOf(host.calls)).toEqual(['preSwitchHook']);
      expect(host.files.has(NEXT)).toBe(false);
      expect(freshOf(host)).toEqual([]);
    });
  });

  describe('stage, when the file cannot be put in place', () => {
    it('writes nothing for a template that cannot be filled, and gives its problem', async () => {
      const host = runningHost();
      const template = TEMPLATE.replace('name: ${APP_ID}-${APP_SLOT}', 'name: orders');

      const { ok, finding } = await runStage(host, { template });

      expect(ok).toBe(false);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('"name"'), fix: expect.stringContaining('deploy/compose.yaml') });
      expect(host.calls).toEqual([]);
    });

    it('removes what a failed upload left, and starts nothing', async () => {
      const host = runningHost();

      const { ok, finding } = await runStage(host, { run: answeringLate(`put ${NEXT}`, FAILS) });

      expect(ok).toBe(false);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('was removed again') });
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, `rm ${NEXT}`]);
      expect(host.files.has(NEXT)).toBe(false);
      expect(freshOf(host)).toEqual([]);
    });

    it('says that the file may be there when the removal fails too', async () => {
      const host = runningHost();
      host.fail({ step: 'upload', answer: NO_CONNECTION });
      host.fail({ step: 'remove', answer: NO_CONNECTION });

      const { ok, finding } = await runStage(host);

      expect(ok).toBe(false);
      expect(finding.detail).toMatch(onHost
        ? /could not be uploaded: it ended with exit code 255;.*not known/
        : /ssh connection to the host failed.*not known/);
      expect(finding.fix).toContain(`remove ${FAKE_FOLDER}/${NEXT}`);
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, `rm ${NEXT}`]);
    });

    it.each([
      ['a temporary folder that is missing', () => join(scratch, 'no-such-folder')],
      // On the host the path is an argument, which can hold any character.
      ...(onHost
        ? []
        : [['a temporary folder that sftp cannot name', () => mkdtempSync(join(scratch, 'line\nbreak-'))] as const]),
    ] as const)('sends nothing with %s', async (_, folder) => {
      const host = runningHost();
      const local = folder();
      process.env['TMPDIR'] = local;

      const result = await stage(host.run, { input: INPUT, template: TEMPLATE, deploy: DEPLOY, folder: { slot: 'a', hooks: [] } });

      expect(result).toMatchObject({ ok: false, finding: { name: 'stage', status: 'gap', detail: expect.stringContaining('this machine') } });
      expect(JSON.stringify(result)).not.toContain(scratch);
      if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp/i);
      expect(host.calls).toEqual([]);
      rmSync(local, { recursive: true, force: true });
      expect(readdirSync(scratch)).toEqual([]);
    });

    it(`leaves no local folder behind in a place that sftp cannot name, and ${onHost
      ? 'uploads from it'
      : 'fails'}`, async () => {
      const local = mkdtempSync(join(scratch, 'line\nbreak-'));
      process.env['TMPDIR'] = local;

      const { ok } = await stage(runningHost().run, { input: INPUT, template: TEMPLATE, deploy: DEPLOY, folder: { slot: 'a', hooks: [] } });

      expect(ok).toBe(onHost);
      expect(readdirSync(local)).toEqual([]);
    });
  });

  describe('stage, when the pull fails', () => {
    it.each([
      ['an error', FAILS],
      ['an exit code of 255', NO_CONNECTION],
    ])('removes the file and starts nothing after %s', async (_, answer) => {
      const host = runningHost({ hooks: ['start'] });
      host.fail({ step: 'pull', answer });

      const { ok, finding } = await runStage(host, { hooks: ['start'] });

      expect(ok).toBe(false);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('was removed again'), fix: expect.stringContaining('registry.example.com:5000/open-tomato/orders:v1.5.0') });
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, 'pull', `rm ${NEXT}`]);
      expect(host.files.has(NEXT)).toBe(false);
      expect(freshOf(host)).toEqual([]);
    });
  });

  describe('stage, when the start command fails', () => {
    it.each([
      ['up', []],
      ['startHook', ['start']],
    ] as const)('goes on with a warning when %s fails on a serve that is not healthy yet', async (command, hooks) => {
      const host = runningHost({ hooks, upNeedsHealthyServe: true });
      host.behave('serve', { staysStarting: true });

      const result = await runStage(host, { hooks });

      expect(result).toMatchObject({ ok: true, slot: 'b', suffix: 'aaaaaa', finding: { status: 'warning', detail: expect.stringContaining('exit code 1'), fix: expect.any(String) } });
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, 'pull', command, 'docker ps']);
      expect(host.calls.at(-1)?.args).toContain(`label=open-tomato.deploy=${DEPLOY}`);
      expect(host.files.has(NEXT)).toBe(true);
      expect(freshOf(host).map(({ state }) => state)).toEqual(['running', 'created']);
    });

    it('goes on with a warning when the time runs out and a container is there', async () => {
      const host = runningHost();

      const { ok, finding } = await runStage(host, { run: answeringLate('up', TIMED_OUT) });

      expect(ok).toBe(true);
      expect(finding).toMatchObject({ status: 'warning', detail: expect.stringContaining('within 180 seconds') });
      expect(host.files.has(NEXT)).toBe(true);
      expect(freshOf(host)).toHaveLength(2);
    });

    it('goes on when a container is there whose labels cannot be read', async () => {
      const host = runningHost();
      host.fail({ step: 'up', answer: FAILS });
      host.fail({ step: 'ps', answer: { exitCode: 0, stdout: `${'c3'.repeat(32)}|running|orders||||${DEPLOY}\n` } });

      expect(await runStage(host)).toMatchObject({ ok: true, finding: { status: 'warning' } });
      expect(host.files.has(NEXT)).toBe(true);
    });

    it.each([
      ['fails', FAILS, 'exit code 1'],
      ['runs out of time', TIMED_OUT, 'within 180 seconds'],
      ['ends with 255', NO_CONNECTION, onHost
        ? 'it ended with exit code 255'
        : 'the ssh connection to the host failed'],
    ])('fails and removes the file when it %s and left no container', async (_, answer, reason) => {
      const host = runningHost();
      host.fail({ step: 'up', answer });

      const { ok, finding } = await runStage(host);

      expect(ok).toBe(false);
      expect(finding.status).toBe('gap');
      expect(finding.detail).toContain(reason);
      expect(finding.detail).toContain('no container of this deploy');
      expect(finding.fix).toContain(`label=open-tomato.deploy=${DEPLOY}`);
      expect(namesOf(host.calls)).toEqual([`put ${NEXT}`, 'pull', 'up', 'docker ps', `rm ${NEXT}`]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('does not take a stopped container of an earlier deploy in the slot for one of its own', async () => {
      const host = runningHost({ containers: [...pair('a'), { role: 'serve', slot: 'b', deploy: OLD_DEPLOY, state: 'exited' }] });
      host.fail({ step: 'up', answer: FAILS });

      const { ok } = await stage(host.run, { input: INPUT, template: TEMPLATE, deploy: DEPLOY, folder: { slot: 'a', hooks: [] } });

      expect(ok).toBe(false);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('fails and removes the file when the containers cannot be listed, and says that they are not known', async () => {
      const host = runningHost();
      host.fail({ step: 'up', answer: NO_CONNECTION });
      host.fail({ step: 'ps', answer: NO_CONNECTION });

      const { ok, finding } = await runStage(host);

      expect(ok).toBe(false);
      expect(finding.detail).toMatch(/whether .* container .* not known/);
      expect(finding.fix).toContain(`label=open-tomato.deploy=${DEPLOY}`);
      expect(host.files.has(NEXT)).toBe(false);
    });
  });

  describe('stage, when a command throws', () => {
    it.each(['preSwitchHook', `put ${NEXT}`, 'pull', 'up'])('answers with a gap that quotes nothing, at %s', async (at) => {
      const host = runningHost({ hooks: ['pre-switch'] });
      const run = (): Runner => (command, options) => workOf(command) === at
        ? Promise.reject(new Error(SECRET))
        : host.run(command, options);

      const { ok, finding } = await runStage(host, { hooks: ['pre-switch'], run });

      expect(ok).toBe(false);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining('unexpected error'), fix: expect.stringContaining(NEXT) });
    });
  });

  describe('startSlot', () => {
    it.each([
      ['up', []],
      ['up', ['pre-switch']],
      ['startHook', ['pre-switch', 'start']],
    ] as const)('runs %s in a folder with the hooks %j, and gives the reply', async (command, hooks) => {
      const host = runningHost({ hooks: ['pre-switch', 'start'] });
      host.fail({ step: command, answer: FAILS });

      const { result } = await startSlot(host.run, INPUT, hooks);

      expect(result).toMatchObject(FAILS);
      expect(namesOf(host.calls)).toEqual([command]);
      expect(host.streamed).toEqual([]);
    });
  });
});
