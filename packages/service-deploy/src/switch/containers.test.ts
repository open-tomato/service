import type { CommandResult } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { dockerCommand, QUICK_TIMEOUT_MS } from '../commands.js';
import { hostDockerCommand } from '../host-commands.js';

import {
  inspectContainers,
  listContainers,
  readContainerLog,
  removeContainers,
  STOP_TIMEOUT_MS,
  stopContainers,
} from './containers.js';

const SECRET = 'fake-token-abcd';
const SERVE = 'a1'.repeat(32);
const MCP = 'b2'.repeat(32);
const DEPLOY = 'orders-20261116-143552';

type Answer = Partial<CommandResult>;

const NO_CONNECTION: Answer = {
  exitCode: 1,
  stderr: 'error during connect: Get "http://docker.example.com/v1.52/containers/json": command [ssh -o ConnectTimeout=30 -T -- deploy-host docker system dial-stdio] has exited with exit status 255, make sure the URL is valid\n',
};
const TIMED_OUT: Answer = { exitCode: 124, stderr: 'docker: stopped after 30000 ms without an end\n' };
const NO_DOCKER: Answer = { exitCode: 127, stderr: 'docker: could not be started (ENOENT)\n' };
const REFUSED: Answer = { exitCode: 1, stderr: `Error response from daemon: ${SECRET}\n` };

const FAILED = { ok: false, kind: 'failed', reason: 'Docker on the host refused or could not do it' };

type Fake = ReturnType<typeof createFakeRunner>;

