import type { FakeHost, FakeHostOptions, SeedContainer } from '../../tests/fake-host.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { localPathOf, MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, LOG_SECRET } from '../../tests/fake-host.js';
import { hostDockerCommand } from '../host-commands.js';
import { fillTemplate } from '../host-file.js';
import { createRunner } from '../runner.js';

import { discard } from './discard.js';
import { startSlot } from './stage.js';

const NEXT = 'compose.next.yaml';
const DEPLOY = 'orders-20261116-143552';
const OLD_DEPLOY = 'orders-20261115-090000';
const SECRET = 'fake-token-abcd';
const SERVE = 'orders-serve-aaaaaa';
const MCP = 'orders-mcp-aaaaaa';
const SERVE_LOG = `deploy-logs/${DEPLOY}-${SERVE}.log`;
const MCP_LOG = `deploy-logs/${DEPLOY}-${MCP}.log`;
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: exited with exit status 255 ${SECRET}\n` } as const;
const UNUSABLE = { exitCode: 0, stdout: `${SECRET}|running|orders|serve|b||\n` } as const;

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

describe.each(MODES)('discard %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;

  /** The commands that save a log. On the host itself, one of its own makes the folder. */
  const saving = (log: string) => [
    ...(onHost
      ? ['mkdir deploy-logs']
      : []),
    `put ${log}`,
  ];
  /** Every command of a run in which nothing fails. */
  const ALL = ['ps', 'logs', ...saving(MCP_LOG), 'logs', ...saving(SERVE_LOG), 'rm', `rm ${NEXT}`];

  /** A host with the old version in slot a, and the new one started in slot b, where a deploy before both left stopped containers. */
  async function failedHost(options: FakeHostOptions = {}): Promise<FakeHost> {
    const filled = fillTemplate(TEMPLATE, { app: 'orders', tag: 'v1.5.0', slot: 'b', deploy: DEPLOY, suffix: 'aaaaaa', repo: 'acme/orders-app' });
    if (!filled.ok) throw new Error(filled.problem.detail);
    const old: readonly SeedContainer[] = ['serve', 'mcp'].map((role) => ({ role, slot: 'a', deploy: OLD_DEPLOY }));
    const host = createFakeHost({
      ...options,
      onHost,
      files: { 'compose.yaml': 'name: orders-a\n', [NEXT]: filled.text, ...options.files },
      containers: [...old, ...options.containers ?? []],
    });
    host.behave('serve', { exitsEvery: 5 });
    await startSlot(host.run, INPUT, []);
    await host.wait(12_000);
    return host;
  }

  /** Names a command by what it does on the host, one of Docker by its subcommand. */
  const nameOf = (command: Command) => workOf(command).replace(/^docker /, '');

  function freshOf(host: FakeHost) {
    return host.containers().filter(({ deploy }) => deploy === DEPLOY);
  }

  /** Runs the module, and checks what holds however it ends. `onSend` runs before each command. */
  async function runDiscard(host: FakeHost, onSend: (command: Command) => Promise<Partial<CommandResult>> | unknown = () => undefined) {
    const old = host.containers().filter(({ deploy }) => deploy !== DEPLOY);
    const fresh = freshOf(host).map(({ id }) => id);
    const own = (name: string) => name === NEXT || name.startsWith(`deploy-logs/${DEPLOY}-`);
    const kept = [...host.files].filter(([name]) => !own(name));
    const begun = host.moments.length;
    const sent: Command[] = [];

    const run: Runner = async (command, options) => {
      expect(options?.stream ?? false).toBe(false);
      sent.push(command);
      await onSend(command);
      return host.run(command, options);
    };
    const result = await discard(run, { input: INPUT, deploy: DEPLOY });

    expect(host.unscripted).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
    expect([...host.files].filter(([name]) => !own(name))).toEqual(kept);

    // The other containers stay as they are at every command, and none names one of them.
    const running = old.filter(({ state }) => state === 'running');
    for (const moment of host.moments.slice(begun)) expect(moment.running).toEqual(expect.arrayContaining(running));
    expect(host.containers()).toEqual(expect.arrayContaining(old));
    for (const { id } of old) expect(JSON.stringify(sent)).not.toContain(id);
    for (const { program, args } of sent) {
      if (program !== 'docker' || args[0] === 'ps') continue;
      expect(['logs', 'rm']).toContain(args[0]);
      expect(fresh).toEqual(expect.arrayContaining(args.slice(2)));
    }
    // Only the listing goes by a label, and it is this deploy's.
    for (const { args } of sent.filter(({ args: [first] }) => first === 'ps')) expect(args).toContain(`label=open-tomato.deploy=${DEPLOY}`);

    expect(result.finding.name).toBe('discard');
    expect(result.ok).toBe(result.finding.status !== 'gap');
    for (const secret of [SECRET, LOG_SECRET, 'exited with 1', scratch]) expect(JSON.stringify(result)).not.toContain(secret);
    if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp|package\.json/i);
    return { ...result, sent, names: sent.map(nameOf) };
  }

  describe('discard, when everything answers', () => {
    it('saves each log, then removes the containers, then the file', async () => {
      const host = await failedHost();
      const ids = freshOf(host).map(({ id }) => id);

      const { ok, finding, sent, names } = await runDiscard(host);

      expect({ ok, finding }).toEqual({ ok: true, finding: { name: 'discard', status: 'ok', detail: expect.any(String) } });
      for (const instance of [SERVE, MCP]) expect(finding.detail).toContain(instance);
      expect(names).toEqual(ALL);
      expect(sent.find((command) => nameOf(command) === 'rm')?.args).toEqual(['rm', '--force', ...[...ids].reverse()]);
      expect(freshOf(host)).toEqual([]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('saves the whole log, which is what may hold a secret', async () => {
      const host = await failedHost();

      await runDiscard(host);

      expect(host.files.get(SERVE_LOG)).toMatch(new RegExp(`^\\S+Z ${SERVE} starts with password ${LOG_SECRET}\n\\S+Z ${SERVE} exited with 1\n\\S+Z ${SERVE} exited with 1\n$`));
      expect(host.files.get(MCP_LOG)).toMatch(new RegExp(`^\\S+Z ${MCP} starts with password ${LOG_SECRET}\n$`));
    });

    it('keeps each log on this machine in a file of mode 600, and only while it is uploaded', async () => {
      const host = await failedHost();
      const seen: unknown[] = [];

      await runDiscard(host, (command) => {
        const path = localPathOf(command);
        seen.push(path
          ? [statSync(path).mode & 0o777, statSync(dirname(path)).mode & 0o777, readdirSync(scratch).length]
          : readdirSync(scratch).length);
      });

      // On the host the folder of the logs is made while the file is there.
      const saved = [...(onHost
        ? [1]
        : []), [0o600, 0o700, 1]];
      expect(seen).toEqual([0, 0, ...saved, 0, ...saved, 0, 0]);
    });

    it('saves a file for a container that never started, too', async () => {
      const host = await failedHost({ upNeedsHealthyServe: true });

      expect(await runDiscard(host)).toMatchObject({ ok: true, finding: { status: 'ok' } });
      expect(host.files.get(MCP_LOG)).toBe('');
      expect(freshOf(host)).toEqual([]);
    });

    it('puts the logs of two containers with one instance name into one file, the older first', async () => {
      const host = await failedHost({
        containers: [1, 2].map((restarts) => ({ role: 'worker', slot: 'b', deploy: DEPLOY, restarts })),
      });
      const [first, second] = freshOf(host).filter(({ role }) => role === 'worker');
      const { names, sent } = await runDiscard(host);

      const file = `deploy-logs/${DEPLOY}-orders-worker-b00000.log`;
      expect(names.filter((name) => name === `put ${file}`)).toHaveLength(1);
      expect(host.files.get(file)?.match(/starts/g)).toHaveLength(2);
      const read = sent.filter(({ args }) => args[0] === 'logs').map(({ args }) => args.at(-1));
      expect(read.slice(-2)).toEqual([first?.id, second?.id]);
    });

    it('only removes the file when the deploy has no container', async () => {
      const host = await failedHost();
      await host.run(hostDockerCommand(sshHost, ['rm', '--force', ...freshOf(host).map(({ id }) => id)]));

      const { ok, finding, names } = await runDiscard(host);

      expect({ ok, status: finding.status }).toEqual({ ok: true, status: 'ok' });
      expect(names).toEqual(['ps', `rm ${NEXT}`]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('leaves the stopped containers of an earlier deploy in the same slot', async () => {
      const host = await failedHost({
        containers: [{ role: 'worker', slot: 'b', deploy: 'orders-20261114-080000', state: 'exited' }],
      });

      expect(await runDiscard(host)).toMatchObject({ ok: true });
      expect(host.containers().filter(({ slot }) => slot === 'b')).toHaveLength(1);
    });
  });

  // GNU's `cp -T` does the work here.
  describe.skipIf(!onHost || process.platform !== 'linux')('discard, on real files', () => {
    it('leaves each log in deploy-logs with mode 600', async () => {
      const host = await failedHost();
      const root = join(scratch, 'apps of the host');
      const folder = join(root, 'orders');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, NEXT), 'name: orders-b\n');
      const real = createRunner();
      const run: Runner = (command) => command.program === 'docker'
        ? host.run(command)
        : real(command);

      const { ok, finding } = await discard(run, { input: { ...INPUT, root }, deploy: DEPLOY });

      expect({ ok, status: finding.status }).toEqual({ ok: true, status: 'ok' });
      expect(readdirSync(folder)).toEqual(['deploy-logs']);
      const logs = readdirSync(join(folder, 'deploy-logs')).sort();
      expect(logs.map((name) => `deploy-logs/${name}`)).toEqual([MCP_LOG, SERVE_LOG]);
      for (const name of logs) {
        const path = join(folder, 'deploy-logs', name);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(readFileSync(path, 'utf8')).toContain(`starts with password ${LOG_SECRET}`);
      }
      // Only the host's own folder is left beside the temporary ones.
      expect(readdirSync(scratch)).toEqual(['apps of the host']);
    });
  });

  describe('discard, when a log cannot be kept', () => {
    it.each([
      ['refuses', FAILS],
      ['answers with 255', NO_CONNECTION],
    ])('warns and goes on when the host %s for one log', async (_, answer) => {
      const host = await failedHost();
      host.fail({ step: 'logs', times: 1, answer });

      const { ok, finding, names } = await runDiscard(host);

      expect(ok).toBe(true);
      expect(finding).toMatchObject({ status: 'warning', fix: expect.any(String) });
      expect(finding.detail).toContain(`the log of ${MCP} could not be read`);
      expect(finding.detail).not.toContain(`the log of ${SERVE} could`);
      expect(names).toEqual(['ps', 'logs', 'logs', ...saving(SERVE_LOG), 'rm', `rm ${NEXT}`]);
      expect(host.files.has(MCP_LOG)).toBe(false);
      expect(host.files.has(SERVE_LOG)).toBe(true);
      expect(freshOf(host)).toEqual([]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it.each([
      ['refuses', FAILS],
      ['answers with 255', NO_CONNECTION],
    ])('warns and goes on when the host %s for one upload', async (_, answer) => {
      const host = await failedHost();
      host.fail({ step: 'upload', name: SERVE_LOG, answer });

      const { ok, finding, names } = await runDiscard(host);

      expect(ok).toBe(true);
      expect(finding).toMatchObject({ status: 'warning', detail: expect.stringContaining(`the log of ${SERVE} could not be saved`), fix: expect.stringContaining('deploy-logs') });
      expect(names).toEqual(ALL);
      expect(freshOf(host)).toEqual([]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it.skipIf(!onHost)('copies nothing when deploy-logs cannot be made, and reports one failed upload for each log', async () => {
      const host = await failedHost();
      const run: Runner = async (command, options) => workOf(command) === 'mkdir deploy-logs'
        ? { exitCode: 1, stdout: '', stderr: `mkdir: cannot create directory: ${SECRET}\n` }
        : host.run(command, options);

      const { ok, finding, names } = await runDiscard({ ...host, run });

      const lost = (instance: string) => `the log of ${instance} could not be saved: the upload was refused`;
      expect(ok).toBe(true);
      expect(finding).toEqual({
        name: 'discard',
        status: 'warning',
        detail: `${MCP} and ${SERVE} and ${NEXT} were removed, but ${lost(MCP)}; ${lost(SERVE)}`,
        fix: expect.stringContaining(`${FAKE_FOLDER}/deploy-logs`),
      });
      expect(names).toEqual(['ps', 'logs', 'mkdir deploy-logs', 'logs', 'mkdir deploy-logs', 'rm', `rm ${NEXT}`]);
      expect(freshOf(host)).toEqual([]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    it('warns and goes on when this machine has no place for the file', async () => {
      const host = await failedHost();
      process.env['TMPDIR'] = join(scratch, 'missing');

      const { ok, finding, names } = await runDiscard(host);

      expect({ ok, status: finding.status }).toEqual({ ok: true, status: 'warning' });
      expect(finding.fix).toContain('TMPDIR');
      expect(names).toEqual(['ps', 'logs', 'logs', 'rm', `rm ${NEXT}`]);
      expect(freshOf(host)).toEqual([]);
    });

    it.each(saving('the log').map((name) => name.split(' ')[0] ?? ''))('warns and goes on when the runner throws at %s, and still removes its file', async (at) => {
      const host = await failedHost();

      const { ok, finding } = await runDiscard(host, (command) => {
        if (nameOf(command).startsWith(`${at} `)) throw new Error(SECRET);
      });

      expect({ ok, status: finding.status }).toEqual({ ok: true, status: 'warning' });
      expect(freshOf(host)).toEqual([]);
      expect(host.files.has(NEXT)).toBe(false);
    });

    // Root removes from a folder without the write permission too.
    it.skipIf(process.getuid?.() === 0)('says so when the file on this machine cannot be removed', async () => {
      const host = await failedHost();
      const folders: string[] = [];
      const run: Runner = (command, options) => {
        const path = localPathOf(command);
        if (path) {
          folders.push(dirname(path));
          chmodSync(dirname(path), 0o500);
        }
        return host.run(command, options);
      };

      const result = await discard(run, { input: INPUT, deploy: DEPLOY });

      expect(folders).toHaveLength(2);
      expect(readdirSync(scratch)).toHaveLength(2);
      for (const folder of folders) chmodSync(folder, 0o700);
      expect(result).toMatchObject({ ok: true, finding: { status: 'warning', detail: expect.stringContaining('on this machine'), fix: expect.stringContaining('service-deploy-') } });
      expect(host.files.has(SERVE_LOG)).toBe(true);
      expect(freshOf(host)).toEqual([]);
    });
  });

  describe('discard, when something stays on the host', () => {
    it.each([
      ['refuses', FAILS],
      ['answers with 255', NO_CONNECTION],
    ])('keeps the file and names the containers when the host %s to remove them', async (_, answer) => {
      const host = await failedHost();
      host.fail({ step: 'rm', answer });

      const { ok, finding, names } = await runDiscard(host);

      expect(ok).toBe(false);
      expect(finding.fix).toContain(`${FAKE_FOLDER}/${NEXT}`);
      for (const left of [SERVE, MCP, NEXT]) expect(finding.detail).toContain(left);
      expect(finding.fix).toContain(`label=open-tomato.deploy=${DEPLOY}`);
      expect(names).toEqual([...ALL.slice(0, -1), 'ps']);
      expect(freshOf(host)).toHaveLength(2);
      expect(host.files.has(NEXT)).toBe(true);
      expect(host.files.has(SERVE_LOG)).toBe(true);
    });

    it('names only the containers that are left when some are gone', async () => {
      const host = await failedHost();
      host.fail({ step: 'rm', times: 1, answer: FAILS });
      const mcp = freshOf(host).find(({ role }) => role === 'mcp')?.id ?? '';
      let removals = 0;

      const { ok, finding } = await runDiscard(host, async (command) => {
        if (nameOf(command) === 'rm') removals += 1;
        // What Docker did before it failed shows in the list after it.
        if (removals === 1 && nameOf(command) === 'ps') await host.run({ ...command, args: ['rm', '--force', mcp] });
      });

      expect(ok).toBe(false);
      expect(finding.detail).toContain(`${SERVE} and ${NEXT}`);
      expect(finding.detail).not.toContain(MCP);
      expect(host.files.has(NEXT)).toBe(true);
    });

    it('keeps the file, and says that none is left, when a failed removal did its work', async () => {
      const host = await failedHost();
      host.fail({ step: 'rm', times: 1, answer: { exitCode: 124, stderr: 'docker: stopped after 30000 ms without an end\n' } });
      const ids = freshOf(host).map(({ id }) => id);
      let removed = false;

      const { ok, finding } = await runDiscard(host, async (command) => {
        if (nameOf(command) === 'rm') removed = true;
        else if (removed) await host.run({ ...command, args: ['rm', '--force', ...ids] });
      });

      expect(ok).toBe(false);
      expect(finding.detail).toContain(`only ${NEXT} is left`);
      expect(host.files.has(NEXT)).toBe(true);
    });

    it('names every container it wanted to remove when the host does not say which are left', async () => {
      const host = await failedHost();
      host.fail({ step: 'rm', answer: NO_CONNECTION });

      const { ok, finding } = await runDiscard(host, (command) => {
        if (nameOf(command) === 'rm') host.fail({ step: 'ps', answer: NO_CONNECTION });
      });

      expect(ok).toBe(false);
      for (const left of [SERVE, MCP, NEXT]) expect(finding.detail).toContain(left);
      expect(finding.detail).toContain('may be left');
    });

    it.each([
      ['refuses', FAILS],
      ['answers with 255', NO_CONNECTION],
      ['has not answered in time', { exitCode: 124 }],
      ['lists what cannot be read', UNUSABLE],
    ])('removes nothing when the host %s for the containers', async (_, answer) => {
      const host = await failedHost();
      host.fail({ step: 'ps', answer });

      const { ok, finding, names } = await runDiscard(host);

      expect(ok).toBe(false);
      expect(finding.detail).toContain(NEXT);
      expect(finding.fix).toContain(`label=open-tomato.deploy=${DEPLOY}`);
      expect(names).toEqual(['ps']);
      expect(freshOf(host)).toHaveLength(2);
      expect(host.files.has(NEXT)).toBe(true);
    });

    it.each([
      ['refuses', FAILS],
      ['answers with 255', NO_CONNECTION],
    ])('names the file when the host %s to remove it', async (_, answer) => {
      const host = await failedHost();
      host.fail({ step: 'remove', answer });

      const { ok, finding, names } = await runDiscard(host);

      expect(ok).toBe(false);
      expect(finding).toMatchObject({ status: 'gap', detail: expect.stringContaining(`${NEXT} could not be removed`), fix: expect.stringContaining(`${FAKE_FOLDER}/${NEXT}`) });
      expect(names).toEqual(ALL);
      expect(freshOf(host)).toEqual([]);
    });

    it('tells of a lost log in the gap as well', async () => {
      const host = await failedHost();
      host.fail({ step: 'logs', times: 1, answer: FAILS });
      host.fail({ step: 'rm', answer: FAILS });

      const { ok, finding } = await runDiscard(host);

      expect(ok).toBe(false);
      expect(finding.detail).toContain(`the log of ${MCP} could not be read`);
    });

    it('gives a gap that quotes nothing when the runner throws', async () => {
      const host = await failedHost();

      const { ok, finding } = await runDiscard(host, (command) => {
        if (nameOf(command) === 'rm') throw new Error(SECRET);
      });

      expect(ok).toBe(false);
      expect(finding.detail).toContain('unexpected error');
      expect(host.files.has(NEXT)).toBe(true);
    });
  });
});
