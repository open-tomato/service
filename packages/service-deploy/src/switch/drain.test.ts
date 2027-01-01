import type { FakeHost } from '../../tests/fake-host.js';
import type { Runner } from '../runner.js';
import type { FolderReading } from './folder.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, healthySlots } from '../../tests/fake-host.js';
import { hostDockerCommand, listFolderCommands, renameCommands } from '../host-commands.js';

import { STOP_TIMEOUT_MS } from './containers.js';
import { cutOver } from './cut-over.js';
import { drain } from './drain.js';
import { readFolder } from './folder.js';
import { startSlot } from './stage.js';

const NEXT = 'compose.next.yaml';
const OLD_DEPLOY = 'orders-20261115-090000';
const NEW_DEPLOY = 'orders-20261116-143552';
const SECRET = 'fake-token-abcd';
const OLD = `# service-deploy app=orders tag=v1.4.2 slot=a deploy=${OLD_DEPLOY}\n`;

/** The file of slot b, as far as the fake host reads it. */
const NEW = [
  `# service-deploy app=orders tag=v1.5.0 slot=b deploy=${NEW_DEPLOY}`,
  'name: orders-b',
  'services:',
  ...['serve', 'mcp'].flatMap((role) => [
    `  ${role}:`,
    '    labels:',
    '      open-tomato.app: orders',
    `      open-tomato.role: ${role}`,
    '      open-tomato.slot: b',
    `      open-tomato.instance: orders-${role}-aaaaaa`,
    `      open-tomato.deploy: ${NEW_DEPLOY}`,
  ]),
  '',
].join('\n');

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` } as const;
const TIMED_OUT = { exitCode: 124, stderr: 'docker: stopped after 120000 ms without an end\n' } as const;

describe.each(MODES)('the drain %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;

  /** A host with an old version in slot a, read before the healthy new one was started in slot b. */
  async function verifiedHost(): Promise<{ readonly host: FakeHost; readonly folder: FolderReading }> {
    const host = createFakeHost({
      onHost,
      files: { 'compose.yaml': OLD },
      containers: [
        { role: 'serve', slot: 'a', deploy: OLD_DEPLOY },
        { role: 'mcp', slot: 'a', deploy: OLD_DEPLOY },
        // One that keeps ending has to be stopped too, and one that ended long ago has not.
        { role: 'worker', slot: 'a', deploy: OLD_DEPLOY, state: 'restarting', health: 'none' },
        { role: 'job', slot: 'a', deploy: OLD_DEPLOY, state: 'exited', health: 'none' },
      ],
    });
    const folder = await readFolder(host.run, INPUT);
    expect(folder).toMatchObject({ slot: 'a', gaps: [] });
    host.files.set(NEXT, NEW);
    await startSlot(host.run, INPUT, []);
    await host.wait(5000);
    expect(healthySlots(host.containers())).toEqual(['a', 'b']);
    return { host, folder };
  }

  type Entry = number | string;

  /** Runs the phase with a journal of its waits and commands, and checks what holds however it ends. */
  async function runDrain(host: FakeHost, folder: Pick<FolderReading, 'slot' | 'running'>, onSend: () => void = () => undefined) {
    const journal: Entry[] = [];
    const begun = host.moments.length;
    const files = [...host.files];
    const run: Runner = (command, options) => {
      expect(options?.stream ?? false).toBe(false);
      journal.push([command.program, ...command.args].join(' '));
      onSend();
      return host.run(command, options);
    };
    const wait = async (ms: number) => {
      journal.push(ms);
      await host.wait(ms);
    };

    const result = await drain(run, { input: INPUT, slot: 'b', folder, wait });

    expect(host.unscripted).toEqual([]);
    expect([...host.files]).toEqual(files);
    // The new version serves at every command.
    for (const { running } of host.moments.slice(begun)) expect(healthySlots(running)).toContain('b');
    expect(result.finding.name).toBe('drain');
    expect(result.ok).toBe(result.finding.status === 'ok');
    for (const secret of [SECRET, '192.0.2.10', 'made to fail']) expect(JSON.stringify(result)).not.toContain(secret);
    if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp|package\.json/i);
    return { ...result, journal };
  }

  describe('drain', () => {
    it('waits one interval, then stops the old slot with one command', async () => {
      const { host, folder } = await verifiedHost();
      const old = host.containers().filter(({ slot, state }) => slot === 'a' && state !== 'exited');

      const { ok, finding, journal } = await runDrain(host, folder);

      expect({ ok, finding }).toEqual({ ok: true, finding: { name: 'drain', status: 'ok', detail: expect.stringContaining('slot a') } });
      expect(old).toHaveLength(3);
      expect(folder.running).toHaveLength(3);
      expect(folder.running).toEqual(expect.arrayContaining(old.map(({ id }) => id)));
      expect(journal).toEqual([5000, `docker stop ${folder.running.join(' ')}`]);
      expect(host.calls.at(-1)).toEqual(hostDockerCommand(sshHost, ['stop', ...folder.running], { timeoutMs: STOP_TIMEOUT_MS }));
      expect(host.containers().filter(({ slot, state }) => slot === 'a' && state !== 'exited')).toEqual([]);
      expect(healthySlots(host.containers())).toEqual(['b']);
    });

    it.each([
      ['on a first deploy', undefined],
      ['when no container of the old slot ran', 'a'],
    ] as const)('waits for nothing and runs no command %s', async (_, slot) => {
      const { host } = await verifiedHost();

      const { ok, journal } = await runDrain(host, { slot, running: [] });

      expect(ok).toBe(true);
      expect(journal).toEqual([]);
    });

    it.each([
      ['is refused', FAILS],
      ['ends with 255', NO_CONNECTION],
      ['runs out of time', TIMED_OUT],
    ])('says that the new version serves when the stop %s', async (_, answer) => {
      const { host, folder } = await verifiedHost();
      host.fail({ step: 'stop', answer });

      const { ok, finding, journal } = await runDrain(host, folder);

      expect(ok).toBe(false);
      expect(journal).toHaveLength(2);
      expect(finding.detail).toContain('the new version serves from slot b');
      expect(finding.detail).toContain('slot a may still run');
      expect(finding.fix).toContain('label=open-tomato.app=orders --filter label=open-tomato.slot=a');
    });

    it('gives a gap that quotes nothing when the runner or the wait throws', async () => {
      const { host, folder } = await verifiedHost();
      const fails = () => {
        throw new Error(SECRET);
      };

      const thrown = await runDrain(host, folder, fails);
      const unwaited = await drain(host.run, { input: INPUT, slot: 'b', folder, wait: async () => fails() });

      for (const { ok, finding } of [thrown, unwaited]) {
        expect(ok).toBe(false);
        expect(finding.detail).toContain('the new version serves from slot b');
        expect(finding.detail).toContain('slot a may still run');
        expect(JSON.stringify(finding)).not.toContain(SECRET);
      }
    });
  });

  describe('cutOver, then drain', () => {
    /** The two phases as a switch runs them: the second only after a good first. */
    async function finish(host: FakeHost, folder: FolderReading) {
      const begun = host.moments.length;
      const cut = await cutOver(host.run, { input: INPUT, slot: 'b', folder });
      const drained = cut.ok
        ? await drain(host.run, { input: INPUT, slot: 'b', folder, wait: host.wait })
        : undefined;
      return { drained, moments: host.moments.slice(begun) };
    }

    const RENAMES = renameCommands(sshHost, FAKE_FOLDER, { keepCurrent: true });
    const LIST = listFolderCommands(sshHost, FAKE_FOLDER);

    it('sends the stop only after the renames ended with 0', async () => {
      const { host, folder } = await verifiedHost();

      const { drained, moments } = await finish(host, folder);

      expect(drained?.ok).toBe(true);
      expect(moments.map(({ command }) => command)).toEqual([
        ...RENAMES,
        hostDockerCommand(sshHost, ['stop', ...folder.running], { timeoutMs: STOP_TIMEOUT_MS }),
      ]);
      // Both slots serve until the stop, which comes one interval after the renames.
      expect(moments.map(({ running }) => healthySlots(running))).toEqual([...RENAMES.map(() => ['a', 'b']), ['b']]);
      expect((moments.at(-1)?.at ?? 0) - (moments.at(-2)?.at ?? 0)).toBe(5000);
      expect(host.files.get('compose.yaml')).toBe(NEW);
      expect(host.files.get('compose.previous.yaml')).toBe(OLD);
    });

    it.each(['compose.yaml', NEXT])('sends no stop when the rename of %s failed', async (name) => {
      const { host, folder } = await verifiedHost();
      host.fail({ step: 'rename', name, answer: FAILS });

      const { drained, moments } = await finish(host, folder);

      expect(drained).toBeUndefined();
      expect(moments.map(({ command }) => command)).toEqual([
        // On the host itself the second rename is not tried after a failed first.
        ...RENAMES.slice(0, name === NEXT
          ? undefined
          : 1),
        ...LIST,
      ]);
      expect(healthySlots(host.containers())).toEqual(['a', 'b']);
    });
  });
});