describe.each(MODES)('the containers %s', (_mode, HOST) => {
  /** What a failure of ssh reads as. On the host no command uses it, so there it is a failure of Docker. */
  const NO_SSH = HOST === undefined
    ? FAILED
    : { ok: false, kind: 'unreachable', reason: 'the ssh connection to the host failed' };

  /** The command that asks this host's Docker. */
  const command = (args: readonly string[], timeoutMs: number | undefined) => (HOST === undefined
    ? hostDockerCommand(undefined, args, { timeoutMs })
    : dockerCommand(args, { sshHost: HOST, timeoutMs }));

  /** The five calls, each on one container, and the subcommand each one runs. */
  const CALLS = [
    ['ps', (run: Fake['run']) => listContainers(run, HOST, { app: 'orders' })],
    ['inspect', (run: Fake['run']) => inspectContainers(run, HOST, [SERVE])],
    ['logs', (run: Fake['run']) => readContainerLog(run, HOST, SERVE)],
    ['rm', (run: Fake['run']) => removeContainers(run, HOST, [SERVE])],
    ['stop', (run: Fake['run']) => stopContainers(run, HOST, [SERVE])],
  ] as const;

  function docker(answer: Answer = {}): Fake {
    return createFakeRunner([{ when: 'docker', answer }]);
  }

  /** One line of the listing; a value left out is one a deploy writes. */
  function row({ id = SERVE, state = 'running', app = 'orders', role = 'serve', slot = 'a', instance = 'orders-serve-k3f9a2', deploy = DEPLOY } = {}) {
    return `${[id, state, app, role, slot, instance, deploy].join('|')}\n`;
  }

  function list(stdout: string) {
    return listContainers(docker({ stdout }).run, HOST, { app: 'orders' });
  }

  function inspect(stdout: string, ids: readonly string[] = [SERVE]) {
    return inspectContainers(docker({ stdout }).run, HOST, ids);
  }

  describe.each(CALLS)('docker %s', (subcommand, call) => {
    it('goes through the host\'s Docker, once', async () => {
      const fake = docker();
      await call(fake.run);

      expect(fake.calls).toHaveLength(1);
      const { args, timeoutMs } = fake.calls[0]!;
      expect(args[0]).toBe(subcommand);
      expect(fake.calls[0]).toEqual(command(args, timeoutMs));
      expect(fake.streamed).toEqual([]);
    });

    it.each([
      ['does not answer in time', TIMED_OUT, 'the host did not answer in time'],
      ['cannot be asked, for want of a docker here', NO_DOCKER, 'docker could not be started on this machine'],
    ])('says so when the host %s', async (_case, answer, reason) => {
      expect(await call(docker(answer).run)).toEqual({ ok: false, kind: 'unreachable', reason });
    });

    it.each([
      ['Docker\'s own words for it', NO_CONNECTION],
      ['an exit code of 255', { exitCode: 255 }],
    ])('blames ssh only where Docker goes over it, for %s', async (_case, answer) => {
      expect(await call(docker(answer).run)).toEqual(NO_SSH);
    });

    it('tells a refusal of Docker apart from that, and quotes nothing', async () => {
      expect(await call(docker(REFUSED).run)).toEqual(FAILED);
    });
  });

  describe('listContainers', () => {
    it.each([
      ['an app', { app: 'orders' }, 'label=open-tomato.app=orders'],
      ['one deploy', { deploy: DEPLOY }, `label=open-tomato.deploy=${DEPLOY}`],
    ])('asks for the containers of %s, stopped ones included', async (_case, owner, filter) => {
      const fake = docker();
      await listContainers(fake.run, HOST, owner);

      expect(fake.calls[0]).toMatchObject({
        args: [
          'ps',
          '--all',
          '--no-trunc',
          '--filter',
          filter,
          '--format',
          '{{.ID}}|{{.State}}|{{.Label "open-tomato.app"}}|{{.Label "open-tomato.role"}}|{{.Label "open-tomato.slot"}}|{{.Label "open-tomato.instance"}}|{{.Label "open-tomato.deploy"}}',
        ],
        timeoutMs: QUICK_TIMEOUT_MS,
      });
    });

    it('reads each container', async () => {
      const stdout = row() + row({ id: MCP, state: 'created', role: 'mcp', slot: 'b', instance: 'orders-mcp-k3f9a2' });

      expect(await list(stdout)).toEqual({
        ok: true,
        value: [
          { id: SERVE, state: 'running', app: 'orders', role: 'serve', slot: 'a', instance: 'orders-serve-k3f9a2', deploy: DEPLOY },
          { id: MCP, state: 'created', app: 'orders', role: 'mcp', slot: 'b', instance: 'orders-mcp-k3f9a2', deploy: DEPLOY },
        ],
      });
    });

    it('gives an empty list, and no failure, when there is no container', async () => {
      expect(await list('')).toEqual({ ok: true, value: [] });
      expect(await listContainers(docker(NO_CONNECTION).run, HOST, { app: 'orders' })).toEqual(NO_SSH);
    });

    it.each(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'])('knows the state %s', async (state) => {
      expect(await list(row({ state }))).toMatchObject({ ok: true, value: [{ state }] });
    });

    it.each([
      ['a short ID', { id: SERVE.slice(0, 12) }],
      ['an ID that reads as an option', { id: '--volumes' }],
      ['no ID', { id: '' }],
      ['an unknown state', { state: SECRET }],
      ['no app', { app: '' }],
      ['an app in capitals', { app: 'Orders' }],
      ['no role', { role: '' }],
      ['a role with a space', { role: 'serve now' }],
      ['a role in capitals', { role: 'Serve' }],
      ['a slot that is neither a nor b', { slot: 'c' }],
      ['no instance name', { instance: '' }],
      ['an instance name that is a path', { instance: '../../orders' }],
      ['an instance name that opens with a hyphen', { instance: '-orders-serve' }],
      ['an instance name that is too long', { instance: 'o'.repeat(135) }],
      ['a separator in a label', { instance: 'orders|serve' }],
      ['a line break in a label', { instance: 'orders\nserve' }],
      ['a deploy ID without its time', { deploy: 'orders' }],
    ])('drops the whole answer for %s', async (_case, change) => {
      const answer = await list(row({ id: MCP }) + row(change));

      expect(answer).toEqual({
        ok: false,
        kind: 'unusable',
        reason: 'a container on the host has an ID, a state or an open-tomato label that no deploy gives it',
      });
    });

    it('gives the app a container of the deploy names, also when it is another one', async () => {
      const answer = await listContainers(docker({ stdout: row({ app: 'other' }) }).run, HOST, { deploy: DEPLOY });
      expect(answer).toMatchObject({ ok: true, value: [{ app: 'other' }] });
    });

    it('takes the longest instance name an app can have', async () => {
      const instance = `${'o'.repeat(63)}-${'r'.repeat(63)}-k3f9a2`;
      expect(await list(row({ instance }))).toMatchObject({ ok: true, value: [{ instance }] });
    });
  });

  describe('inspectContainers', () => {
    it('asks for all of them at once', async () => {
      const fake = docker();
      await inspectContainers(fake.run, HOST, [SERVE, MCP]);

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toMatchObject({
        args: [
          'inspect',
          '--type',
          'container',
          '--format',
          '{{.ID}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.RestartCount}}',
          SERVE,
          MCP,
        ],
        timeoutMs: QUICK_TIMEOUT_MS,
      });
    });

    it('reads the state, the health and the restart count', async () => {
      expect(await inspect(`${SERVE}|running|healthy|0\n${MCP}|restarting|unhealthy|12\n`, [SERVE, MCP])).toEqual({
        ok: true,
        value: [
          { id: SERVE, state: 'running', health: 'healthy', restarts: 0 },
          { id: MCP, state: 'restarting', health: 'unhealthy', restarts: 12 },
        ],
      });
    });

    it.each(['none', 'starting', 'healthy', 'unhealthy'])('knows the health %s', async (health) => {
      expect(await inspect(`${SERVE}|running|${health}|0\n`)).toMatchObject({ ok: true, value: [{ health }] });
    });

    it.each([
      ['an unknown state', `${SERVE}|${SECRET}|healthy|0\n`],
      ['an unknown health', `${SERVE}|running|${SECRET}|0\n`],
      ['a restart count that is no number', `${SERVE}|running|healthy|\n`],
      ['a negative restart count', `${SERVE}|running|healthy|-1\n`],
      ['a missing field', `${SERVE}|running|healthy\n`],
      ['a container that was not asked for', `${MCP}|running|healthy|0\n`],
      ['no line for the container', ''],
      ['two lines for the container', `${SERVE}|running|healthy|0\n`.repeat(2)],
    ])('drops the answer for %s', async (_case, stdout) => {
      expect(await inspect(stdout)).toEqual({
        ok: false,
        kind: 'unusable',
        reason: 'what Docker on the host says about the containers cannot be read',
      });
    });

    it('fails when one of them is gone, though Docker still prints the others', async () => {
      const answer = { exitCode: 1, stdout: `${SERVE}|running|healthy|0\n`, stderr: `Error response from daemon: No such container: ${MCP}\n` };
      expect(await inspectContainers(docker(answer).run, HOST, [SERVE, MCP])).toEqual(FAILED);
    });
  });

  describe('readContainerLog', () => {
    const at = (second: number) => `2026-11-16T14:35:${String(second).padStart(2, '0')}.000000000Z`;

    function read(stdout: string, stderr: string) {
      return readContainerLog(docker({ stdout, stderr }).run, HOST, SERVE);
    }

    it('asks for the times', async () => {
      const fake = docker();
      await readContainerLog(fake.run, HOST, SERVE);
      expect(fake.calls[0]).toMatchObject({ args: ['logs', '--timestamps', SERVE], timeoutMs: QUICK_TIMEOUT_MS });
    });

    it('merges the two outputs by time', async () => {
      expect(await read(`${at(1)} one\n${at(4)} four\n`, `${at(2)} two\n${at(3)} three\n${at(5)} five\n`)).toEqual({
        ok: true,
        value: `${at(1)} one\n${at(2)} two\n${at(3)} three\n${at(4)} four\n${at(5)} five\n`,
      });
    });

    it('tells times apart below a millisecond', async () => {
      const early = '2026-11-16T14:35:01.000000001Z early\n';
      const late = '2026-11-16T14:35:01.000000002Z late\n';
      expect(await read(late, early)).toEqual({ ok: true, value: early + late });
    });

    it('puts stdout first at the same time', async () => {
      expect(await read(`${at(1)} out\n`, `${at(1)} err\n`)).toEqual({ ok: true, value: `${at(1)} out\n${at(1)} err\n` });
    });

    it('keeps the order of one output when the host\'s clock went back', async () => {
      expect(await read(`${at(5)} first\n${at(2)} second\n`, `${at(3)} other\n`)).toEqual({
        ok: true,
        value: `${at(3)} other\n${at(5)} first\n${at(2)} second\n`,
      });
    });

    it('keeps a line without a time behind the line before it', async () => {
      expect(await read(`${at(1)} one\n  more\n${at(3)} three\n`, `${at(2)} two\n`)).toEqual({
        ok: true,
        value: `${at(1)} one\n  more\n${at(2)} two\n${at(3)} three\n`,
      });
    });

    it('keeps a first line without a time, and ends every line', async () => {
      expect(await read('cut line\n', `${at(2)} no end`)).toEqual({ ok: true, value: `cut line\n${at(2)} no end\n` });
      expect(await read(`${at(3)} no end`, `${at(2)} no end`)).toEqual({ ok: true, value: `${at(2)} no end\n${at(3)} no end\n` });
    });

    it('gives an empty text for a container that printed nothing', async () => {
      expect(await read('', '')).toEqual({ ok: true, value: '' });
    });
  });

  describe('removeContainers and stopContainers', () => {
    it('removes by force', async () => {
      const fake = docker({ stdout: `${SERVE}\n${MCP}\n` });

      expect(await removeContainers(fake.run, HOST, [SERVE, MCP])).toEqual({ ok: true, value: undefined });
      expect(fake.calls).toEqual([
        command(['rm', '--force', SERVE, MCP], QUICK_TIMEOUT_MS),
      ]);
    });

    it('stops all at once and leaves the time to each container', async () => {
      const fake = docker({ stdout: `${SERVE}\n${MCP}\n` });

      expect(await stopContainers(fake.run, HOST, [SERVE, MCP])).toEqual({ ok: true, value: undefined });
      expect(fake.calls).toEqual([
        command(['stop', SERVE, MCP], STOP_TIMEOUT_MS),
      ]);
      expect(STOP_TIMEOUT_MS).toBe(120_000);
    });
  });

  describe('an empty list of IDs', () => {
    it.each([
      ['inspectContainers', inspectContainers, []],
      ['removeContainers', removeContainers, undefined],
      ['stopContainers', stopContainers, undefined],
    ] as const)('runs no command in %s', async (_name, call, value) => {
      const fake = docker(NO_CONNECTION);

      expect(await call(fake.run, HOST, [])).toEqual({ ok: true, value });
      expect(fake.calls).toEqual([]);
    });
  });
});
