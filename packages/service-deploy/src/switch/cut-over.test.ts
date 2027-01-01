import type { FakeHost, FakeHostOptions } from '../../tests/fake-host.js';
import type { Command, CommandResult, Runner } from '../runner.js';
import type { CutOverOptions } from './cut-over.js';

import { describe, expect, it } from 'vitest';

import { MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots } from '../../tests/fake-host.js';
import { listFolderCommands, renameCommands } from '../host-commands.js';

import { cutOver } from './cut-over.js';
import { readFolder } from './folder.js';

const COMPOSE = 'compose.yaml';
const PREVIOUS = 'compose.previous.yaml';
const NEXT = 'compose.next.yaml';
const NEW_DEPLOY = 'orders-20261116-143552';
const SECRET = 'fake-token-abcd';

const headerOf = (slot: string) => `# service-deploy app=orders tag=v1.4.2 slot=${slot} deploy=orders-20261115-090000\n`;
const OLDEST = `${headerOf('b')}# the oldest\n`;
const OLD = `${headerOf('a')}# the old\n`;
const NEW = `${headerOf('b')}# the new\n`;

const FAILS = { exitCode: 1, stderr: `it broke ${SECRET}\n` } as const;
const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` } as const;
const TIMED_OUT = { exitCode: 124, stderr: 'sftp: stopped after 30000 ms without an end\n' } as const;

type Folder = CutOverOptions['folder'];

/** Both roles of a slot, up and healthy. */
function slotOf(slot: 'a' | 'b', deploy: string) {
  return ['serve', 'mcp'].map((role) => ({ role, slot, deploy }));
}

describe.each(MODES)('the cut-over %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;

  /** The renames of a second deploy: one batch over ssh, and two commands on the host itself. */
  const RENAMES = renameCommands(sshHost, FAKE_FOLDER, { keepCurrent: true });
  /** What is sent when the first rename fails. */
  const FIRST_RENAME = RENAMES.slice(0, 1);
  const RENAMES_FIRST = renameCommands(sshHost, FAKE_FOLDER, { keepCurrent: false });
  const LIST = listFolderCommands(sshHost, FAKE_FOLDER);

  /** Whether a command makes the new file `compose.yaml`, alone or as the end of a batch. */
  const isLastRename = (command: Command) => workOf(command).endsWith(`rename ${NEXT} ${COMPOSE}`);

  /** A host where the old version runs in slot a and the healthy new one in slot b, and what was read of it before the new one came. */
  async function secondDeploy(options: FakeHostOptions = {}): Promise<{ readonly host: FakeHost; readonly folder: Folder }> {
    const old = slotOf('a', 'orders-20261115-090000');
    const folder = await readFolder(createFakeHost({ onHost, files: { [COMPOSE]: OLD }, containers: old }).run, INPUT);
    expect(folder).toMatchObject({ slot: 'a', gaps: [] });
    expect(folder.running).toHaveLength(2);
    const host = createFakeHost({
      onHost,
      files: { [COMPOSE]: OLD, [PREVIOUS]: OLDEST, [NEXT]: NEW },
      ...options,
      containers: [...old, ...slotOf('b', NEW_DEPLOY)],
    });
    return { host, folder };
  }

  function firstDeploy(): { readonly host: FakeHost; readonly folder: Folder } {
    const host = createFakeHost({ onHost, files: { [NEXT]: NEW }, containers: slotOf('a', NEW_DEPLOY) });
    return { host, folder: { slot: undefined, running: [] } };
  }

  /** The Compose files of the folder, by name. */
  function filesOf(host: FakeHost) {
    return Object.fromEntries([...host.files].filter(([name]) => [COMPOSE, PREVIOUS, NEXT].includes(name)));
  }

  /** Runs the phase, and checks what holds however it ends. `onDone` may change what a command answered. */
  async function runCutOver(
    { host, folder }: { readonly host: FakeHost; readonly folder: Folder },
    onDone: (command: Command) => Partial<CommandResult> | undefined = () => undefined,
  ) {
    const before = host.containers();
    const others = () => [...host.files].filter(([name]) => !(name in { [COMPOSE]: 0, [PREVIOUS]: 0, [NEXT]: 0 }));
    const kept = others();
    const sent: Command[] = [];
    const run: Runner = async (command, options) => {
      expect(options?.stream ?? false).toBe(false);
      sent.push(command);
      return { ...await host.run(command, options), ...onDone(command) };
    };
    const slot = folder.slot === 'a'
      ? 'b'
      : 'a';

    const result = await cutOver(run, { input: INPUT, slot, folder });

    expect(host.unscripted).toEqual([]);
    // No container is touched, whatever happens to the files.
    const programs = onHost
      ? ['mv', 'ls']
      : ['sftp'];
    expect(sent.filter(({ program }) => !programs.includes(program))).toEqual([]);
    expect(host.containers()).toEqual(before);
    expect(others()).toEqual(kept);
    expect(result.finding.name).toBe('cut-over');
    expect(result.ok).toBe(result.finding.status === 'ok');
    for (const secret of [SECRET, '192.0.2.10', 'made to fail']) expect(JSON.stringify(result)).not.toContain(secret);
    if (onHost) expect(JSON.stringify(result)).not.toMatch(/ssh|sftp|package\.json/i);
    return { ...result, sent };
  }

  describe('cutOver, when the renames work', () => {
    it('renames both files, the old one first, over the file of the deploy before', async () => {
      const deploy = await secondDeploy();

      const { ok, finding, sent } = await runCutOver(deploy);

      expect({ ok, finding }).toEqual({ ok: true, finding: { name: 'cut-over', status: 'ok', detail: expect.any(String) } });
      expect(sent).toEqual(RENAMES);
      expect(filesOf(deploy.host)).toEqual({ [COMPOSE]: NEW, [PREVIOUS]: OLD });
    });

    it('renames only the new file on a first deploy', async () => {
      const deploy = firstDeploy();

      const { ok, sent } = await runCutOver(deploy);

      expect(ok).toBe(true);
      expect(sent).toEqual(RENAMES_FIRST);
      expect(filesOf(deploy.host)).toEqual({ [COMPOSE]: NEW });
    });

    it('keeps the old file when no container of the old slot ran', async () => {
      const { host } = await secondDeploy();

      const { sent } = await runCutOver({ host, folder: { slot: 'a', running: [] } });

      expect(sent).toEqual(RENAMES);
    });
  });

  describe('cutOver, when a rename fails', () => {
    const FIRST = `rename ${FAKE_FOLDER}/${COMPOSE} to ${PREVIOUS}`;
    const SECOND = `rename ${FAKE_FOLDER}/${NEXT} to ${COMPOSE}`;
    const STOP = 'label=open-tomato.slot=a';

    it.each([
      ['is refused', FAILS],
      ['ends with 255', NO_CONNECTION],
      ['runs out of time', TIMED_OUT],
    ])('gives both renames by hand, then the stop, when the first %s', async (_, answer) => {
      const deploy = await secondDeploy();
      deploy.host.fail({ step: 'rename', name: COMPOSE, answer });

      const { ok, finding, sent } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(sent).toEqual([...FIRST_RENAME, ...LIST]);
      expect(finding.detail).toContain(`the folder holds ${COMPOSE}, ${PREVIOUS} and ${NEXT}`);
      expect(finding.detail).toContain('both slots still run');
      const fix = finding.fix ?? '';
      expect(fix.indexOf(FIRST)).toBeGreaterThan(-1);
      expect(fix.indexOf(SECOND)).toBeGreaterThan(fix.indexOf(FIRST));
      expect(fix.indexOf(STOP)).toBeGreaterThan(fix.indexOf(SECOND));
      expect(filesOf(deploy.host)).toEqual({ [COMPOSE]: OLD, [PREVIOUS]: OLDEST, [NEXT]: NEW });
      expect(healthySlots(deploy.host.containers())).toEqual(['a', 'b']);
    });

    it('gives only the second rename when the first one worked', async () => {
      const deploy = await secondDeploy();
      deploy.host.fail({ step: 'rename', name: NEXT, answer: FAILS });

      const { ok, finding, sent } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(sent).toEqual([...RENAMES, ...LIST]);
      expect(finding.detail).toContain(`the folder holds ${PREVIOUS} and ${NEXT}`);
      expect(finding.detail).toContain('both slots still run');
      expect(finding.fix).not.toContain(FIRST);
      expect(finding.fix).toContain(SECOND);
      expect(finding.fix).toContain(STOP);
      expect(filesOf(deploy.host)).toEqual({ [PREVIOUS]: OLD, [NEXT]: NEW });
      expect(healthySlots(deploy.host.containers())).toEqual(['a', 'b']);
    });

    it.skipIf(!onHost)('sends no second rename, and gives it by hand, when the runner throws after the first', async () => {
      const deploy = await secondDeploy();

      const { ok, finding, sent } = await runCutOver(deploy, ({ program }) => {
        if (program === 'mv') throw new Error(SECRET);
        return undefined;
      });

      expect(ok).toBe(false);
      expect(sent).toEqual([...FIRST_RENAME, ...LIST]);
      expect(finding.detail).toContain('unexpected error');
      expect(finding.detail).toContain(`the folder holds ${PREVIOUS} and ${NEXT}`);
      expect(finding.detail).toContain('both slots still run');
      expect(finding.fix).not.toContain(FIRST);
      expect(finding.fix).toContain(SECOND);
      expect(finding.fix).toContain(STOP);
      expect(filesOf(deploy.host)).toEqual({ [PREVIOUS]: OLD, [NEXT]: NEW });
    });

    it('gives only the stop when the renames worked and the answer was lost', async () => {
      const deploy = await secondDeploy();

      const { ok, finding } = await runCutOver(deploy, (command) => (isLastRename(command)
        ? NO_CONNECTION
        : undefined));

      expect(ok).toBe(false);
      expect(finding.detail).toContain(`the folder holds ${COMPOSE} and ${PREVIOUS}`);
      expect(finding.detail).toContain('both slots still run');
      expect(finding.fix).not.toContain('rename');
      expect(finding.fix).toContain(`the first line of ${FAKE_FOLDER}/${COMPOSE} names slot=b`);
      expect(finding.fix).toContain(STOP);
    });

    it('goes back to the old version when the new file is gone', async () => {
      const deploy = await secondDeploy({ files: { [COMPOSE]: OLD } });

      const { ok, finding } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(finding.detail).toContain(`the folder holds ${PREVIOUS}`);
      expect(finding.detail).toContain('both slots still run');
      expect(finding.fix).toContain(`rename ${FAKE_FOLDER}/${PREVIOUS} to ${COMPOSE}`);
      expect(finding.fix).toContain('label=open-tomato.slot=b');
      expect(finding.fix).not.toContain(STOP);
    });

    it.each([
      ['refused', FAILS],
      ['answered with 255', NO_CONNECTION],
      ['not answered in time', TIMED_OUT],
    ])('says how to finish from any state when the listing is %s', async (_, answer) => {
      const deploy = await secondDeploy();
      deploy.host.fail({ step: 'rename', answer });
      deploy.host.fail({ step: 'list', answer });

      const { ok, finding, sent } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(sent).toEqual([...FIRST_RENAME, ...LIST]);
      expect(finding.detail).toContain('which files are there is not known');
      expect(finding.detail).toContain('both slots still run');
      const look = onHost
        ? `"ls -lan ${FAKE_FOLDER}/"`
        : `"ssh ${FAKE_SSH_HOST}"`;
      for (const part of [look, `if ${NEXT} is there`, FIRST, SECOND, STOP]) expect(finding.fix).toContain(part);
    });

    it('names one slot, one rename and no stop on a first deploy', async () => {
      const deploy = firstDeploy();
      deploy.host.fail({ step: 'rename', answer: FAILS });

      const { ok, finding, sent } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(sent).toEqual([...RENAMES_FIRST, ...LIST]);
      expect(finding.detail).toContain(`the folder holds ${NEXT}`);
      expect(finding.detail).toContain('slot a still runs');
      expect(finding.detail).not.toContain('both slots');
      expect(finding.fix).toContain(SECOND);
      expect(finding.fix).not.toContain(PREVIOUS);
      expect(finding.fix).not.toContain('stop');
    });

    it('asks for a new deploy when a first one has lost its file', async () => {
      const deploy = firstDeploy();
      deploy.host.files.delete(NEXT);

      const { ok, finding } = await runCutOver(deploy);

      expect(ok).toBe(false);
      expect(finding.detail).toContain('the folder holds no Compose file of a deploy');
      expect(finding.fix).toContain('label=open-tomato.slot=a');
      expect(finding.fix).toContain('deploy again');
      expect(finding.fix).not.toContain('rename');
    });

    it('does not say that a slot runs which had no container before', async () => {
      const { host } = await secondDeploy();
      host.fail({ step: 'rename', answer: FAILS });

      const { finding } = await runCutOver({ host, folder: { slot: 'a', running: [] } });

      expect(finding.detail).not.toContain('both slots');
      expect(finding.detail).toContain('slot b still runs');
      expect(finding.fix).not.toContain(STOP);
    });

    it('still lists the folder, and quotes nothing, when the runner throws at the renames', async () => {
      const deploy = await secondDeploy();

      const { ok, finding } = await runCutOver(deploy, (command) => {
        if (isLastRename(command)) throw new Error(SECRET);
        return undefined;
      });

      expect(ok).toBe(false);
      expect(finding.detail).toContain('unexpected error');
      expect(finding.detail).toContain(`the folder holds ${COMPOSE} and ${PREVIOUS}`);
      expect(finding.detail).toContain('both slots still run');
    });

    it('counts a listing at which the runner throws as one without an answer', async () => {
      const deploy = await secondDeploy();
      deploy.host.fail({ step: 'rename', answer: FAILS });

      const { ok, finding } = await runCutOver(deploy, (command) => {
        if (workOf(command) === `ls ${FAKE_FOLDER}`) throw new Error(SECRET);
        return undefined;
      });

      expect(ok).toBe(false);
      expect(finding.detail).toContain('which files are there is not known');
      expect(finding.fix).toContain(SECOND);
    });
  });
});
