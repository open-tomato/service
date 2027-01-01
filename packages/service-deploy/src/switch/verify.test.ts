import type { FakeHost, FakeHostOptions, SeedContainer } from '../../tests/fake-host.js';
import type { Command, CommandResult, Runner } from '../runner.js';
import type { Hook } from './folder.js';
import type { VerifyOptions } from './verify.js';

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, LOG_SECRET } from '../../tests/fake-host.js';
import { hostDockerCommand } from '../host-commands.js';
import { fillTemplate } from '../host-file.js';

import { startSlot } from './stage.js';
import { MAX_POLLS, MAX_RESTARTS, POLL_INTERVAL_MS, verify } from './verify.js';

const DEPLOY = 'orders-20261116-143552';
const OLD_DEPLOY = 'orders-20261115-090000';
const SECRET = 'fake-token-abcd';
const SERVE = 'orders-serve-aaaaaa';
const MCP = 'orders-mcp-aaaaaa';
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');

const OLD: readonly SeedContainer[] = ['serve', 'mcp'].map((role) => ({ role, slot: 'a', deploy: OLD_DEPLOY }));
/** A host's override that runs two containers of serve. */
const SCALED = { 'compose.override.yaml': 'services:\n  serve:\n    scale: 2\n' } as const;

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: exited with exit status 255 ${SECRET}\n` } as const;
const UNUSABLE = { exitCode: 0, stdout: `${SECRET}|running|orders|serve|b||\n` } as const;

/** What the phase does in one poll that the host answers. */
const POLL = ['wait', 'ps', 'inspect'];
/** More waits than any case needs, so a phase that never ends fails its test instead of holding up the run. */
const MAX_WAITS = 200;

function polls(count: number): readonly string[] {
  return Array.from({ length: count }, () => POLL).flat();
}

/** How the host fails to answer, with what the finding's detail and its fix say then. */
type Unanswered = [string, Partial<CommandResult>, RegExp, RegExp];

describe.each(MODES)('the verify phase %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;

  /** A host with the old version in slot a and the file of the new one, for slot b. */
  function hostWith({ containers = [], template = TEMPLATE, ...options }: FakeHostOptions & { readonly template?: string } = {}): FakeHost {
    const filled = fillTemplate(template, { app: 'orders', tag: 'v1.5.0', slot: 'b', deploy: DEPLOY, suffix: 'aaaaaa', repo: 'acme/orders-app' });
    if (!filled.ok) throw new Error(filled.problem.detail);
    return createFakeHost({
      ...options,
      onHost,
      files: { 'compose.next.yaml': filled.text, ...options.files },
      containers: [...OLD, ...containers],
    });
  }

  interface Case {
    readonly hooks?: readonly Hook[];
    /** Runs after each wait, with how many there have been. */
    readonly onWait?: (count: number) => unknown;
  }

  /** Runs the phase, and checks what holds however it ends. */
  async function runVerify(host: FakeHost, { hooks = [], onWait }: Case = {}) {
    const old = host.containers().filter(({ deploy }) => deploy === OLD_DEPLOY);
    const files = [...host.files];
    const begun = host.moments.length;
    const journal: string[] = [];
    const sent: Command[] = [];

    const run: Runner = (command, options) => {
      // Neither a log nor an output of the host's own hook is printed.
      expect(options?.stream ?? false).toBe(false);
      // One word for each command, as for a wait.
      journal.push(workOf(command).replace(/^docker /, ''));
      sent.push(command);
      return host.run(command, options);
    };
    const wait = async (ms: number) => {
      expect(ms).toBe(5000);
      journal.push('wait');
      // The phase turns the throw into a gap, so the test's own expectations fail.
      if (journal.filter((each) => each === 'wait').length > MAX_WAITS) throw new Error(`more than ${MAX_WAITS} waits`);
      await host.wait(ms);
      await onWait?.(journal.filter((each) => each === 'wait').length);
    };

    const result = await verify(run, { input: INPUT, deploy: DEPLOY, suffix: 'aaaaaa', hooks, wait });

    expect(host.unscripted).toEqual([]);
    expect([...host.files]).toEqual(files);
    for (const { running } of host.moments.slice(begun)) expect(running).toEqual(expect.arrayContaining(old));
    for (const { id } of old) expect(JSON.stringify(sent)).not.toContain(id);

    expect(result.finding.name).toBe('verify');
    expect(result.ok).toBe(result.finding.status !== 'gap');
    for (const { instance } of result.failed) expect(result.finding.detail).toContain(instance);
    for (const secret of [SECRET, LOG_SECRET]) expect(JSON.stringify(result)).not.toContain(secret);
    if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp|package\.json/i);
    return { ...result, journal, removed: sent.filter(({ args }) => args[0] === 'rm').map(({ args }) => args.slice(2)) };
  }

  /** Starts the slot, as the stage phase leaves it. */
  async function start(host: FakeHost, hooks: readonly Hook[] = []): Promise<FakeHost> {
    await startSlot(host.run, INPUT, hooks);
    return host;
  }

  function idsOf(host: FakeHost, role: string): readonly string[] {
    return host.containers().filter((each) => each.role === role && each.deploy !== OLD_DEPLOY)
      .map(({ id }) => id);
  }

  function idOf(host: FakeHost, role: string): string {
    return idsOf(host, role)[0] ?? '';
  }

  function removeFrom(host: FakeHost, role: string) {
    return host.run(hostDockerCommand(sshHost, ['rm', '--force', idOf(host, role)]));
  }

  /** Containers of this deploy that stay as they are. */
  function fixed(serve: Partial<SeedContainer>, mcp: Partial<SeedContainer> = {}): FakeHost {
    return hostWith({
      containers: [
        { role: 'serve', slot: 'b', deploy: DEPLOY, ...serve },
        { role: 'mcp', slot: 'b', deploy: DEPLOY, ...mcp },
      ],
    });
  }

  describe('verify, when the containers get healthy', () => {
    it('polls every 5 seconds, up to 12 times, and allows fewer than 3 restarts', () => {
      expect([POLL_INTERVAL_MS, MAX_POLLS, MAX_RESTARTS]).toEqual([5000, 12, 3]);
    });

    it('waits before the first poll, and passes at it', async () => {
      const { journal, ...result } = await runVerify(await start(hostWith()));

      expect(result).toMatchObject({ ok: true, failed: [], finding: { status: 'ok', detail: expect.stringContaining(SERVE) } });
      expect(journal).toEqual(POLL);
    });

    it.each([
      ['serve', 'mcp', 30, 6],
      ['mcp', 'serve', 30, 6],
      ['serve', 'mcp', 60, 12],
    ])('waits for %s when %s is healthy already, for %i seconds', async (late, _early, healthyAfter, count) => {
      const host = hostWith();
      host.behave(late, { healthyAfter });

      const { ok, journal } = await runVerify(await start(host));

      expect(ok).toBe(true);
      expect(journal).toEqual(polls(count));
    });

    it('asks only for the containers of this deploy', async () => {
      const host = await start(hostWith());
      await runVerify(host);
      expect(host.calls.at(-2)?.args).toContain(`label=open-tomato.deploy=${DEPLOY}`);
    });

    it('waits for containers that a hooks/start, which does not wait, starts later', async () => {
      const host = hostWith({ hooks: ['start'] });

      const { ok, journal } = await runVerify(host, { onWait: (count) => count === 4 && start(host) });

      expect(ok).toBe(true);
      // Without a container there is none to inspect.
      expect(journal).toEqual([...Array.from({ length: 3 }, () => ['wait', 'ps']).flat(), ...polls(2)]);
    });

    it('passes at the first healthy poll, whatever the restart count is by then', async () => {
      const { ok, journal } = await runVerify(fixed({ restarts: 3 }, { restarts: 4 }));

      expect(ok).toBe(true);
      expect(journal).toEqual(POLL);
    });
  });

  describe('verify, when a container keeps ending', () => {
    it.each([
      ['up', []],
      ['startHook', ['pre-switch', 'start']],
    ] as const)('removes it by ID after 3 restarts and starts it again with %s', async (command, hooks) => {
      const host = hostWith({ hooks });
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 });
      await start(host, hooks);
      const [serve, mcp] = [idOf(host, 'serve'), idOf(host, 'mcp')];

      const { ok, failed, finding, journal, removed } = await runVerify(host, { hooks });

      expect(ok).toBe(true);
      expect(failed).toEqual([]);
      expect(finding).toMatchObject({ status: 'warning', detail: expect.stringContaining(`only after ${SERVE} had`), fix: expect.any(String) });
      expect(journal).toEqual([...polls(3), 'rm', command, ...POLL]);
      expect(removed).toEqual([[serve]]);
      expect(idOf(host, 'mcp')).toBe(mcp);
    });

    it('gives it a fresh round of 12 polls, also after the last one', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 20 }, { healthyAfter: 60 });

      const { ok, journal } = await runVerify(await start(host));

      expect(ok).toBe(true);
      expect(journal).toEqual([...polls(12), 'rm', 'up', ...polls(12)]);
    });

    it('fails when the fresh round ends', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 61 });

      const { failed, journal } = await runVerify(await start(host));

      expect(failed).toEqual([{ instance: SERVE, why: expect.stringContaining('12 polls'), state: 'running', health: 'starting', restarts: 0 }]);
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(12)]);
    });

    it('fails at once with 3 restarts after that', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 });

      const { ok, failed, finding, journal } = await runVerify(await start(host));

      expect(ok).toBe(false);
      expect(failed).toEqual([{ instance: SERVE, why: expect.stringContaining('removed and started again'), state: 'running', health: 'starting', restarts: 3 }]);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringMatching(/state running, health starting, 3 restarts/), fix: expect.stringContaining(`${FAKE_FOLDER}/deploy-logs`) });
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(3)]);
    });

    it('does so once for each container', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 });
      host.behave('mcp', { exitsEvery: 10 }, { healthyAfter: 5 });
      await start(host);
      const [serve, mcp] = [idOf(host, 'serve'), idOf(host, 'mcp')];

      const { ok, finding, journal, removed } = await runVerify(host);

      expect(ok).toBe(true);
      expect(removed).toEqual([[serve], [mcp]]);
      expect(finding.detail).toMatch(new RegExp(`${SERVE}.*${MCP}`));
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(3), 'rm', 'up', ...POLL]);
    });

    it('gives each container of a scaled service its own fresh start', async () => {
      const host = hostWith({ files: SCALED });
      host.behave('serve', { exitsEvery: 5 }, { exitsEvery: 10 }, { healthyAfter: 5 });
      await start(host);
      const serves = idsOf(host, 'serve');

      const { ok, finding, journal, removed } = await runVerify(host);

      expect(ok).toBe(true);
      expect(serves).toHaveLength(2);
      expect(removed).toEqual(serves.map((id) => [id]));
      expect(finding.detail).toBe(`${SERVE} and ${MCP} are healthy, but only after ${SERVE} had ended ${MAX_RESTARTS} times or more and was removed and started again`);
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(3), 'rm', 'up', ...POLL]);
    });

    it('fails a container that a removal made, while another of its service still has its fresh start', async () => {
      const host = hostWith({ files: SCALED });
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 }, { exitsEvery: 5 });

      const { failed, journal } = await runVerify(await start(host));

      expect(failed).toEqual([{ instance: SERVE, why: expect.stringContaining('removed and started again'), state: 'running', health: 'starting', restarts: 3 }]);
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(3)]);
    });

    it('fails a container that is still listed after a removal the host said it did', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 });
      host.fail({ step: 'rm', answer: { exitCode: 0 } });
      await start(host);
      const serve = idOf(host, 'serve');

      const { failed, journal, removed } = await runVerify(host);

      expect(removed).toEqual([[serve]]);
      expect(failed).toEqual([{ instance: SERVE, why: expect.stringContaining('removed and started again'), state: 'running', health: 'starting', restarts: 4 }]);
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...POLL]);
    });

    it('removes both together and starts once when they reach the limit at the same poll', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 });
      host.behave('mcp', { exitsEvery: 5 }, { healthyAfter: 5 });

      const { ok, journal, removed } = await runVerify(await start(host));

      expect(ok).toBe(true);
      expect(removed).toEqual([[expect.any(String), expect.any(String)]]);
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...POLL]);
    });

    it('starts the mcp that waited for the serve that kept ending', async () => {
      const host = hostWith({ upNeedsHealthyServe: true });
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 });

      const { ok } = await runVerify(await start(host));

      expect(ok).toBe(true);
    });

    it('does not take what it saw before the removal for the new container', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 });
      await start(host);

      const { failed } = await runVerify(host, { onWait: (count) => count === 4 && host.fail({ step: 'ps', answer: NO_CONNECTION }) });

      expect(failed).toEqual([SERVE, MCP].map((instance) => ({ instance, why: 'has a state that is not known' })));
    });

    it('leaves another service of the template alone', async () => {
      const host = hostWith({ containers: [{ role: 'worker', slot: 'b', deploy: DEPLOY, restarts: 9, health: 'starting' }] });
      host.behave('serve', { healthyAfter: 10 });

      const { ok, journal } = await runVerify(await start(host));

      expect(ok).toBe(true);
      expect(journal).toEqual(polls(2));
    });

    it('leaves it alone below 3 restarts', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 25 });

      const { failed, journal } = await runVerify(await start(host));

      expect(failed).toMatchObject([{ instance: SERVE, restarts: 2 }]);
      expect(journal).toEqual(polls(12));
    });

    it('removes one that is healthy for now, while the other is not', async () => {
      const host = fixed({ restarts: 3 }, { health: 'starting' });
      const serve = idOf(host, 'serve');
      expect((await runVerify(host)).removed).toEqual([[serve]]);
    });

    it('tries the removal again at the next poll when it fails, and starts nothing before', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 }, { healthyAfter: 5 });
      await start(host);
      host.fail({ step: 'rm', times: 2, answer: NO_CONNECTION });

      const { ok, journal, removed } = await runVerify(host);

      expect(ok).toBe(true);
      expect(journal).toEqual([...polls(3), 'rm', 'wait', 'rm', 'wait', 'rm', 'up', ...POLL]);
      expect(new Set(removed.flat()).size).toBe(1);
    });

    it('fails after the polls when it can never be removed', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 });
      await start(host);
      host.fail({ step: 'rm', answer: FAILS });

      const { failed, journal } = await runVerify(host);

      expect(failed).toEqual([{ instance: SERVE, why: expect.stringContaining('could not be removed'), state: 'running', health: 'starting', restarts: 3 }]);
      expect(journal.filter((each) => each === 'wait')).toHaveLength(12);
      expect(journal).not.toContain('up');
    });

    it('judges the containers when the second start fails, and says that it did', async () => {
      const host = hostWith();
      host.behave('serve', { exitsEvery: 5 });
      await start(host);
      host.fail({ step: 'up', answer: FAILS });

      const { failed, finding, journal } = await runVerify(host);

      expect(failed).toEqual([{ instance: SERVE, why: 'has no container' }]);
      expect(finding.detail).toContain('the start command failed when it was run again');
      // The mcp container is still there to inspect.
      expect(journal).toEqual([...polls(3), 'rm', 'up', ...polls(12)]);
    });
  });

  describe('verify, when a container does not get healthy', () => {
    it.each([
      ['starting', { staysStarting: true }],
      ['unhealthy', { unhealthyAfter: 30 }],
    ] as const)('fails after 12 polls of %s, with no restart and no removal', async (health, behaviour) => {
      const host = hostWith();
      host.behave('mcp', behaviour);

      const { ok, failed, finding, journal } = await runVerify(await start(host));

      expect(ok).toBe(false);
      expect(failed).toEqual([{ instance: MCP, why: expect.any(String), state: 'running', health, restarts: 0 }]);
      expect(finding.detail).toContain(`state running, health ${health}, 0 restarts`);
      expect(finding.detail).not.toContain(SERVE);
      expect(finding.fix).toContain('deploy-logs');
      expect(journal).toEqual(polls(12));
    });

    it('names both, the mcp that was never started too, when serve holds up the start', async () => {
      const host = hostWith({ upNeedsHealthyServe: true });
      host.behave('serve', { unhealthyAfter: 0 });

      const { failed, journal } = await runVerify(await start(host));

      expect(failed).toEqual([
        { instance: SERVE, why: expect.any(String), state: 'running', health: 'unhealthy', restarts: 0 },
        { instance: MCP, why: expect.stringContaining('never started'), state: 'created', health: 'none', restarts: 0 },
      ]);
      expect(journal).toEqual(polls(12));
    });

    it.each(['serve', 'mcp'])('fails after the polls without a container for %s', async (role) => {
      const host = await start(hostWith());
      await removeFrom(host, role);

      const { failed, journal } = await runVerify(host);

      expect(failed).toEqual([{ instance: `orders-${role}-aaaaaa`, why: 'has no container' }]);
      expect(journal).toEqual(polls(12));
    });

    it('does not count the old version when there is no container of this deploy', async () => {
      const { failed, journal } = await runVerify(hostWith());

      expect(failed.map(({ instance }) => instance)).toEqual([SERVE, MCP]);
      expect(journal.filter((each) => each === 'ps')).toHaveLength(12);
    });

    it.each<[string, Partial<SeedContainer>, RegExp]>([
      ['has no health check', { health: 'none' }, /no health check/],
      ['has ended', { state: 'exited' }, /exited/],
      ['is paused', { state: 'paused' }, /paused/],
    ])('fails one that %s', async (_, serve, why) => {
      const { failed } = await runVerify(fixed(serve));
      expect(failed).toMatchObject([{ why: expect.stringMatching(why) }]);
    });
  });

  describe('verify, when the host does not answer', () => {
    it.each<['ps' | 'inspect', Partial<CommandResult>]>([
      ['ps', NO_CONNECTION],
      ['ps', FAILS],
      ['ps', UNUSABLE],
      ['inspect', NO_CONNECTION],
      ['inspect', FAILS],
    ])('counts the poll and goes on when %s fails with %j', async (step, answer) => {
      const host = await start(hostWith());
      host.fail({ step, answer, times: 11 });

      const { ok, journal } = await runVerify(host);

      expect(ok).toBe(true);
      expect(journal.filter((each) => each === 'wait')).toHaveLength(12);
    });

    it.each<Unanswered>([
      ...(onHost
        ? [
          ['ends with 255', NO_CONNECTION, /refused or could not do it/, /docker ps/],
          ['does not answer in time', { exitCode: 124 }, /did not answer in time/, /^run "docker ps .*" on the host, as the user that deploys/],
        ] satisfies Unanswered[]
        : [['cannot be reached', NO_CONNECTION, /ssh connection to the host failed/, /ssh deploy-host/]] satisfies Unanswered[]),
      ['refuses', FAILS, /refused/, /docker ps/],
      ['gives labels no deploy gives', UNUSABLE, /label/, /APP_ID/],
    ])('fails after 12 polls and names both when it %s', async (_, answer, reason, fix) => {
      const host = await start(hostWith());
      host.fail({ step: 'ps', answer });

      const { failed, finding, journal } = await runVerify(host);

      expect(failed).toEqual([SERVE, MCP].map((instance) => ({ instance, why: expect.stringMatching(/not known/) })));
      expect(finding).toMatchObject({ detail: expect.stringMatching(reason), fix: expect.stringMatching(fix) });
      expect(journal.filter((each) => each === 'wait')).toHaveLength(12);
    });

    it('gives the last state it saw, and says that the last poll failed', async () => {
      const host = hostWith();
      host.behave('serve', { staysStarting: true });
      await start(host);

      const { failed, finding } = await runVerify(host, { onWait: (count) => count === 5 && host.fail({ step: 'ps', answer: NO_CONNECTION }) });

      expect(failed).toMatchObject([{ instance: SERVE, state: 'running', health: 'starting', restarts: 0 }]);
      expect(finding.detail).toMatch(onHost
        ? /last poll failed: Docker on the host refused/
        : /last poll failed.*ssh connection/);
    });

    it('says nothing of a failed poll when a later one had an answer', async () => {
      const host = hostWith();
      host.behave('serve', { staysStarting: true });
      await start(host);
      host.fail({ step: 'ps', answer: NO_CONNECTION, times: 3 });

      expect((await runVerify(host)).finding.detail).not.toContain('last poll');
    });
  });

  describe('verify, when the containers carry another app\'s label', () => {
    it('fails with a fix that names APP_ID in the host\'s .env', async () => {
      const host = await start(hostWith({ files: { '.env': 'APP_ID=other\n' } }));

      const { ok, failed, finding, journal } = await runVerify(host);

      expect(ok).toBe(false);
      expect(failed).toEqual(expect.arrayContaining(['other-serve-aaaaaa', 'other-mcp-aaaaaa'].map((instance) => ({
        instance,
        why: expect.stringContaining('open-tomato.app'),
        state: 'running',
        health: 'healthy',
        restarts: 0,
      }))));
      expect(finding.fix).toContain(`APP_ID=orders in ${FAKE_FOLDER}/.env`);
      // Waiting changes no label.
      expect(journal).toEqual(POLL);
    });

    it('fails when only one of them does', async () => {
      const at = TEMPLATE.lastIndexOf('open-tomato.app: ${APP_ID}');
      const template = `${TEMPLATE.slice(0, at)}open-tomato.app: other${TEMPLATE.slice(at + 'open-tomato.app: ${APP_ID}'.length)}`;

      const { failed } = await runVerify(await start(hostWith({ template })));

      expect(failed.map(({ instance }) => instance)).toEqual([MCP]);
    });
  });

  describe('verify, when something throws', () => {
    const rejects = () => Promise.reject(new Error(SECRET));

    it.each<[string, (host: FakeHost) => Partial<VerifyOptions> & { readonly run?: Runner }]>([
      ['the runner', () => ({ run: rejects })],
      ['the wait', () => ({ wait: rejects })],
    ])('answers with a gap that quotes nothing, for %s', async (_, change) => {
      const host = await start(hostWith());
      const { run = host.run, wait = host.wait } = change(host);

      const result = await verify(run, { input: INPUT, deploy: DEPLOY, suffix: 'aaaaaa', hooks: [], wait });

      expect(result).toMatchObject({ ok: false, failed: [], finding: { name: 'verify', status: 'gap', detail: expect.stringContaining('unexpected error'), fix: expect.stringContaining(DEPLOY) } });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    });
  });
});
